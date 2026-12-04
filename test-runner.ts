import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { extractSkeleton, extractSymbol } from "./src/core/astPruner.js";
import { readMemory, upsertMemory } from "./src/core/memoryManager.js";
import { normalizeProjectPath, resolveProjectRoot } from "./src/core/projectRoot.js";
import { compressFileWithDiet, readCodeWithDiet } from "./src/core/readPipeline.js";
import { compressFile } from "./src/core/semanticCompressor.js";
import { checkAndUpdateCache } from "./src/core/sessionCache.js";
import {
  calculateSavingsPercent,
  estimateTokens,
  formatFooter,
  getReport,
  recordMetric,
} from "./src/core/telemetry.js";
import { smartExec } from "./src/core/terminalFilter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function buildOrderServiceFixture(): string {
  return `using System;
using System.Collections.Generic;
using System.Data;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Dapper;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace ECommerce.Orders.Services
{
    public sealed record CreateOrderItemDto(Guid ProductId, string Sku, int Quantity, decimal UnitPrice);
    public sealed record CreateOrderRequest(Guid CustomerId, string Currency, string ShippingAddress, List<CreateOrderItemDto> Items);
    public sealed record OrderSummaryDto(Guid OrderId, string OrderNumber, string Status, decimal TotalAmount, DateTime CreatedAtUtc);

    [ApiController]
    [Authorize]
    [Route("api/v1/orders")]
    public class OrderService : ControllerBase
    {
        private readonly IDbConnection _db;
        private readonly ILogger<OrderService> _logger;
        private readonly string _defaultCurrency;

        public OrderService(IDbConnection db, ILogger<OrderService> logger, string defaultCurrency = "USD")
        {
            _db = db ?? throw new ArgumentNullException(nameof(db));
            _logger = logger ?? throw new ArgumentNullException(nameof(logger));
            _defaultCurrency = string.IsNullOrWhiteSpace(defaultCurrency) ? "USD" : defaultCurrency;
        }

        [HttpGet("{orderId:guid}")]
        public async Task<IActionResult> GetOrderByIdAsync(Guid orderId, CancellationToken ct)
        {
            const string orderSql = @"
                SELECT o.id, o.order_number, o.customer_id, o.status, o.currency, o.total_amount, o.created_at_utc
                FROM orders o
                WHERE o.id = @OrderId AND o.deleted_at_utc IS NULL;";

            const string itemsSql = @"
                SELECT i.id, i.product_id, i.sku, i.quantity, i.unit_price
                FROM order_items i
                WHERE i.order_id = @OrderId
                ORDER BY i.line_number ASC;";

            _logger.LogInformation("Fetching order {OrderId}", orderId);
            var order = await _db.QuerySingleOrDefaultAsync<dynamic>(
                new CommandDefinition(orderSql, new { OrderId = orderId }, cancellationToken: ct));

            if (order is null)
            {
                _logger.LogWarning("Order {OrderId} was not found", orderId);
                return NotFound(new { error = "OrderNotFound", orderId });
            }

            var items = (await _db.QueryAsync<dynamic>(
                new CommandDefinition(itemsSql, new { OrderId = orderId }, cancellationToken: ct))).ToList();

            return Ok(new { order, items });
        }

        [HttpPost]
        [Authorize(Roles = "Buyer,Admin")]
        public async Task<IActionResult> CreateOrderAsync([FromBody] CreateOrderRequest request, CancellationToken ct)
        {
            if (request is null || request.Items is null || request.Items.Count == 0)
            {
                return BadRequest(new { error = "Order must contain at least one line item." });
            }

            if (request.Items.Any(item => item.Quantity <= 0 || item.UnitPrice < 0m))
            {
                return BadRequest(new { error = "Line items must have positive quantity and non-negative unit price." });
            }

            var orderId = Guid.NewGuid();
            var orderNumber = $"ORD-{DateTime.UtcNow:yyyyMMdd}-{orderId.ToString("N")[..8].ToUpperInvariant()}";
            var currency = string.IsNullOrWhiteSpace(request.Currency) ? _defaultCurrency : request.Currency.Trim().ToUpperInvariant();
            var totalAmount = request.Items.Sum(i => i.Quantity * i.UnitPrice);

            if (_db.State != ConnectionState.Open)
            {
                _db.Open();
            }

            using var tx = _db.BeginTransaction();
            try
            {
                const string insertOrderSql = @"
                    INSERT INTO orders (id, order_number, customer_id, status, currency, shipping_address, total_amount, created_at_utc)
                    VALUES (@Id, @OrderNumber, @CustomerId, 'Pending', @Currency, @ShippingAddress, @TotalAmount, @CreatedAtUtc);";

                await _db.ExecuteAsync(new CommandDefinition(insertOrderSql, new
                {
                    Id = orderId,
                    OrderNumber = orderNumber,
                    request.CustomerId,
                    Currency = currency,
                    request.ShippingAddress,
                    TotalAmount = totalAmount,
                    CreatedAtUtc = DateTime.UtcNow
                }, transaction: tx, cancellationToken: ct));

                const string insertItemSql = @"
                    INSERT INTO order_items (id, order_id, line_number, product_id, sku, quantity, unit_price)
                    VALUES (@Id, @OrderId, @LineNumber, @ProductId, @Sku, @Quantity, @UnitPrice);";

                for (var idx = 0; idx < request.Items.Count; idx++)
                {
                    var item = request.Items[idx];
                    await _db.ExecuteAsync(new CommandDefinition(insertItemSql, new
                    {
                        Id = Guid.NewGuid(),
                        OrderId = orderId,
                        LineNumber = idx + 1,
                        item.ProductId,
                        item.Sku,
                        item.Quantity,
                        item.UnitPrice
                    }, transaction: tx, cancellationToken: ct));
                }

                tx.Commit();
                _logger.LogInformation("Created order {OrderNumber} ({OrderId}) totaling {TotalAmount} {Currency}",
                    orderNumber, orderId, totalAmount, currency);

                return CreatedAtAction(nameof(GetOrderByIdAsync), new { orderId }, new { orderId, orderNumber, totalAmount, currency });
            }
            catch (Exception ex)
            {
                tx.Rollback();
                _logger.LogError(ex, "Failed to create order for customer {CustomerId}", request.CustomerId);
                throw;
            }
        }

        [HttpPatch("{orderId:guid}/status")]
        public async Task<IActionResult> UpdateOrderStatusAsync(Guid orderId, [FromBody] string nextStatus, CancellationToken ct)
        {
            var allowedStatuses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "Pending", "Confirmed", "Packed", "Shipped", "Delivered", "Cancelled"
            };

            if (string.IsNullOrWhiteSpace(nextStatus) || !allowedStatuses.Contains(nextStatus))
            {
                return BadRequest(new { error = "InvalidOrderStatus", nextStatus });
            }

            const string updateSql = @"
                UPDATE orders
                SET status = @Status, updated_at_utc = @UpdatedAtUtc
                WHERE id = @OrderId AND deleted_at_utc IS NULL;";

            var rows = await _db.ExecuteAsync(new CommandDefinition(updateSql, new
            {
                OrderId = orderId,
                Status = nextStatus.Trim(),
                UpdatedAtUtc = DateTime.UtcNow
            }, cancellationToken: ct));

            if (rows == 0)
            {
                return NotFound(new { error = "OrderNotFound", orderId });
            }

            _logger.LogInformation("Updated order {OrderId} status to {Status}", orderId, nextStatus);
            return Ok(new { orderId, status = nextStatus });
        }

        [HttpPost("{orderId:guid}/cancel")]
        public async Task<IActionResult> CancelOrderAsync(Guid orderId, [FromBody] string reason, CancellationToken ct)
        {
            const string cancelSql = @"
                UPDATE orders
                SET status = 'Cancelled', cancellation_reason = @Reason, updated_at_utc = @UpdatedAtUtc
                WHERE id = @OrderId AND status IN ('Pending', 'Confirmed') AND deleted_at_utc IS NULL;";

            var affected = await _db.ExecuteAsync(new CommandDefinition(cancelSql, new
            {
                OrderId = orderId,
                Reason = string.IsNullOrWhiteSpace(reason) ? "CustomerRequested" : reason.Trim(),
                UpdatedAtUtc = DateTime.UtcNow
            }, cancellationToken: ct));

            if (affected == 0)
            {
                return Conflict(new { error = "OrderCannotBeCancelled", orderId });
            }

            _logger.LogWarning("Order {OrderId} cancelled. Reason: {Reason}", orderId, reason);
            return NoContent();
        }

        [HttpGet("customer/{customerId:guid}/summary")]
        public async Task<IActionResult> GetCustomerOrderSummaryAsync(Guid customerId, CancellationToken ct)
        {
            const string summarySql = @"
                SELECT id AS OrderId, order_number AS OrderNumber, status AS Status, total_amount AS TotalAmount, created_at_utc AS CreatedAtUtc
                FROM orders
                WHERE customer_id = @CustomerId AND deleted_at_utc IS NULL
                ORDER BY created_at_utc DESC
                LIMIT 50;";

            var summaries = (await _db.QueryAsync<OrderSummaryDto>(
                new CommandDefinition(summarySql, new { CustomerId = customerId }, cancellationToken: ct))).ToList();

            var lifetimeSpend = summaries.Where(s => !string.Equals(s.Status, "Cancelled", StringComparison.OrdinalIgnoreCase))
                .Sum(s => s.TotalAmount);

            return Ok(new { customerId, orderCount = summaries.Count, lifetimeSpend, recentOrders = summaries });
        }
    }
}
`;
}

function buildDashboardFixture(): string {
  return `"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";

export type OrderStatus = "Pending" | "Confirmed" | "Shipped" | "Delivered" | "Cancelled";

export interface OrderMetric {
  id: string;
  orderNumber: string;
  customerName: string;
  status: OrderStatus;
  totalAmount: number;
  currency: string;
  createdAt: string;
}

export interface DashboardFilter {
  search: string;
  status: OrderStatus | "ALL";
  period: "7d" | "30d" | "90d";
}

export interface DashboardProps {
  tenantId: string;
  initialPeriod?: "7d" | "30d" | "90d";
  onExportCsv?: (rows: OrderMetric[]) => void;
}

export function Dashboard({ tenantId, initialPeriod = "30d", onExportCsv }: DashboardProps) {
  const [orders, setOrders] = useState<OrderMetric[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [filter, setFilter] = useState<DashboardFilter>({
    search: "",
    status: "ALL",
    period: initialPeriod,
  });

  useEffect(() => {
    const controller = new AbortController();
    async function loadOrders() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(\`/api/v1/tenants/\${tenantId}/orders?period=\${filter.period}\`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(\`HTTP \${res.status}: Failed to fetch order metrics\`);
        }
        const payload = (await res.json()) as { items: OrderMetric[] };
        setOrders(payload.items ?? []);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setError(err instanceof Error ? err.message : "Unknown dashboard error");
        }
      } finally {
        setLoading(false);
      }
    }
    void loadOrders();
    return () => controller.abort();
  }, [tenantId, filter.period]);

  const filteredOrders = useMemo(() => {
    const term = filter.search.trim().toLowerCase();
    return orders.filter((order) => {
      const matchesStatus = filter.status === "ALL" || order.status === filter.status;
      const matchesTerm =
        term.length === 0 ||
        order.orderNumber.toLowerCase().includes(term) ||
        order.customerName.toLowerCase().includes(term);
      return matchesStatus && matchesTerm;
    });
  }, [orders, filter.search, filter.status]);

  const kpiSummary = useMemo(() => {
    const activeOrders = filteredOrders.filter((o) => o.status !== "Cancelled");
    const totalRevenue = activeOrders.reduce((acc, item) => acc + item.totalAmount, 0);
    const pendingCount = activeOrders.filter((o) => o.status === "Pending").length;
    const deliveredCount = activeOrders.filter((o) => o.status === "Delivered").length;
    const avgValue = activeOrders.length > 0 ? totalRevenue / activeOrders.length : 0;
    return {
      totalRevenue,
      pendingCount,
      deliveredCount,
      avgValue,
      activeCount: activeOrders.length,
    };
  }, [filteredOrders]);

  const handleSearchChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setFilter((prev) => ({ ...prev, search: value }));
  }, []);

  const handleStatusChange = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    const value = event.target.value as DashboardFilter["status"];
    setFilter((prev) => ({ ...prev, status: value }));
  }, []);

  const handleExportClick = useCallback(() => {
    if (onExportCsv) {
      onExportCsv(filteredOrders);
    }
  }, [onExportCsv, filteredOrders]);

  return (
    <section className="mx-auto flex max-w-7xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Operations Order Dashboard</h1>
          <p className="text-sm text-slate-500">Tenant: {tenantId} | Window: {filter.period}</p>
        </div>
        <div className="flex items-center gap-3">
          <input
            type="search"
            value={filter.search}
            onChange={handleSearchChange}
            placeholder="Filter by order # or customer..."
            className="rounded-md border border-slate-300 px-3 py-2 text-sm shadow-sm"
          />
          <select
            value={filter.status}
            onChange={handleStatusChange}
            className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm"
          >
            <option value="ALL">All Statuses</option>
            <option value="Pending">Pending</option>
            <option value="Confirmed">Confirmed</option>
            <option value="Shipped">Shipped</option>
            <option value="Delivered">Delivered</option>
            <option value="Cancelled">Cancelled</option>
          </select>
          <button
            type="button"
            onClick={handleExportClick}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
          >
            Export CSV
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="rounded-md border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
          Failed to load orders: {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <article className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <span className="text-xs font-medium uppercase text-slate-500">Active Revenue</span>
          <strong className="mt-1 block text-2xl font-bold text-slate-900">\${kpiSummary.totalRevenue.toFixed(2)}</strong>
        </article>
        <article className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <span className="text-xs font-medium uppercase text-slate-500">Average Ticket</span>
          <strong className="mt-1 block text-2xl font-bold text-slate-900">\${kpiSummary.avgValue.toFixed(2)}</strong>
        </article>
        <article className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <span className="text-xs font-medium uppercase text-slate-500">Pending Queue</span>
          <strong className="mt-1 block text-2xl font-bold text-amber-600">{kpiSummary.pendingCount}</strong>
        </article>
        <article className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <span className="text-xs font-medium uppercase text-slate-500">Delivered</span>
          <strong className="mt-1 block text-2xl font-bold text-emerald-600">{kpiSummary.deliveredCount}</strong>
        </article>
      </div>

      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
        {loading ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading order telemetry...</div>
        ) : (
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Order</th>
                <th className="px-4 py-3">Customer</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Total</th>
                <th className="px-4 py-3">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredOrders.map((order) => (
                <tr key={order.id} className={selectedOrderId === order.id ? "bg-indigo-50" : "hover:bg-slate-50"}>
                  <td className="px-4 py-3 font-mono font-medium text-slate-900">{order.orderNumber}</td>
                  <td className="px-4 py-3 text-slate-700">{order.customerName}</td>
                  <td className="px-4 py-3">{order.status}</td>
                  <td className="px-4 py-3">{order.currency} {order.totalAmount.toFixed(2)}</td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => setSelectedOrderId(order.id)}
                      className="text-indigo-600 hover:underline"
                    >
                      Inspect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
`;
}

function buildCatalogFixture(): string {
  const categories = ["Electronics", "Peripherals", "Storage", "Networking", "Accessories"];
  const items = Array.from({ length: 50 }, (_, index) => {
    const id = index + 1;
    const category = categories[index % categories.length];
    return {
      id: `prod-${String(id).padStart(4, "0")}`,
      sku: `SKU-${category.slice(0, 3).toUpperCase()}-${1000 + id}`,
      name: `Enterprise ${category} Module Gen-${(id % 4) + 1} #${id}`,
      category,
      description: `High-reliability ${category.toLowerCase()} unit engineered for continuous enterprise workloads and telemetry integration.`,
      price: Number((49.9 + id * 7.25).toFixed(2)),
      currency: "USD",
      stockQuantity: 15 + (id * 3) % 120,
      warehouseCode: `WH-${(id % 3) + 1}`,
      supplier: {
        code: `SUP-${10 + (id % 5)}`,
        leadTimeDays: 2 + (id % 7),
      },
      tags: ["enterprise", category.toLowerCase(), "verified"],
      isActive: id % 9 !== 0,
      updatedAt: "2026-11-01T12:00:00Z",
    };
  });
  return JSON.stringify(items, null, 2);
}

async function runTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "token-diet-test-"));
  const noGitTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "token-diet-nogit-"));
  const testHome = path.join(tempDir, ".token-diet-home");
  const prevTokenDietHome = process.env.TOKEN_DIET_HOME;
  process.env.TOKEN_DIET_HOME = testHome;
  console.log(`[test-runner] Created isolated temp dir: ${tempDir}`);

  try {
    // Prepare realistic project fixtures
    const orderPath = path.join(tempDir, "OrderService.cs");
    const dashboardPath = path.join(tempDir, "Dashboard.tsx");
    const catalogPath = path.join(tempDir, "catalog.json");
    const failScriptPath = path.join(tempDir, "emit-fail.mjs");

    const orderContent = buildOrderServiceFixture();
    const dashboardContent = buildDashboardFixture();
    const catalogContent = buildCatalogFixture();

    fs.writeFileSync(orderPath, orderContent, "utf8");
    fs.writeFileSync(dashboardPath, dashboardContent, "utf8");
    fs.writeFileSync(catalogPath, catalogContent, "utf8");
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "sample-orders-app", version: "1.0.0", dependencies: { react: "^19.0.0" } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tempDir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", strict: true } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      failScriptPath,
      [
        "for (let i = 0; i < 80; i++) {",
        "  console.log(`warning CS0168: The variable 'unused_${i}' is declared but never used in OrderService.cs`);",
        "}",
        "console.error(\"src/OrderService.ts(42,15): error TS2322: Type 'string' is not assignable to type 'number'.\");",
        "console.error(\"Error: Typecheck failed during strict build verification\");",
        "for (let j = 0; j < 10; j++) {",
        "  console.error(`    at step${j} (src/pipeline/stage${j}.ts:${10 + j}:5)`);",
        "}",
        "process.exit(1);",
      ].join("\n"),
      "utf8"
    );

    // 1. Test extractSkeleton on OrderService.cs and Dashboard.tsx (> 60% savings on BOTH)
    console.log("[1/10] Testing AST extractSkeleton on OrderService.cs and Dashboard.tsx...");
    const orderRawTokens = estimateTokens(orderContent);
    const orderSkeleton = extractSkeleton(orderPath);
    const orderSkeletonTokens = estimateTokens(orderSkeleton);
    const orderSkeletonSavings = 1 - orderSkeletonTokens / orderRawTokens;

    assert.ok(orderSkeleton.includes("OrderService"), "C# skeleton must include class OrderService");
    assert.ok(orderSkeleton.includes("CreateOrderAsync"), "C# skeleton must include CreateOrderAsync signature");
    assert.ok(/\[L\d+-L\d+\]/.test(orderSkeleton), "C# skeleton must include [Lstart-Lend] line ranges");
    assert.ok(
      orderSkeletonSavings > 0.6,
      `Expected OrderService.cs skeleton savings > 60%, got ${(orderSkeletonSavings * 100).toFixed(1)}%`
    );
    recordMetric(tempDir, "diet_read_skeleton", orderRawTokens, orderSkeletonTokens, false);

    const dashboardRawTokens = estimateTokens(dashboardContent);
    const dashboardSkeleton = extractSkeleton(dashboardPath);
    const dashboardSkeletonTokens = estimateTokens(dashboardSkeleton);
    const dashboardSkeletonSavings = 1 - dashboardSkeletonTokens / dashboardRawTokens;

    assert.ok(dashboardSkeleton.includes("DashboardProps"), "TSX skeleton must retain DashboardProps interface");
    assert.ok(dashboardSkeleton.includes("Dashboard"), "TSX skeleton must retain Dashboard signature");
    assert.ok(/\[L\d+-L\d+\]/.test(dashboardSkeleton), "TSX skeleton must include [Lstart-Lend] line ranges");
    assert.ok(
      dashboardSkeletonSavings > 0.6,
      `Expected Dashboard.tsx skeleton savings > 60%, got ${(dashboardSkeletonSavings * 100).toFixed(1)}%`
    );
    recordMetric(tempDir, "diet_read_skeleton", dashboardRawTokens, dashboardSkeletonTokens, false);
    console.log(
      `      OrderService.cs savings: ${(orderSkeletonSavings * 100).toFixed(1)}% | Dashboard.tsx savings: ${(dashboardSkeletonSavings * 100).toFixed(1)}%`
    );

    // 2. Test extractSymbol + sessionCache (1st miss, 2nd cache hit > 90% savings)
    console.log("[2/10] Testing extractSymbol + checkAndUpdateCache...");
    const symbolCode = extractSymbol(orderPath, "CreateOrderAsync");
    assert.ok(symbolCode.includes("CreateOrderAsync"), "Extracted symbol must contain CreateOrderAsync");
    assert.ok(symbolCode.includes("[HttpPost]"), "Extracted symbol must include attribute decorator above method");
    assert.ok(/^\d+:\s+/m.test(symbolCode), "Extracted symbol lines must be 1-based numbered");
    assert.ok(!symbolCode.includes("CancelOrderAsync"), "Extracted symbol must not leak sibling methods");

    const cacheMiss = checkAndUpdateCache(orderPath, "CreateOrderAsync", symbolCode);
    assert.equal(cacheMiss.isCacheHit, false, "First cache read must be a miss");
    assert.equal(cacheMiss.output, symbolCode, "First cache read must return symbol code");
    const symbolSentTokens1 = estimateTokens(cacheMiss.output);
    recordMetric(tempDir, "diet_read_symbol", orderRawTokens, symbolSentTokens1, cacheMiss.isCacheHit);

    const cacheHit = checkAndUpdateCache(orderPath, "CreateOrderAsync", symbolCode);
    assert.equal(cacheHit.isCacheHit, true, "Second consecutive cache read must be a cache hit");
    assert.ok(
      cacheHit.output.includes("[CACHE HIT - UNCHANGED]"),
      "Cache hit output must contain [CACHE HIT - UNCHANGED]"
    );
    const symbolSentTokens2 = estimateTokens(cacheHit.output);
    const cacheHitSavings = 1 - symbolSentTokens2 / orderRawTokens;
    assert.ok(
      cacheHitSavings > 0.9,
      `Expected cache hit savings > 90%, got ${(cacheHitSavings * 100).toFixed(1)}%`
    );
    recordMetric(tempDir, "diet_read_symbol", orderRawTokens, symbolSentTokens2, cacheHit.isCacheHit);
    console.log(`      Cache hit savings: ${(cacheHitSavings * 100).toFixed(1)}%`);

    // 3. Test smartExec (exit 0 suppression & exit != 0 error/stack compression <= 60 lines)
    console.log("[3/10] Testing smartExec on noisy exit-0 and failing exit-1 commands...");
    const noisySuccessCmd =
      "node -e \"for(let i=0;i<60;i++) console.log('warning CS0168: unused variable v' + i + ' during build step');\"";
    const execOk = await smartExec(noisySuccessCmd, tempDir);
    assert.equal(execOk.exitCode, 0, "Expected exitCode 0 for noisy success command");
    assert.ok(execOk.output.includes("[SUCCESS - Exit 0]"), "Exit 0 output must include [SUCCESS - Exit 0]");
    assert.ok(execOk.rawTokens > execOk.sentTokens * 3, "Exit 0 must strongly suppress verbose logs");
    recordMetric(tempDir, "diet_smart_exec", execOk.rawTokens, execOk.sentTokens, false);

    const execFail = await smartExec(`node "${failScriptPath}"`, tempDir);
    assert.notEqual(execFail.exitCode, 0, "Expected non-zero exitCode for failing command");
    assert.ok(execFail.output.includes("error TS2322"), "Failing output must preserve error TS2322");
    assert.ok(!execFail.output.includes("warning CS0168"), "Failing output must strip noisy warnings");
    const failLines = execFail.output.split(/\r?\n/);
    assert.ok(failLines.length <= 60, `Expected <= 60 compressed error lines, got ${failLines.length}`);
    recordMetric(tempDir, "diet_smart_exec", execFail.rawTokens, execFail.sentTokens, false);
    console.log(
      `      smartExec exit-0 sent ${execOk.sentTokens}/${execOk.rawTokens} tokens | exit-1 kept ${failLines.length} lines`
    );

    // 4. Test compressFile on catalog.json (50 repeated items -> > 80% savings)
    console.log("[4/10] Testing compressFile on 50-item catalog.json...");
    const catalogRawTokens = estimateTokens(catalogContent);
    const compressedCatalog = await compressFile(catalogPath);
    const catalogSentTokens = estimateTokens(compressedCatalog);
    const catalogSavings = 1 - catalogSentTokens / catalogRawTokens;

    assert.ok(
      compressedCatalog.includes("sku") && compressedCatalog.includes("price"),
      "Compressed JSON must retain structural schema keys"
    );
    assert.ok(
      catalogSavings > 0.8,
      `Expected catalog.json compression savings > 80%, got ${(catalogSavings * 100).toFixed(1)}%`
    );
    recordMetric(tempDir, "diet_compress_file", catalogRawTokens, catalogSentTokens, false);
    console.log(`      catalog.json savings: ${(catalogSavings * 100).toFixed(1)}%`);

    // 5. Test readMemory / upsertMemory (< 150 tokens initial, dedup & cap at 12 decisions)
    console.log("[5/10] Testing readMemory & upsertMemory...");
    const initialMem = readMemory(tempDir);
    const memoryFilePath = path.join(tempDir, ".agent-memory.json");
    assert.ok(fs.existsSync(memoryFilePath), ".agent-memory.json must be created by readMemory");
    const initialMemTokens = estimateTokens(JSON.stringify(initialMem, null, 2));
    assert.ok(
      initialMemTokens < 150,
      `Expected initial memory summary < 150 tokens, got ${initialMemTokens}`
    );

    // Verify duplicate decision is ignored
    upsertMemory(tempDir, { decision: "Use Dapper for order SQL queries" });
    const afterDupMem = upsertMemory(tempDir, { decision: "Use Dapper for order SQL queries" });
    assert.equal(
      afterDupMem.decisions.filter((d) => d === "Use Dapper for order SQL queries").length,
      1,
      "Duplicate decisions must be deduplicated"
    );

    // Push 13 more unique decisions (14 total) and assert cap at 12
    for (let i = 1; i <= 13; i++) {
      upsertMemory(tempDir, { decision: `Architectural decision #${i}` });
    }
    const finalMem = readMemory(tempDir);
    assert.equal(finalMem.decisions.length, 12, "Decisions list must be capped at 12 entries");
    assert.ok(
      finalMem.decisions.includes("Architectural decision #13"),
      "Latest decision must be retained after cap"
    );
    assert.ok(
      !finalMem.decisions.includes("Use Dapper for order SQL queries"),
      "Oldest decisions beyond 12 must be trimmed"
    );
    console.log(`      Initial memory: ${initialMemTokens} tokens | Decisions capped at ${finalMem.decisions.length}`);

    // 6. Verify overall combined savings > 70% in getReport(tempDir) and print CLI stats dashboard
    console.log("[6/10] Verifying combined telemetry report (> 70%) & running stats dashboard...");
    const report = getReport(tempDir);
    assert.ok(report.project, "Expected project telemetry entry for tempDir");
    const projectSavingsPct =
      report.project.rawTokens > 0
        ? (report.project.savedTokens / report.project.rawTokens) * 100
        : 0;
    assert.ok(
      report.savedPercent > 70 && projectSavingsPct > 70,
      `Expected overall combined savings > 70%, got report.savedPercent=${report.savedPercent}% (project=${projectSavingsPct.toFixed(1)}%)`
    );

    const distCliPath = path.join(__dirname, "dist", "cli.js");
    const tsxCliPath = path.join(__dirname, "node_modules", "tsx", "dist", "cli.mjs");
    const runCliStats = (args: string[], homeDir: string): string =>
      fs.existsSync(distCliPath)
        ? execFileSync(process.execPath, [distCliPath, "stats", ...args], {
            cwd: __dirname,
            encoding: "utf8",
            env: { ...process.env, TOKEN_DIET_HOME: homeDir },
          })
        : execFileSync(process.execPath, [tsxCliPath, path.join(__dirname, "src", "cli.ts"), "stats", ...args], {
            cwd: __dirname,
            encoding: "utf8",
            env: { ...process.env, TOKEN_DIET_HOME: homeDir },
          });

    const statsStdout = runCliStats([tempDir], testHome);

    console.log("\n=== CLI STATS DASHBOARD OUTPUT ===");
    console.log(statsStdout.trimEnd());
    console.log("==================================\n");

    // 7. Telemetry exact math (Raw - Sent === Saved) & honest negative Savings %
    console.log("[7/10] Testing exact net telemetry math (Raw - Sent === Saved) & negative Savings %...");
    const home7 = path.join(tempDir, ".home-telemetry");
    process.env.TOKEN_DIET_HOME = home7;
    const projMixed = path.join(tempDir, "proj-mixed");
    const projOverhead = path.join(tempDir, "proj-overhead");
    fs.mkdirSync(path.join(projMixed, ".git"), { recursive: true });
    fs.mkdirSync(path.join(projOverhead, ".git"), { recursive: true });

    recordMetric(projMixed, "diet_smart_exec", 50, 80, false);
    recordMetric(projMixed, "diet_read_skeleton", 200, 100, false);
    recordMetric(projOverhead, "diet_smart_exec", 52, 67, false);

    const netGlobalReport = getReport();
    assert.equal(netGlobalReport.global.rawTokens, 302);
    assert.equal(netGlobalReport.global.sentTokens, 247);
    assert.equal(
      netGlobalReport.global.savedTokens,
      netGlobalReport.global.rawTokens - netGlobalReport.global.sentTokens,
      "Global savedTokens must equal exact rawTokens - sentTokens"
    );
    for (const [toolName, bucket] of Object.entries(netGlobalReport.global.byTool)) {
      assert.equal(
        bucket.savedTokens,
        bucket.rawTokens - bucket.sentTokens,
        `Tool ${toolName} savedTokens must equal rawTokens - sentTokens`
      );
    }
    for (const [projName, bucket] of Object.entries(netGlobalReport.global.byProject)) {
      assert.equal(
        bucket.savedTokens,
        bucket.rawTokens - bucket.sentTokens,
        `Project ${projName} savedTokens must equal rawTokens - sentTokens`
      );
    }

    const overheadReport = getReport(projOverhead);
    assert.ok(overheadReport.project, "Expected overhead project entry");
    assert.equal(overheadReport.project.savedTokens, -15);
    assert.equal(overheadReport.savedPercent, -28.8);
    assert.equal(calculateSavingsPercent(52, 67), -28.8);

    const negFooter = formatFooter(52, 67, false);
    assert.ok(
      negFooter.includes("Saved: -15 tokens (-28.8%)"),
      `Expected negative footer math, got: ${negFooter}`
    );

    const overheadStatsOut = runCliStats([projOverhead], home7);
    assert.ok(overheadStatsOut.includes("-15"), "CLI stats must display negative savedTokens (-15)");
    assert.ok(overheadStatsOut.includes("-28.8%"), "CLI stats must display negative savings % (-28.8%)");

    // Verify legacy clamped telemetry.json is healed on load
    fs.writeFileSync(
      path.join(home7, "telemetry.json"),
      JSON.stringify(
        {
          totalCalls: 2,
          rawTokens: 100,
          sentTokens: 120,
          savedTokens: 10,
          cacheHits: 0,
          byProject: {
            [projOverhead]: {
              calls: 2,
              rawTokens: 100,
              sentTokens: 120,
              savedTokens: 10,
              cacheHits: 0,
              tools: {
                diet_smart_exec: {
                  calls: 2,
                  rawTokens: 100,
                  sentTokens: 120,
                  savedTokens: 10,
                  cacheHits: 0,
                },
              },
            },
          },
          byTool: {
            diet_smart_exec: {
              calls: 2,
              rawTokens: 100,
              sentTokens: 120,
              savedTokens: 10,
              cacheHits: 0,
            },
          },
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );
    const healedReport = getReport(projOverhead);
    assert.equal(healedReport.global.savedTokens, -20, "Legacy inflated global savedTokens must be healed");
    assert.equal(healedReport.project?.savedTokens, -20, "Legacy inflated project savedTokens must be healed");
    assert.equal(healedReport.savedPercent, -20);

    // 8. Small-file bypass & anti-overhead passthrough
    console.log("[8/10] Testing small-file bypass (<150 tokens) & anti-overhead passthrough...");
    const home8 = path.join(tempDir, ".home-bypass");
    process.env.TOKEN_DIET_HOME = home8;

    const smallTsPath = path.join(tempDir, "small.ts");
    const smallTsContent = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    fs.writeFileSync(smallTsPath, smallTsContent, "utf8");

    const smallReadOutcome = readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: smallTsPath,
      symbolOrMode: "skeleton",
      extractor: (p) => extractSkeleton(p),
      enforceCwdOnRelative: false,
    });
    assert.equal(smallReadOutcome.isBypassed, true, "Small TS file must bypass skeleton compression");
    assert.equal(smallReadOutcome.output, smallTsContent, "Small TS file must return raw content without wrapper");
    assert.equal(smallReadOutcome.sentTokens, smallReadOutcome.rawTokens);
    assert.equal(smallReadOutcome.savedTokens, 0);
    assert.equal(smallReadOutcome.isCacheHit, false);

    const smallJsonPath = path.join(tempDir, "small.json");
    const smallJsonContent = JSON.stringify({ status: "ok", count: 3, tags: ["a", "b"] }, null, 2);
    fs.writeFileSync(smallJsonPath, smallJsonContent, "utf8");

    const smallCompressOutcome = await compressFileWithDiet({
      filePath: smallJsonPath,
      enforceCwdOnRelative: false,
    });
    assert.equal(smallCompressOutcome.isBypassed, true, "Small JSON file must bypass compression");
    assert.equal(smallCompressOutcome.output, smallJsonContent, "Small JSON file must return raw content");
    assert.equal(smallCompressOutcome.sentTokens, smallCompressOutcome.rawTokens);
    assert.equal(smallCompressOutcome.savedTokens, 0);

    // >= 150 tokens file of 1-line declarations where skeleton + footer >= rawTokens
    const oneLinerPath = path.join(tempDir, "one-liners.ts");
    const oneLinerContent = Array.from(
      { length: 20 },
      (_, idx) => `export function fn${String(idx + 1).padStart(2, "0")}(a: number): number { return a + ${idx}; }`
    ).join("\n");
    fs.writeFileSync(oneLinerPath, oneLinerContent, "utf8");

    const antiOverheadOutcome = readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: oneLinerPath,
      symbolOrMode: "skeleton",
      extractor: (p) => extractSkeleton(p),
      enforceCwdOnRelative: false,
    });
    assert.ok(antiOverheadOutcome.rawTokens >= 150, "Test fixture must be >= 150 tokens");
    assert.equal(antiOverheadOutcome.isBypassed, true, "Anti-overhead must bypass when skeleton+footer >= raw");
    assert.equal(antiOverheadOutcome.output, oneLinerContent, "Anti-overhead bypass must return exact raw content");
    assert.equal(antiOverheadOutcome.sentTokens, antiOverheadOutcome.rawTokens);
    assert.equal(antiOverheadOutcome.savedTokens, 0);

    // 9. Project root resolution (.git grouping, package.json fallback, Windows vs WSL normalization)
    console.log("[9/10] Testing .git project root grouping & Windows/WSL path normalization...");
    const home9 = path.join(tempDir, ".home-root");
    process.env.TOKEN_DIET_HOME = home9;

    const mockRepoDir = path.join(tempDir, "MockRepo");
    const mockFrontendDir = path.join(mockRepoDir, "frontend");
    const mockBackendCmdDir = path.join(mockRepoDir, "backend", "cmd");
    fs.mkdirSync(path.join(mockRepoDir, ".git"), { recursive: true });
    fs.mkdirSync(mockFrontendDir, { recursive: true });
    fs.mkdirSync(mockBackendCmdDir, { recursive: true });
    const mockFrontendPkg = path.join(mockFrontendDir, "package.json");
    const mockMainGo = path.join(mockBackendCmdDir, "main.go");
    fs.writeFileSync(mockFrontendPkg, "{\"name\":\"frontend\"}", "utf8");
    fs.writeFileSync(mockMainGo, "package main\nfunc main() {}\n", "utf8");

    const expectedMockRoot = resolveProjectRoot(mockRepoDir);
    assert.equal(resolveProjectRoot(mockFrontendDir), expectedMockRoot);
    assert.equal(resolveProjectRoot(mockFrontendPkg), expectedMockRoot);
    assert.equal(resolveProjectRoot(path.join(mockRepoDir, "backend")), expectedMockRoot);
    assert.equal(resolveProjectRoot(mockMainGo), expectedMockRoot);

    assert.equal(
      normalizeProjectPath("C:\\Users\\dev\\ApexHud\\backend"),
      normalizeProjectPath("/mnt/c/Users/dev/ApexHud/backend"),
      "Windows and WSL paths must normalize identically"
    );
    assert.equal(
      normalizeProjectPath("/mnt/c/Users/dev/ApexHud/backend/"),
      normalizeProjectPath("/mnt/c/Users/dev/ApexHud/backend"),
      "Trailing slashes must normalize identically"
    );

    const noGitAppDir = path.join(noGitTempDir, "NoGitApp");
    const noGitWebSrcDir = path.join(noGitAppDir, "packages", "web", "src");
    fs.mkdirSync(noGitWebSrcDir, { recursive: true });
    fs.writeFileSync(path.join(noGitAppDir, "package.json"), "{\"name\":\"root\"}", "utf8");
    fs.writeFileSync(path.join(noGitAppDir, "packages", "web", "package.json"), "{\"name\":\"web\"}", "utf8");
    const noGitEntry = path.join(noGitWebSrcDir, "index.ts");
    fs.writeFileSync(noGitEntry, "export const x = 1;\n", "utf8");
    const expectedNoGitRoot = normalizeProjectPath(fs.realpathSync(noGitAppDir));
    assert.equal(resolveProjectRoot(noGitEntry), expectedNoGitRoot);
    assert.equal(resolveProjectRoot(path.join(noGitAppDir, "packages", "web")), expectedNoGitRoot);

    recordMetric(mockRepoDir, "diet_project_memory", 300, 100, false);
    recordMetric(mockFrontendDir, "diet_smart_exec", 400, 50, false);
    recordMetric(path.join(mockRepoDir, "backend"), "diet_smart_exec", 500, 50, false);

    const groupedReport = getReport();
    assert.equal(Object.keys(groupedReport.global.byProject).length, 1, "Subfolders under .git must group into 1 project row");
    assert.equal(groupedReport.global.byProject[expectedMockRoot].calls, 3);
    const scopedFrontendReport = getReport(mockFrontendDir);
    assert.equal(scopedFrontendReport.project?.projectRoot, expectedMockRoot);
    assert.equal(scopedFrontendReport.project?.calls, 3);

    // 10. Persisted disk Cache Hit across reads/processes & invalidation on modification
    console.log("[10/10] Testing persisted disk cache hits across processes & invalidation on edit...");
    const home10 = path.join(tempDir, ".home-cache");
    process.env.TOKEN_DIET_HOME = home10;

    let extractorCalls = 0;
    const countingSkeleton = (p: string): string => {
      extractorCalls += 1;
      return extractSkeleton(p);
    };

    const read1 = readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: orderPath,
      symbolOrMode: "skeleton",
      extractor: countingSkeleton,
      enforceCwdOnRelative: false,
    });
    assert.equal(read1.isCacheHit, false, "First skeleton read must be a cache miss");
    assert.equal(read1.isBypassed, false);
    assert.equal(extractorCalls, 1);

    const diskCachePath = path.join(home10, "session-cache.json");
    assert.ok(fs.existsSync(diskCachePath), "session-cache.json must be persisted on disk");
    const persistedStore = JSON.parse(fs.readFileSync(diskCachePath, "utf8")) as Record<
      string,
      { fileMtimeMs?: number; fileSize?: number; rawHash?: string }
    >;
    const orderCacheEntry = Object.values(persistedStore)[0];
    assert.ok(orderCacheEntry, "Persisted cache entry must exist");
    assert.equal(typeof orderCacheEntry.fileMtimeMs, "number");
    assert.equal(typeof orderCacheEntry.fileSize, "number");
    assert.equal(typeof orderCacheEntry.rawHash, "string");

    const read2 = readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: orderPath,
      symbolOrMode: "skeleton",
      extractor: countingSkeleton,
      enforceCwdOnRelative: false,
    });
    assert.equal(read2.isCacheHit, true, "Second unchanged read must be a cache hit");
    assert.equal(extractorCalls, 1, "Disk cache fast-path must skip re-running extractor");
    assert.ok(read2.output.includes("[CACHE HIT - UNCHANGED]"));
    assert.equal(getReport().global.cacheHits, 1);

    // Spawn a fresh Node process to prove cache survives across process restarts
    const readPipelineUrl = pathToFileURL(path.join(__dirname, "dist", "core", "readPipeline.js")).href;
    const astPrunerUrl = pathToFileURL(path.join(__dirname, "dist", "core", "astPruner.js")).href;
    const crossProcScript = [
      `import { readCodeWithDiet } from ${JSON.stringify(readPipelineUrl)};`,
      `import { extractSkeleton } from ${JSON.stringify(astPrunerUrl)};`,
      `const res = readCodeWithDiet({ toolName: 'diet_read_skeleton', filePath: ${JSON.stringify(orderPath)}, symbolOrMode: 'skeleton', extractor: (p) => extractSkeleton(p), enforceCwdOnRelative: false });`,
      "console.log(JSON.stringify({ isCacheHit: res.isCacheHit, isBypassed: res.isBypassed }));",
    ].join("\n");
    const crossProcStdout = execFileSync(process.execPath, ["--input-type=module", "-e", crossProcScript], {
      cwd: __dirname,
      encoding: "utf8",
      env: { ...process.env, TOKEN_DIET_HOME: home10 },
    });
    const crossProcRes = JSON.parse(crossProcStdout.trim()) as { isCacheHit: boolean; isBypassed: boolean };
    assert.equal(crossProcRes.isCacheHit, true, "Fresh process must observe persisted disk cache hit");
    assert.equal(getReport().global.cacheHits, 2);

    // Modify file on disk -> cache must invalidate
    const modifiedOrderContent = orderContent.replace(
      "public async Task<IActionResult> CancelOrderAsync(",
      "public async Task<IActionResult> CancelOrderV2Async("
    );
    fs.writeFileSync(orderPath, modifiedOrderContent, "utf8");

    const read3 = readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: orderPath,
      symbolOrMode: "skeleton",
      extractor: countingSkeleton,
      enforceCwdOnRelative: false,
    });
    assert.equal(read3.isCacheHit, false, "Modified file must invalidate persisted cache");
    assert.equal(extractorCalls, 2);

    const read4 = readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: orderPath,
      symbolOrMode: "skeleton",
      extractor: countingSkeleton,
      enforceCwdOnRelative: false,
    });
    assert.equal(read4.isCacheHit, true, "Read after modified file must hit cache again");
    assert.equal(extractorCalls, 2);
    assert.equal(getReport().global.cacheHits, 3);

    // Verify compressFileWithDiet cache hit & invalidation
    const comp1 = await compressFileWithDiet({
      filePath: catalogPath,
      enforceCwdOnRelative: false,
    });
    assert.equal(comp1.isCacheHit, false);
    assert.equal(comp1.isBypassed, false);

    const comp2 = await compressFileWithDiet({
      filePath: catalogPath,
      enforceCwdOnRelative: false,
    });
    assert.equal(comp2.isCacheHit, true, "Second compressFileWithDiet read must hit disk cache");

    const modifiedCatalogContent = catalogContent.replace(
      "Enterprise Electronics Module Gen-2 #1",
      "Modified Electronics Module Gen-9 #1"
    );
    assert.notEqual(modifiedCatalogContent, catalogContent);
    fs.writeFileSync(catalogPath, modifiedCatalogContent, "utf8");
    const comp3 = await compressFileWithDiet({
      filePath: catalogPath,
      enforceCwdOnRelative: false,
    });
    assert.equal(comp3.isCacheHit, false, "Modified catalog.json must invalidate compressFileWithDiet cache");

    console.log(`[PASS] All 10 end-to-end assertions passed! Combined savings: ${projectSavingsPct.toFixed(1)}%`);
  } finally {
    if (prevTokenDietHome === undefined) {
      delete process.env.TOKEN_DIET_HOME;
    } else {
      process.env.TOKEN_DIET_HOME = prevTokenDietHome;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(noGitTempDir, { recursive: true, force: true });
    console.log(`[test-runner] Cleaned up temp dir: ${tempDir}`);
  }
}

runTests().catch((error) => {
  console.error("[FAIL] test-runner.ts failed:", error);
  process.exit(1);
});
