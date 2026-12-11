import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { extractSkeleton, extractSymbol } from "./src/core/astPruner.js";
import { runBatchExec } from "./src/core/batchExec.js";
import { readMemory, upsertMemory } from "./src/core/memoryManager.js";
import { normalizeProjectPath, resolveProjectRoot } from "./src/core/projectRoot.js";
import {
  compressFileWithDiet,
  readBatchSkeletonsWithDiet,
  readCodeWithDiet,
} from "./src/core/readPipeline.js";
import { compressFile } from "./src/core/semanticCompressor.js";
import { checkAndUpdateCache, MAX_CACHE_ENTRIES } from "./src/core/sessionCache.js";
import {
  calculateSavingsPercent,
  estimateTokens,
  formatFooter,
  getReport,
  recordMetric,
} from "./src/core/telemetry.js";
import { MAX_SMART_EXEC_RAW_TOKENS, smartExec } from "./src/core/terminalFilter.js";
import { buildWorkspaceMap, compileGitignore } from "./src/core/workspaceMap.js";
import {
  installMcp,
  NEVER_AUTO_APPROVE,
  READ_ONLY_TOOLS,
  SERVER_NAME,
  uninstallMcp,
} from "./src/setup/installer.js";
import { generateAgentRules } from "./src/templates/agentRules.js";
import { startUiServer } from "./src/ui/server.js";
import { isBlockedAddress, safeFetch, SsrfBlockedError } from "./src/web/safeFetch.js";
import { dietWebFetch, MAX_WEB_FETCH_RAW_TOKENS } from "./src/web/webFetch.js";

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
    console.log("[1/13] Testing AST extractSkeleton on OrderService.cs and Dashboard.tsx...");
    const orderRawTokens = estimateTokens(orderContent);
    const orderSkeleton = await extractSkeleton(orderPath);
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
    const dashboardSkeleton = await extractSkeleton(dashboardPath);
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
    console.log("[2/13] Testing extractSymbol + checkAndUpdateCache...");
    const symbolCode = await extractSymbol(orderPath, "CreateOrderAsync");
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
    console.log("[8/13] Testing small-file bypass (<150 tokens) & anti-overhead passthrough...");
    const home8 = path.join(tempDir, ".home-bypass");
    process.env.TOKEN_DIET_HOME = home8;

    const smallTsPath = path.join(tempDir, "small.ts");
    const smallTsContent = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    fs.writeFileSync(smallTsPath, smallTsContent, "utf8");

    const smallReadOutcome = await readCodeWithDiet({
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

    const antiOverheadOutcome = await readCodeWithDiet({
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
    console.log("[10/13] Testing persisted disk cache hits across processes & invalidation on edit...");
    const home10 = path.join(tempDir, ".home-cache");
    process.env.TOKEN_DIET_HOME = home10;

    let extractorCalls = 0;
    const countingSkeleton = async (p: string): Promise<string> => {
      extractorCalls += 1;
      return extractSkeleton(p);
    };

    const read1 = await readCodeWithDiet({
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
      { fileMtimeMs?: number; fileSize?: number; rawHash?: string; lastAccessedMs?: number }
    >;
    const orderCacheEntry = Object.values(persistedStore)[0];
    assert.ok(orderCacheEntry, "Persisted cache entry must exist");
    assert.equal(typeof orderCacheEntry.fileMtimeMs, "number");
    assert.equal(typeof orderCacheEntry.fileSize, "number");
    assert.equal(typeof orderCacheEntry.rawHash, "string");
    assert.equal(typeof orderCacheEntry.lastAccessedMs, "number");

    const read2 = await readCodeWithDiet({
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
      `const res = await readCodeWithDiet({ toolName: 'diet_read_skeleton', filePath: ${JSON.stringify(orderPath)}, symbolOrMode: 'skeleton', extractor: (p) => extractSkeleton(p), enforceCwdOnRelative: false });`,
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

    const read3 = await readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: orderPath,
      symbolOrMode: "skeleton",
      extractor: countingSkeleton,
      enforceCwdOnRelative: false,
    });
    assert.equal(read3.isCacheHit, false, "Modified file must invalidate persisted cache");
    assert.equal(extractorCalls, 2);

    const read4 = await readCodeWithDiet({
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

    // 11. Real WASM AST for modern C# tuples/generics/attributes/records, TS/Go/Python, fallback & max_tokens degradation
    console.log("[11/13] Testing web-tree-sitter WASM AST (C# tuples/attributes, TS, Go, Python, fallback & max_tokens)...");
    const modernCsPath = path.join(tempDir, "CargoController.cs");
    const modernCsContent = `using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Logistics.Cargo
{
    public sealed record CargoRangeDto(int MinTemp, int MaxTemp, string Unit);

    /// <summary>
    /// Controller responsible for cargo temperature rules and dispatch validation.
    /// </summary>
    [ApiController]
    [Authorize]
    public class CargoController : ControllerBase
    {
        private readonly Dictionary<string, (int Min, int Max)> _overrideRanges = new();
        private readonly string _defaultUnit = "C";

        /// <summary>
        /// Resolves temperature bounds for a cargo classification.
        /// </summary>
        [HttpPost("temperature-range")]
        [Authorize(Roles = "Ops,Admin")]
        public static (int MinTemp, int MaxTemp) ResolveCargoTemperatureRange(string cargoCode, bool isFrozen)
        {
            var normalized = cargoCode?.Trim().ToUpperInvariant() ?? "GEN";
            if (isFrozen)
            {
                return (-25, -18);
            }
            return normalized == "PHARMA" ? (2, 8) : (15, 25);
        }

        [HttpGet("validate/{shipmentId:guid}")]
        public async Task<(bool IsValid, string Reason)> ValidateShipmentAsync(Guid shipmentId, CancellationToken ct)
        {
            await Task.Delay(10, ct);
            if (shipmentId == Guid.Empty)
            {
                return (false, "Invalid shipment identifier");
            }
            return (true, "OK");
        }

        private (int Min, int Max) ComputeInternalFallback(string code)
        {
            var hash = code.Length * 3;
            var low = Math.Max(-10, hash - 20);
            var high = low + 10;
            return (low, high);
        }

        internal void ResetInternalCache()
        {
            _overrideRanges.Clear();
            Console.WriteLine("Cache cleared");
            Console.WriteLine("Metrics flushed");
            Console.WriteLine("Done");
        }
    }
}
`;
    fs.writeFileSync(modernCsPath, modernCsContent, "utf8");

    const modernCsSkel = await extractSkeleton(modernCsPath);
    assert.ok(
      modernCsSkel.includes("(int MinTemp, int MaxTemp) ResolveCargoTemperatureRange"),
      "C# AST skeleton must preserve named tuple return signature"
    );
    assert.ok(
      modernCsSkel.includes("Task<(bool IsValid, string Reason)> ValidateShipmentAsync"),
      "C# AST skeleton must preserve nested generic tuple return type"
    );
    assert.ok(
      modernCsSkel.includes('[HttpPost("temperature-range")]'),
      "C# AST skeleton must preserve C# attributes"
    );
    assert.ok(
      modernCsSkel.includes("CargoRangeDto"),
      "C# AST skeleton must preserve C# record declaration"
    );
    assert.ok(/\[L\d+-L\d+\]/.test(modernCsSkel), "C# AST skeleton must include line ranges");

    const tupleSymbol = await extractSymbol(modernCsPath, "ResolveCargoTemperatureRange");
    assert.ok(tupleSymbol.includes('[HttpPost("temperature-range")]'), "extractSymbol must include attribute above C# tuple method");
    assert.ok(tupleSymbol.includes("public static (int MinTemp, int MaxTemp) ResolveCargoTemperatureRange"), "extractSymbol must include full tuple return signature");
    assert.ok(!tupleSymbol.includes("ValidateShipmentAsync"), "extractSymbol must not leak sibling methods");

    // Test progressive degradation via max_tokens
    const level1CsSkel = await extractSkeleton(modernCsPath, { detailLevel: 1 });
    assert.ok(!level1CsSkel.includes("Resolves temperature bounds"), "Level 1 must strip XML doc comments");
    assert.ok(level1CsSkel.includes("ComputeInternalFallback"), "Level 1 must still retain private members");

    const level2CsSkel = await extractSkeleton(modernCsPath, { detailLevel: 2 });
    assert.ok(!level2CsSkel.includes("ComputeInternalFallback"), "Level 2 must hide private methods");
    assert.ok(!level2CsSkel.includes("ResetInternalCache"), "Level 2 must hide internal methods");
    assert.ok(!level2CsSkel.includes("_overrideRanges"), "Level 2 must hide private fields");
    assert.ok(level2CsSkel.includes("ResolveCargoTemperatureRange"), "Level 2 must retain public methods");

    const tightBudgetCs = await extractSkeleton(modernCsPath, { maxTokens: 120 });
    assert.ok(
      estimateTokens(tightBudgetCs) <= 120,
      `Expected maxTokens=120 skeleton to fit <= 120 tokens, got ${estimateTokens(tightBudgetCs)}`
    );
    assert.ok(tightBudgetCs.includes("ResolveCargoTemperatureRange"), "Tight budget skeleton must keep compact public signatures");

    // TS, Go, Python, and unsupported extension (.java) fallback checks
    const modernTsPath = path.join(tempDir, "TelemetryService.ts");
    const modernTsContent = `/**
 * Injectable telemetry aggregator.
 */
@Injectable()
export class TelemetryService {
  private readonly buffer: string[] = [];

  public async flushBatch(items: Map<string, Promise<[boolean, string]>>): Promise<number> {
    let count = 0;
    for (const [key] of items) {
      this.buffer.push(key);
      count++;
    }
    return count;
  }

  private normalizeKey(raw: string): string {
    const trimmed = raw.trim();
    const upper = trimmed.toUpperCase();
    return upper;
  }
}

export const resolveCargoAsync = async (
  code: string,
  opts: { frozen: boolean },
): Promise<[number, number]> => {
  const base = opts.frozen ? -20 : 15;
  const max = base + 8;
  const adjusted = code.length > 3 ? base : base - 2;
  return [adjusted, max];
};
`;
    fs.writeFileSync(modernTsPath, modernTsContent, "utf8");
    const tsSkel = await extractSkeleton(modernTsPath);
    assert.ok(tsSkel.includes("@Injectable()"), "TS skeleton must preserve @Injectable decorator");
    assert.ok(tsSkel.includes("export const resolveCargoAsync"), "TS skeleton must preserve exported arrow function");
    assert.ok(tsSkel.includes("lines hidden"), "TS skeleton must collapse >3-line bodies");
    const tsArrowSym = await extractSymbol(modernTsPath, "resolveCargoAsync");
    assert.ok(tsArrowSym.includes("export const resolveCargoAsync"), "extractSymbol must locate exported arrow function");

    const goPath = path.join(tempDir, "cargo_store.go");
    const goContent = `package cargo

type CargoStore struct {
    region string
}

func (s *CargoStore) GetRange(code string) (int, int, error) {
    if code == "" {
        return 0, 0, nil
    }
    if code == "FROZEN" {
        return -25, -18, nil
    }
    return 15, 25, nil
}

func computeInternal(v int) int {
    a := v + 1
    b := a * 2
    c := b - 3
    return c
}
`;
    fs.writeFileSync(goPath, goContent, "utf8");
    const goSkel = await extractSkeleton(goPath);
    assert.ok(goSkel.includes("CargoStore") && goSkel.includes("GetRange"), "Go skeleton must detect struct and receiver method");
    const goSym = await extractSymbol(goPath, "CargoStore.GetRange");
    assert.ok(goSym.includes("func (s *CargoStore) GetRange"), "Go extractSymbol must support Receiver.Method lookup");

    const pyPath = path.join(tempDir, "cargo_rules.py");
    const pyContent = `from dataclasses import dataclass

@dataclass
class CargoRule:
    code: str

    async def resolve_range(self, frozen: bool) -> tuple[int, int]:
        """Resolve min/max range."""
        if frozen:
            low = -25
            high = -18
            return (low, high)
        return (15, 25)

    def _internal_helper(self, val: int) -> int:
        x = val + 1
        y = x * 2
        z = y + 3
        return z
`;
    fs.writeFileSync(pyPath, pyContent, "utf8");
    const pySkel = await extractSkeleton(pyPath);
    assert.ok(pySkel.includes("@dataclass") && pySkel.includes("resolve_range"), "Python AST skeleton must detect @dataclass and async def");
    const pySym = await extractSymbol(pyPath, "resolve_range");
    assert.ok(pySym.includes("async def resolve_range"), "Python extractSymbol must extract async def");

    const javaFallbackPath = path.join(tempDir, "LegacyOrder.java");
    const javaContent = `public class LegacyOrder {
    public String getStatus(String id) {
        if (id == null) {
            return "UNKNOWN";
        }
        String clean = id.trim();
        return clean.isEmpty() ? "EMPTY" : "OK";
    }
}
`;
    fs.writeFileSync(javaFallbackPath, javaContent, "utf8");
    const javaSkel = await extractSkeleton(javaFallbackPath);
    assert.ok(javaSkel.includes("LegacyOrder") && javaSkel.includes("getStatus"), "Unsupported .java must fall back cleanly to legacy parser");

    // 12. Semantic Delta Diff ([UPDATED - SEMANTIC DIFF]) + Telemetry + LRU eviction
    console.log("[12/13] Testing [UPDATED - SEMANTIC DIFF] on small edits, telemetry tracking & LRU...");
    const home12 = path.join(tempDir, ".home-semantic-diff");
    process.env.TOKEN_DIET_HOME = home12;

    const firstDiffRead = await readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: modernCsPath,
      symbolOrMode: "skeleton",
      extractor: (p) => extractSkeleton(p),
      enforceCwdOnRelative: false,
    });
    assert.equal(firstDiffRead.isCacheHit, false);
    assert.equal(firstDiffRead.isDiff, false);

    // Edit 2 lines inside ResolveCargoTemperatureRange (in-place body edit!)
    const editedModernCs = modernCsContent.replace(
      "return normalized == \"PHARMA\" ? (2, 8) : (15, 25);",
      "if (normalized == \"PHARMA\") return (2, 8);\n            return normalized == \"CHILLED\" ? (0, 4) : (15, 25);"
    );
    fs.writeFileSync(modernCsPath, editedModernCs, "utf8");

    const secondDiffRead = await readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: modernCsPath,
      symbolOrMode: "skeleton",
      extractor: (p) => extractSkeleton(p),
      enforceCwdOnRelative: false,
    });
    assert.equal(secondDiffRead.isCacheHit, false, "Edited file must not be treated as unchanged cache hit");
    assert.equal(secondDiffRead.isDiff, true, "Small edit (<35%) must trigger semantic diff");
    assert.ok(
      secondDiffRead.output.includes("[UPDATED - SEMANTIC DIFF]"),
      `Expected [UPDATED - SEMANTIC DIFF] header, got:\n${secondDiffRead.output}`
    );
    assert.ok(
      /@@ -\d+,\d+ \+\d+,\d+ @@/.test(secondDiffRead.output),
      "Semantic diff must include unified @@ -a,b +c,d @@ hunk"
    );
    assert.ok(
      secondDiffRead.output.includes("ResolveCargoTemperatureRange"),
      "Semantic diff must report affected AST symbol name"
    );
    assert.ok(secondDiffRead.savedTokens > 0, "Semantic diff must achieve positive token savings");

    const diffReport = getReport(tempDir);
    assert.ok((diffReport.global.byTool.diet_read_skeleton?.semanticDiffs ?? 0) >= 1, "Telemetry must track semanticDiffs");
    assert.equal(
      diffReport.global.savedTokens,
      diffReport.global.rawTokens - diffReport.global.sentTokens,
      "Telemetry savedTokens must remain exact after semantic diff"
    );

    // Large edit (> 50%) must return full skeleton instead of semantic diff
    const heavilyEditedCs = Array.from(
      { length: 30 },
      (_, idx) => `    public void DynamicMethod${idx}() {\n        var a = ${idx};\n        var b = a + 1;\n        var c = b + 2;\n        Console.WriteLine(c);\n    }`
    ).join("\n");
    fs.writeFileSync(modernCsPath, `namespace Logistics.Cargo {\npublic class CargoController {\n${heavilyEditedCs}\n}\n}\n`, "utf8");

    const largeEditRead = await readCodeWithDiet({
      toolName: "diet_read_skeleton",
      filePath: modernCsPath,
      symbolOrMode: "skeleton",
      extractor: (p) => extractSkeleton(p),
      enforceCwdOnRelative: false,
    });
    assert.equal(largeEditRead.isDiff, false, "Large rewrite (>35%) must return full skeleton instead of diff");
    assert.ok(!largeEditRead.output.includes("[UPDATED - SEMANTIC DIFF]"));

    // Restore clean modernCsContent and verify LRU cap in session-cache.json
    fs.writeFileSync(modernCsPath, modernCsContent, "utf8");
    for (let idx = 0; idx < MAX_CACHE_ENTRIES + 15; idx++) {
      checkAndUpdateCache(path.join(tempDir, `lru-${idx}.ts`), "skeleton", `export const v${idx} = ${idx};`);
    }
    const lruStore = JSON.parse(fs.readFileSync(path.join(home12, "session-cache.json"), "utf8")) as Record<string, unknown>;
    assert.ok(
      Object.keys(lruStore).length <= MAX_CACHE_ENTRIES,
      `LRU cache must cap entries at <= ${MAX_CACHE_ENTRIES}, got ${Object.keys(lruStore).length}`
    );

    // 13. diet_batch_skeleton respecting max_tokens + updated agentRules template
    console.log("[13/13] Testing readBatchSkeletonsWithDiet (max_tokens budget) & agentRules...");
    const home13 = path.join(tempDir, ".home-batch");
    process.env.TOKEN_DIET_HOME = home13;

    const batchPaths = [modernCsPath, modernTsPath, goPath, pyPath];
    const batchRes1 = await readBatchSkeletonsWithDiet({
      paths: batchPaths,
      maxTokens: 420,
      enforceCwdOnRelative: false,
    });
    assert.equal(batchRes1.fileCount, 4);
    assert.ok(
      estimateTokens(batchRes1.output) <= 420,
      `Batch skeleton must respect max_tokens=420, got ${estimateTokens(batchRes1.output)}`
    );
    assert.ok(batchRes1.output.includes("CargoController.cs"), "Batch output must include CargoController.cs");
    assert.ok(batchRes1.output.includes("TelemetryService.ts"), "Batch output must include TelemetryService.ts");
    assert.ok(batchRes1.savedTokens > 0, "Batch skeleton must save tokens compared to raw multi-file read");

    const batchReport = getReport(tempDir);
    assert.ok(batchReport.global.byTool.diet_batch_skeleton, "Telemetry must record diet_batch_skeleton bucket");
    assert.equal(
      batchReport.global.byTool.diet_batch_skeleton.savedTokens,
      batchReport.global.byTool.diet_batch_skeleton.rawTokens - batchReport.global.byTool.diet_batch_skeleton.sentTokens
    );

    const batchRes2 = await readBatchSkeletonsWithDiet({
      paths: batchPaths,
      maxTokens: 420,
      enforceCwdOnRelative: false,
    });
    assert.equal(batchRes2.cacheHits, 4, "Second unchanged batch call must hit cache for all 4 files");
    assert.ok(batchRes2.output.includes("[CACHE HIT - UNCHANGED]"));

    for (const target of ["antigravity", "cursor", "claude"] as const) {
      const rules = generateAgentRules(target);
      assert.ok(rules.includes("diet_batch_skeleton"), `${target} rules must instruct using diet_batch_skeleton`);
      assert.ok(rules.includes("[UPDATED - SEMANTIC DIFF]"), `${target} rules must mention [UPDATED - SEMANTIC DIFF]`);
    }

    // 14. Test summary preservation + 4000 raw cap, symbol raw deduplication, and responsive stats table
    console.log("[14/14] Testing test-runner summaries, 4000-token smartExec cap, symbol raw dedup & responsive stats...");
    const home14 = path.join(tempDir, ".home-polish");
    process.env.TOKEN_DIET_HOME = home14;

    // 14a. Test summary preservation across dotnet test (PT-BR & EN), jest/vitest, pytest + 4000 cap
    const dotnetPtScript = path.join(tempDir, "dotnet-pt.mjs");
    fs.writeFileSync(
      dotnetPtScript,
      [
        "for (let i = 0; i < 400; i++) console.log('warning CS0168: unused var v_' + i + ' in Logistics/OrderService.cs');",
        "console.log('Resumo do teste:');",
        "console.log('Total: 24');",
        "console.log('Aprovado: 22');",
        "console.log('Com falha: 1');",
        "console.log('Ignorado: 1');",
        "console.log('Duração: 3,4s');",
        "console.error('  Failed CreateOrderAsync_ShouldRejectEmpty [12 ms]');",
        "console.error('  Error: Expected 400 but got 500');",
        "process.exit(1);",
      ].join("\n"),
      "utf8"
    );
    const dotnetPtRes = await smartExec(`node "${dotnetPtScript}"`, tempDir);
    assert.equal(dotnetPtRes.exitCode, 1);
    assert.equal(
      dotnetPtRes.rawTokens,
      MAX_SMART_EXEC_RAW_TOKENS,
      `Huge output (>25k chars) must cap rawTokens at ${MAX_SMART_EXEC_RAW_TOKENS}, got ${dotnetPtRes.rawTokens}`
    );
    for (const token of ["Aprovado: 22", "Com falha: 1", "Ignorado: 1", "Total: 24", "Duração: 3,4s"]) {
      assert.ok(dotnetPtRes.output.includes(token), `dotnet PT-BR summary must preserve '${token}'`);
    }
    assert.ok(!dotnetPtRes.output.includes("warning CS0168"), "Noisy compiler warnings must still be stripped");

    const dotnetEnOkCmd =
      "node -e \"for(let i=0;i<30;i++) console.log('Build step '+i); console.log('Passed! - Failed: 0, Passed: 18, Skipped: 0, Total: 18, Duration: 1.2s'); console.log('Total tests: 18'); console.log('Duration: 1.2s');\"";
    const dotnetEnOk = await smartExec(dotnetEnOkCmd, tempDir);
    assert.equal(dotnetEnOk.exitCode, 0);
    assert.ok(dotnetEnOk.output.includes("Passed!"), "Exit 0 dotnet test must keep Passed! summary");
    assert.ok(dotnetEnOk.output.includes("Total tests: 18"), "Exit 0 dotnet test must keep Total tests summary");

    const jestVitestPyCmd =
      "node -e \"console.log('Test Files  2 passed (2)'); console.log('Test Suites: 3 passed, 3 total'); console.log('Tests: 14 passed, 14 total'); console.log('=== 1 failed, 12 passed in 0.42s ==='); process.exit(1);\"";
    const multiRunnerFail = await smartExec(jestVitestPyCmd, tempDir);
    assert.ok(multiRunnerFail.output.includes("Test Files  2 passed (2)"), "Vitest summary must be preserved");
    assert.ok(multiRunnerFail.output.includes("Test Suites: 3 passed, 3 total"), "Jest summary must be preserved");
    assert.ok(multiRunnerFail.output.includes("Tests: 14 passed, 14 total"), "Jest/Vitest Tests summary must be preserved");
    assert.ok(multiRunnerFail.output.includes("=== 1 failed, 12 passed in 0.42s ==="), "Pytest summary must be preserved");

    // 14b. diet_read_symbol must NOT re-count full-file rawTokens across multiple symbols of same file
    fs.writeFileSync(orderPath, orderContent, "utf8");
    const sym1 = await readCodeWithDiet({
      toolName: "diet_read_symbol",
      filePath: orderPath,
      symbolOrMode: "CreateOrderAsync",
      extractor: (p) => extractSymbol(p, "CreateOrderAsync"),
      enforceCwdOnRelative: false,
    });
    const sym2 = await readCodeWithDiet({
      toolName: "diet_read_symbol",
      filePath: orderPath,
      symbolOrMode: "CancelOrderAsync",
      extractor: (p) => extractSymbol(p, "CancelOrderAsync"),
      enforceCwdOnRelative: false,
    });
    const sym3 = await readCodeWithDiet({
      toolName: "diet_read_symbol",
      filePath: orderPath,
      symbolOrMode: "GetOrderByIdAsync",
      extractor: (p) => extractSymbol(p, "GetOrderByIdAsync"),
      enforceCwdOnRelative: false,
    });
    assert.equal(sym1.rawTokens, orderRawTokens, "First symbol read records full file rawTokens");
    assert.equal(sym2.rawTokens, sym2.sentTokens, "Second symbol from same file hash must not re-count full file rawTokens");
    assert.equal(sym3.rawTokens, sym3.sentTokens, "Third symbol from same file hash must not re-count full file rawTokens");
    const symReport = getReport(tempDir);
    const symBucket = symReport.global.byTool.diet_read_symbol;
    assert.ok(symBucket, "Expected diet_read_symbol telemetry bucket");
    assert.ok(
      symBucket.rawTokens < orderRawTokens * 2,
      `Multi-symbol rawTokens (${symBucket.rawTokens}) must not multiply full file tokens (${orderRawTokens})`
    );

    // 14c. Responsive token-diet stats table at 80 columns
    const deepProj = path.join(tempDir, "very", "deeply", "nested", "workspace", "my-project-root");
    fs.mkdirSync(path.join(deepProj, ".git"), { recursive: true });
    recordMetric(deepProj, "diet_batch_skeleton", 3200, 420, false);
    const narrowStatsOut = fs.existsSync(distCliPath)
      ? execFileSync(process.execPath, [distCliPath, "stats"], {
          cwd: __dirname,
          encoding: "utf8",
          env: { ...process.env, TOKEN_DIET_HOME: home14, COLUMNS: "80" },
        })
      : execFileSync(process.execPath, [tsxCliPath, path.join(__dirname, "src", "cli.ts"), "stats"], {
          cwd: __dirname,
          encoding: "utf8",
          env: { ...process.env, TOKEN_DIET_HOME: home14, COLUMNS: "80" },
        });
    assert.ok(narrowStatsOut.includes("my-project-root"), "Narrow stats table must display root project folder name");
    for (const line of narrowStatsOut.split(/\r?\n/)) {
      assert.ok(
        line.length <= 80,
        `Responsive stats line exceeded 80 columns (${line.length}): ${line}`
      );
    }

    // 15. diet_workspace_map: noise/gitignore/secret filters, maxTokens, mtime cache & telemetry
    console.log("[15/21] Testing diet_workspace_map filters, maxTokens, mtime cache & telemetry...");
    const home15 = path.join(tempDir, ".home-wsmap");
    process.env.TOKEN_DIET_HOME = home15;

    const wsFixture = path.join(tempDir, "ws-fixture");
    fs.mkdirSync(path.join(wsFixture, ".git"), { recursive: true });
    fs.mkdirSync(path.join(wsFixture, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(wsFixture, "bin", "Debug"), { recursive: true });
    fs.mkdirSync(path.join(wsFixture, "obj"), { recursive: true });
    fs.mkdirSync(path.join(wsFixture, "generated"), { recursive: true });
    fs.mkdirSync(path.join(wsFixture, "src", "dense"), { recursive: true });

    fs.writeFileSync(path.join(wsFixture, ".gitignore"), "generated/\n*.log\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, ".env"), "SECRET_KEY=super_secret_123\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "debug.log"), "noisy log\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "bin", "Debug", "app.dll"), "bin\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "obj", "x.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "generated", "out.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "src", "app.ts"), "export const app = 1;\nexport const two = 2;\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "src", "util.ts"), "export const util = true;\n", "utf8");
    fs.writeFileSync(path.join(wsFixture, "src", "types.ts"), "export type Id = string;\n", "utf8");
    for (let i = 0; i < 200; i++) {
      fs.writeFileSync(path.join(wsFixture, "src", "dense", `item${i}.ts`), `export const v${i} = ${i};\n`, "utf8");
    }

    const mapRes1 = buildWorkspaceMap({
      rootPath: wsFixture,
      maxTokens: 400,
      enforceCwdOnRelative: false,
    });
    assert.equal(mapRes1.isCacheHit, false, "First workspace map scan must not be a cache hit");
    assert.ok(
      estimateTokens(mapRes1.output) <= 400,
      `Workspace map must respect maxTokens=400, got ${estimateTokens(mapRes1.output)}`
    );
    for (const forbidden of ["node_modules", "bin/", "obj/", "generated", "debug.log", ".env"]) {
      assert.ok(!mapRes1.output.includes(forbidden), `Workspace map must exclude '${forbidden}'`);
    }
    assert.ok(mapRes1.output.includes("src/"), "Workspace map must include src/");
    assert.ok(/\+\d+ files/.test(mapRes1.output), "Workspace map must summarize dense folders with +N files");

    const mapRes2 = buildWorkspaceMap({
      rootPath: wsFixture,
      maxTokens: 400,
      enforceCwdOnRelative: false,
    });
    assert.equal(mapRes2.isCacheHit, true, "Second unchanged workspace map call must hit mtime cache");
    assert.ok(mapRes2.output.includes("[WORKSPACE MAP - CACHE HIT]"), "Cache hit must include cache-hit header");

    // Invalidate by creating a new file and bumping directory mtime
    const srcDir = path.join(wsFixture, "src");
    fs.writeFileSync(path.join(srcDir, "newFile.ts"), "export const added = 1;\n", "utf8");
    const future = new Date(Date.now() + 2500);
    fs.utimesSync(srcDir, future, future);

    const mapRes3 = buildWorkspaceMap({
      rootPath: wsFixture,
      maxTokens: 400,
      enforceCwdOnRelative: false,
    });
    assert.equal(mapRes3.isCacheHit, false, "Directory mtime change must invalidate workspace map cache");

    const wsReport = getReport(wsFixture);
    assert.ok(wsReport.global.byTool.diet_workspace_map, "Telemetry must record diet_workspace_map bucket");
    assert.ok(
      wsReport.global.byTool.diet_workspace_map.rawTokens >
        wsReport.global.byTool.diet_workspace_map.sentTokens,
      "Workspace map telemetry must record positive token savings vs unfiltered listing"
    );

    const giMatcher = compileGitignore("dist/\n*.log\n/root-only.txt\n");
    assert.equal(giMatcher("dist", true), true);
    assert.equal(giMatcher("a/b.log", false), true);
    assert.equal(giMatcher("root-only.txt", false), true);
    assert.equal(giMatcher("nested/root-only.txt", false), false);
    assert.throws(
      () => buildWorkspaceMap({ rootPath: "../../.." }),
      /outside working directory|blocked/i,
      "Relative traversal outside working directory must be blocked"
    );

    // 16. diet_batch_exec: parallel execution, guardrail blocking & 4000 raw cap
    console.log("[16/21] Testing diet_batch_exec parallel runner, injection guardrails & cap...");
    const home16 = path.join(tempDir, ".home-batchexec");
    process.env.TOKEN_DIET_HOME = home16;

    const batchExecRes = await runBatchExec(
      [
        { id: "a", command: "node -e \"setTimeout(()=>console.log('done-a'), 1000)\"" },
        { id: "b", command: "node -e \"setTimeout(()=>console.log('done-b'), 1000)\"" },
        { id: "c", command: "node -e \"setTimeout(()=>console.log('done-c'), 1000)\"" },
        { id: "danger", command: "echo hi && del /q *" },
      ],
      {
        maxConcurrency: 4,
        defaultCwd: tempDir,
        enforceCwdOnRelative: false,
      }
    );
    assert.ok(
      batchExecRes.wallMs < 2500,
      `3x 1000ms commands in parallel must finish under 2500ms, took ${batchExecRes.wallMs}ms`
    );
    assert.equal(batchExecRes.items[0].exitCode, 0);
    assert.equal(batchExecRes.items[1].exitCode, 0);
    assert.equal(batchExecRes.items[2].exitCode, 0);
    assert.equal(batchExecRes.items[3].blocked, true, "Dangerous command inside batch must be blocked");
    assert.equal(batchExecRes.items[3].exitCode, 1);
    assert.ok(batchExecRes.output.includes("[BATCH] 4 commands"));
    assert.ok(batchExecRes.output.includes("[a] exit=0"));
    assert.ok(batchExecRes.output.includes("[danger] exit=1 | blocked"));

    const batchBigRes = await runBatchExec(
      [{ id: "pt", command: `node "${dotnetPtScript}"` }],
      { defaultCwd: tempDir, enforceCwdOnRelative: false }
    );
    assert.equal(batchBigRes.items[0].rawTokens, MAX_SMART_EXEC_RAW_TOKENS);
    assert.ok(batchBigRes.output.includes("Aprovado: 22"));

    const batchExecReport = getReport(tempDir);
    assert.ok(batchExecReport.global.byTool.diet_batch_exec, "Telemetry must record diet_batch_exec bucket");

    // 17. Anti-zombie cleanup (orphan child holding stdout) + timeout + updated agentRules
    console.log("[17/21] Testing smartExec anti-zombie process tree cleanup, timeout & agentRules...");
    const zombiePidFile = path.join(tempDir, "zombie.pid");
    const zombieParentScript = path.join(tempDir, "zombie-parent.mjs");
    fs.writeFileSync(
      zombieParentScript,
      [
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        "import os from 'node:os';",
        `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: os.tmpdir(), detached: true, stdio: ['ignore', 1, 2] });`,
        "child.unref();",
        `fs.writeFileSync(${JSON.stringify(zombiePidFile)}, String(child.pid), 'utf8');`,
        "console.log('parent exiting cleanly');",
        "process.exit(0);",
      ].join("\n"),
      "utf8"
    );

    const zombieT0 = Date.now();
    const zombieRes = await smartExec(`node "${zombieParentScript}"`, tempDir, {
      timeoutMs: 20_000,
    });
    const zombieElapsed = Date.now() - zombieT0;
    const orphanPid = Number(fs.readFileSync(zombiePidFile, "utf8").trim());
    try {
      assert.ok(
        zombieElapsed < 5000,
        `Anti-zombie smartExec must return well before 30s orphan sleep, took ${zombieElapsed}ms`
      );
      assert.equal(zombieRes.exitCode, 0);
      assert.equal(zombieRes.orphansKilled, true, "Must detect and handle orphan holding stdout");
      assert.ok(zombieRes.output.includes("[anti-zombie]"), "Output must note anti-zombie cleanup");

      if (process.platform !== "win32" && Number.isFinite(orphanPid) && orphanPid > 0) {
        await new Promise((r) => setTimeout(r, 300));
        assert.throws(
          () => process.kill(orphanPid, 0),
          "On POSIX, process group SIGKILL must terminate orphan child"
        );
      }
    } finally {
      if (Number.isFinite(orphanPid) && orphanPid > 0) {
        try {
          process.kill(orphanPid, "SIGKILL");
        } catch {
          // Already terminated
        }
      }
    }

    const timeoutRes = await smartExec('node -e "setTimeout(()=>{},60000)"', os.tmpdir(), {
      timeoutMs: 1500,
    });
    assert.ok(timeoutRes.durationMs < 6000, `Timeout test took too long: ${timeoutRes.durationMs}ms`);
    assert.equal(timeoutRes.exitCode, 124);
    assert.equal(timeoutRes.timedOut, true);
    assert.ok(timeoutRes.output.includes("TIMEOUT"));

    for (const target of ["antigravity", "cursor", "claude"] as const) {
      const rules = generateAgentRules(target);
      assert.ok(rules.includes("diet_workspace_map"), `${target} rules must mention diet_workspace_map`);
      assert.ok(rules.includes("diet_batch_exec"), `${target} rules must mention diet_batch_exec`);
      assert.ok(rules.includes("diet_web_fetch"), `${target} rules must mention diet_web_fetch`);
    }

    // 18. Local telemetry UI HTTP + SSE server endpoints, security & port fallback
    console.log("[18/21] Testing local UI server (/api/health, /api/stats, /api/stream, HTML & port fallback)...");
    const home18 = path.join(tempDir, ".home-ui-server");
    process.env.TOKEN_DIET_HOME = home18;
    const uiProjA = path.join(tempDir, "ui-project-alpha");
    const uiProjB = path.join(tempDir, "ui-project-beta");
    fs.mkdirSync(path.join(uiProjA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(uiProjB, ".git"), { recursive: true });
    recordMetric(uiProjA, "diet_read_skeleton", 2000, 300, false);
    recordMetric(uiProjA, "diet_read_symbol", 1000, 150, true);
    recordMetric(uiProjB, "diet_workspace_map", 4000, 400, false);

    const uiServer = await startUiServer({ port: 0 });
    try {
      assert.ok(uiServer.url.startsWith("http://127.0.0.1:"), `UI server must bind strictly to 127.0.0.1, got ${uiServer.url}`);

      const healthRes = await fetch(`${uiServer.url}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { status: string; version: string };
      assert.equal(healthBody.status, "ok");
      assert.ok(typeof healthBody.version === "string" && healthBody.version.length > 0);

      const htmlRes = await fetch(`${uiServer.url}/`);
      assert.equal(htmlRes.status, 200);
      assert.ok((htmlRes.headers.get("content-type") ?? "").includes("text/html"));
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes("Copy Markdown Report"), "Dashboard HTML must include Copy Markdown Report button");
      assert.ok(htmlText.includes("token·diet"), "Dashboard HTML must include wordmark");

      const globalStatsRes = await fetch(`${uiServer.url}/api/stats`);
      assert.equal(globalStatsRes.status, 200);
      const globalStats = (await globalStatsRes.json()) as {
        scope: { project: string | null; matched: boolean };
        totals: { calls: number; cacheHits: number; rawTokens: number; sentTokens: number; savedTokens: number };
        byTool: Array<{ name: string; savedTokens: number }>;
        byProject: Array<{ projectRoot: string; savedTokens: number }>;
        estimatedCostSavedUsd: number;
      };
      assert.equal(globalStats.scope.project, null);
      assert.equal(globalStats.totals.calls, 3);
      assert.equal(globalStats.totals.cacheHits, 1);
      assert.equal(globalStats.totals.rawTokens, 7000);
      assert.equal(globalStats.totals.sentTokens, 850);
      assert.equal(globalStats.totals.savedTokens, 6150);
      assert.equal(globalStats.byProject.length, 2);
      assert.equal(globalStats.byTool[0]?.name, "diet_workspace_map");
      assert.ok(globalStats.estimatedCostSavedUsd > 0);

      const projARes = await fetch(
        `${uiServer.url}/api/stats?project=${encodeURIComponent(normalizeProjectPath(uiProjA))}&model=claude-opus`,
      );
      assert.equal(projARes.status, 200);
      const projAStats = (await projARes.json()) as {
        scope: { project: string | null; matched: boolean };
        totals: { calls: number; savedTokens: number };
        pricing: { selected: { id: string } };
      };
      assert.equal(projAStats.scope.matched, true);
      assert.equal(projAStats.totals.calls, 2);
      assert.equal(projAStats.totals.savedTokens, 2550);
      assert.equal(projAStats.pricing.selected.id, "claude-opus");

      const unknownProjRes = await fetch(`${uiServer.url}/api/stats?project=/nonexistent/project`);
      assert.equal(unknownProjRes.status, 200);
      const unknownProjStats = (await unknownProjRes.json()) as {
        scope: { matched: boolean };
        totals: { calls: number };
        byTool: unknown[];
      };
      assert.equal(unknownProjStats.scope.matched, false);
      assert.equal(unknownProjStats.totals.calls, 0);
      assert.equal(unknownProjStats.byTool.length, 0);

      // SSE initial push
      const sseController = new AbortController();
      const sseRes = await fetch(`${uiServer.url}/api/stream`, { signal: sseController.signal });
      assert.equal(sseRes.status, 200);
      assert.ok((sseRes.headers.get("content-type") ?? "").includes("text/event-stream"));
      const sseReader = sseRes.body?.getReader();
      assert.ok(sseReader, "SSE response must provide readable body");
      const firstChunk = await sseReader.read();
      const sseText = new TextDecoder().decode(firstChunk.value);
      sseController.abort();
      assert.ok(sseText.includes("event: stats"), `Expected initial SSE stats event, got: ${sseText}`);

      // Reject non-GET and foreign Host header (DNS rebinding guard)
      const postRes = await fetch(`${uiServer.url}/api/stats`, { method: "POST" });
      assert.equal(postRes.status, 405);

      const hostRejectStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: uiServer.port,
            path: "/api/health",
            method: "GET",
            headers: { Host: `evil.example:${uiServer.port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(hostRejectStatus, 403);
    } finally {
      await uiServer.close();
    }

    // Port fallback when requested port is busy
    const blockerServer = http.createServer((_req, res) => res.end("busy"));
    const busyPort = await new Promise<number>((resolve, reject) => {
      blockerServer.once("error", reject);
      blockerServer.listen(0, "127.0.0.1", () => {
        const addr = blockerServer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Invalid blocker address"));
          return;
        }
        resolve(addr.port);
      });
    });
    const fallbackUi = await startUiServer({ port: busyPort });
    try {
      assert.ok(
        fallbackUi.port > busyPort,
        `Expected fallback port > ${busyPort}, got ${fallbackUi.port}`,
      );
    } finally {
      await fallbackUi.close();
      await new Promise<void>((resolve) => blockerServer.close(() => resolve()));
    }

    // 19. Multi-IDE setup & uninstall in isolated temp home (atomic backup, autoApprove policy, idempotency)
    console.log("[19/21] Testing multi-IDE setup/uninstall in isolated os.tmpdir() home...");
    const fakeHome = path.join(tempDir, "fake-ide-home");
    const fakeDistIndex = path.join(tempDir, "fake-dist", "index.js");

    // Seed Antigravity with existing sibling MCP, custom top-level key, and unsafe autoApprove to strip
    const agConfigPath = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(agConfigPath), { recursive: true });
    fs.writeFileSync(
      agConfigPath,
      JSON.stringify(
        {
          theme: "midnight",
          mcpServers: {
            "other-mcp": { command: "npx", args: ["-y", "other-mcp"] },
            [SERVER_NAME]: {
              command: "node",
              args: ["/old/path/index.js"],
              env: { CUSTOM_FLAG: "1" },
              autoApprove: ["diet_project_memory", "diet_smart_exec", "diet_batch_exec"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Seed Cursor as empty object and Codex with TOML config
    const cursorConfigPath = path.join(fakeHome, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorConfigPath), { recursive: true });
    fs.writeFileSync(cursorConfigPath, "{}\n", "utf8");

    const codexConfigPath = path.join(fakeHome, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
    fs.writeFileSync(
      codexConfigPath,
      'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "npx"\nargs = ["-y", "other-mcp"]\n',
      "utf8",
    );

    // Dry-run must make zero changes and create no .bak
    const agBeforeDry = fs.readFileSync(agConfigPath, "utf8");
    const dryResults = installMcp({ homeDir: fakeHome, dryRun: true, distIndexPath: fakeDistIndex });
    assert.equal(dryResults.find((r) => r.target === "antigravity")?.status, "would configure");
    assert.equal(dryResults.find((r) => r.target === "cursor")?.status, "would configure");
    assert.equal(dryResults.find((r) => r.target === "codex")?.status, "would configure");
    assert.equal(dryResults.find((r) => r.target === "claude")?.status, "not detected");
    assert.equal(dryResults.find((r) => r.target === "windsurf")?.status, "not detected");
    assert.equal(fs.readFileSync(agConfigPath, "utf8"), agBeforeDry);
    assert.equal(fs.existsSync(`${agConfigPath}.bak`), false);

    // CLI dry-run via --home
    const cliDryStdout = fs.existsSync(distCliPath)
      ? execFileSync(process.execPath, [distCliPath, "setup", "--dry-run", "--home", fakeHome], {
          cwd: __dirname,
          encoding: "utf8",
        })
      : execFileSync(
          process.execPath,
          [tsxCliPath, path.join(__dirname, "src", "cli.ts"), "setup", "--dry-run", "--home", fakeHome],
          { cwd: __dirname, encoding: "utf8" },
        );
    assert.ok(cliDryStdout.includes("would configure"), "CLI --dry-run must report would configure");

    // Actual install
    const installResults = installMcp({ homeDir: fakeHome, distIndexPath: fakeDistIndex });
    assert.equal(installResults.find((r) => r.target === "antigravity")?.status, "configured");
    assert.equal(installResults.find((r) => r.target === "cursor")?.status, "configured");
    assert.equal(installResults.find((r) => r.target === "codex")?.status, "configured");
    assert.equal(installResults.find((r) => r.target === "claude")?.status, "not detected");
    assert.equal(installResults.find((r) => r.target === "windsurf")?.status, "not detected");

    assert.ok(fs.existsSync(`${agConfigPath}.bak`), "Antigravity .bak must be created on first modify");
    assert.ok(fs.existsSync(`${cursorConfigPath}.bak`), "Cursor .bak must be created on first modify");
    assert.ok(fs.existsSync(`${codexConfigPath}.bak`), "Codex .bak must be created on first modify");
    assert.equal(fs.existsSync(path.join(fakeHome, ".claude.json")), false, "Undetected Claude must not be created");
    assert.equal(
      fs.existsSync(path.join(fakeHome, ".codeium", "windsurf", "mcp_config.json")),
      false,
      "Undetected Windsurf must not be created",
    );

    const agParsed = JSON.parse(fs.readFileSync(agConfigPath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string>; autoApprove?: string[] }>;
    };
    assert.equal(agParsed.theme, "midnight");
    assert.deepEqual(agParsed.mcpServers["other-mcp"], { command: "npx", args: ["-y", "other-mcp"] });
    const agEntry = agParsed.mcpServers[SERVER_NAME];
    assert.equal(agEntry.command, "node");
    assert.deepEqual(agEntry.args, [fakeDistIndex]);
    assert.deepEqual(agEntry.env, { CUSTOM_FLAG: "1" });
    for (const roTool of READ_ONLY_TOOLS) {
      assert.ok(agEntry.autoApprove?.includes(roTool), `autoApprove must include ${roTool}`);
    }
    for (const dangerous of NEVER_AUTO_APPROVE) {
      assert.equal(
        agEntry.autoApprove?.includes(dangerous),
        false,
        `autoApprove must NEVER include ${dangerous}`,
      );
    }

    const cursorParsed = JSON.parse(fs.readFileSync(cursorConfigPath, "utf8")) as {
      mcpServers: Record<string, { autoApprove?: string[] }>;
    };
    assert.deepEqual(cursorParsed.mcpServers[SERVER_NAME].autoApprove, [...READ_ONLY_TOOLS]);

    const codexText = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(codexText.includes('model = "gpt-5"'));
    assert.ok(codexText.includes("[mcp_servers.other]"));
    assert.ok(codexText.includes(`[mcp_servers.${SERVER_NAME}]`));

    // Second install must be completely idempotent
    const agAfterFirst = fs.readFileSync(agConfigPath, "utf8");
    const codexAfterFirst = fs.readFileSync(codexConfigPath, "utf8");
    const secondInstall = installMcp({ homeDir: fakeHome, distIndexPath: fakeDistIndex });
    assert.equal(secondInstall.find((r) => r.target === "antigravity")?.status, "already up-to-date");
    assert.equal(secondInstall.find((r) => r.target === "cursor")?.status, "already up-to-date");
    assert.equal(secondInstall.find((r) => r.target === "codex")?.status, "already up-to-date");
    assert.equal(fs.readFileSync(agConfigPath, "utf8"), agAfterFirst);
    assert.equal(fs.readFileSync(codexConfigPath, "utf8"), codexAfterFirst);

    // Uninstall removes only token-diet-mcp and preserves sibling servers/keys
    const uninstallResults = uninstallMcp({ homeDir: fakeHome });
    assert.equal(uninstallResults.find((r) => r.target === "antigravity")?.status, "removed");
    assert.equal(uninstallResults.find((r) => r.target === "cursor")?.status, "removed");
    assert.equal(uninstallResults.find((r) => r.target === "codex")?.status, "removed");

    const agAfterUninstall = JSON.parse(fs.readFileSync(agConfigPath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    assert.equal(agAfterUninstall.theme, "midnight");
    assert.ok(Object.hasOwn(agAfterUninstall.mcpServers, "other-mcp"));
    assert.equal(Object.hasOwn(agAfterUninstall.mcpServers, SERVER_NAME), false);

    const codexAfterUninstall = fs.readFileSync(codexConfigPath, "utf8");
    assert.ok(codexAfterUninstall.includes('model = "gpt-5"'));
    assert.ok(codexAfterUninstall.includes("[mcp_servers.other]"));
    assert.equal(codexAfterUninstall.includes(`[mcp_servers.${SERVER_NAME}]`), false);

    // Second uninstall is idempotent
    const secondUninstall = uninstallMcp({ homeDir: fakeHome });
    assert.equal(secondUninstall.find((r) => r.target === "antigravity")?.status, "not configured");
    assert.equal(secondUninstall.find((r) => r.target === "cursor")?.status, "not configured");
    assert.equal(secondUninstall.find((r) => r.target === "codex")?.status, "not configured");
    assert.ok(
      (NEVER_AUTO_APPROVE as readonly string[]).includes("diet_web_fetch"),
      "diet_web_fetch must stay in NEVER_AUTO_APPROVE",
    );

    // 20. diet_web_fetch SSRF protection (without test hook)
    console.log("[20/21] Testing diet_web_fetch SSRF guardrails (loopback, metadata, private IPs & file://)...");
    let ssrfHits = 0;
    const ssrfCanaryServer = http.createServer((_req, res) => {
      ssrfHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("SHOULD_NOT_REACH");
    });
    const ssrfPort = await new Promise<number>((resolve, reject) => {
      ssrfCanaryServer.once("error", reject);
      ssrfCanaryServer.listen(0, "127.0.0.1", () => {
        const addr = ssrfCanaryServer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Unexpected canary server address"));
          return;
        }
        resolve(addr.port);
      });
    });

    try {
      const blockedTargets = [
        `http://127.0.0.1:${ssrfPort}/secret`,
        `http://localhost:${ssrfPort}/secret`,
        `http://[::1]:${ssrfPort}/secret`,
        "http://169.254.169.254/latest/meta-data/",
        "file:///etc/passwd",
      ];
      for (const blockedUrl of blockedTargets) {
        await assert.rejects(
          () => dietWebFetch({ url: blockedUrl }),
          (err: unknown) => err instanceof SsrfBlockedError,
          `Expected SsrfBlockedError for ${blockedUrl}`,
        );
      }
      assert.equal(ssrfHits, 0, "SSRF canary server must receive 0 requests");

      assert.equal(isBlockedAddress("127.0.0.1"), true);
      assert.equal(isBlockedAddress("10.20.30.40"), true);
      assert.equal(isBlockedAddress("172.16.5.1"), true);
      assert.equal(isBlockedAddress("192.168.1.1"), true);
      assert.equal(isBlockedAddress("169.254.169.254"), true);
      assert.equal(isBlockedAddress("0.0.0.0"), true);
      assert.equal(isBlockedAddress("::1"), true);
      assert.equal(isBlockedAddress("fc00::1"), true);
      assert.equal(isBlockedAddress("fe80::1"), true);
      assert.equal(isBlockedAddress("::ffff:127.0.0.1"), true);
      assert.equal(isBlockedAddress("93.184.216.34"), false);
      assert.equal(isBlockedAddress("2606:2800:220:1:248:1893:25c8:1946"), false);
    } finally {
      await new Promise<void>((resolve) => ssrfCanaryServer.close(() => resolve()));
    }

    // 21. diet_web_fetch HTML extraction, focusQuery, maxTokens truncation, TTL cache & limits
    console.log("[21/21] Testing diet_web_fetch HTML cleaning, focusQuery, maxTokens, cache & size/MIME limits...");
    const home21 = path.join(tempDir, ".home-webfetch");
    process.env.TOKEN_DIET_HOME = home21;

    let webHits = 0;
    const pollutedHtml = `<!doctype html>
<html>
<head><title>Vector Search Guide</title><style>.x{color:red}</style></head>
<body>
  <header><nav><a href="/home">NAV_HOME_NOISE</a> <a href="/pricing">NAV_PRICING_NOISE</a></nav></header>
  <div class="cookie-banner">COOKIE_CONSENT_NOISE Accept all cookies</div>
  <aside class="sidebar">SIDEBAR_NOISE</aside>
  <script>window.__SECRET_NOISE = "SCRIPT_NOISE";</script>
  <article>
    <h1>Vector Search Guide</h1>
    <h2>Overview</h2>
    <p>Semantic vector retrieval powers fast similarity matching across millions of embeddings.</p>
    <h2>Indexing Configuration</h2>
    <p>Configure HNSW efConstruction and cosine distance metrics for optimal recall and latency.</p>
    <pre><code class="language-typescript">const index = createVectorIndex({
  dimensions: 1536,
  metric: "cosine",
});</code></pre>
    <h2>Billing Limits</h2>
    <p>Standard tier quotas reset every billing cycle on the first day of the month.</p>
    <h2>Deployment Checklist</h2>
    <p>Enable health probes, horizontal autoscaling, and warm standby replicas before production rollout. ${"Extra detailed paragraph content for token budget testing. ".repeat(35)}</p>
  </article>
  <footer>FOOTER_COPYRIGHT_NOISE</footer>
</body>
</html>`;

    const webTestServer = http.createServer((req, res) => {
      webHits += 1;
      const reqUrl = req.url ?? "/";
      if (reqUrl === "/guide") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(pollutedHtml);
        return;
      }
      if (reqUrl === "/redir") {
        res.writeHead(302, { Location: "/guide" });
        res.end();
        return;
      }
      if (reqUrl === "/huge") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("A".repeat(3 * 1024 * 1024));
        return;
      }
      if (reqUrl === "/image") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      if (reqUrl === "/slow") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("too late");
          }
        }, 1500);
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    const webPort = await new Promise<number>((resolve, reject) => {
      webTestServer.once("error", reject);
      webTestServer.listen(0, "127.0.0.1", () => {
        const addr = webTestServer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Unexpected web test server address"));
          return;
        }
        resolve(addr.port);
      });
    });

    try {
      const base = `http://127.0.0.1:${webPort}`;

      // 21a. Full clean extraction
      const fullRes = await dietWebFetch(
        { url: `${base}/guide` },
        { allowPrivateForTests: true },
      );
      assert.equal(fullRes.cached, false);
      assert.equal(webHits, 1);
      assert.ok(!fullRes.output.includes("NAV_HOME_NOISE"), "Must strip <nav>/<header>");
      assert.ok(!fullRes.output.includes("FOOTER_COPYRIGHT_NOISE"), "Must strip <footer>");
      assert.ok(!fullRes.output.includes("SCRIPT_NOISE"), "Must strip <script>");
      assert.ok(!fullRes.output.includes("COOKIE_CONSENT_NOISE"), "Must strip cookie banner");
      assert.ok(!fullRes.output.includes("SIDEBAR_NOISE"), "Must strip sidebar");
      assert.ok(fullRes.output.includes("```typescript"), "Must preserve fenced code language");
      assert.ok(fullRes.output.includes("createVectorIndex"), "Must preserve code block body");
      assert.ok(fullRes.rawTokens <= MAX_WEB_FETCH_RAW_TOKENS);

      // 21b. Second identical call hits TTL cache with zero HTTP requests
      const cachedRes = await dietWebFetch(
        { url: `${base}/guide` },
        { allowPrivateForTests: true },
      );
      assert.equal(cachedRes.cached, true);
      assert.equal(webHits, 1, "Cache hit must not hit origin server");
      assert.ok(cachedRes.output.includes("[CACHE HIT"), "Cached output must include cache hit banner");

      // 21c. focusQuery isolates relevant section (and misses cache key)
      const focusedRes = await dietWebFetch(
        { url: `${base}/guide`, focusQuery: "HNSW cosine" },
        { allowPrivateForTests: true },
      );
      assert.equal(focusedRes.cached, false);
      assert.equal(webHits, 2);
      assert.ok(focusedRes.output.includes("Indexing Configuration"));
      assert.ok(!focusedRes.output.includes("Standard tier quotas reset"), "Unrelated sections must be filtered out");

      // 21d. maxTokens truncation appends [Omitted sections: ...]
      const tightRes = await dietWebFetch(
        { url: `${base}/guide`, maxTokens: 200 },
        { allowPrivateForTests: true },
      );
      assert.equal(tightRes.truncated, true);
      assert.ok(tightRes.output.includes("[Omitted sections:"), "Truncated output must list omitted sections");
      assert.ok(tightRes.omittedSections.length > 0);

      // 21e. Redirect works
      const redirRes = await safeFetch(`${base}/redir`, { allowPrivateForTests: true });
      assert.equal(redirRes.redirects, 1);
      assert.equal(redirRes.finalUrl, `${base}/guide`);

      // 21f. Reject >2 MiB body, binary MIME, and timeout
      await assert.rejects(
        () => safeFetch(`${base}/huge`, { allowPrivateForTests: true }),
        /maximum allowed size/i,
      );
      await assert.rejects(
        () => safeFetch(`${base}/image`, { allowPrivateForTests: true }),
        /Unsupported binary or disallowed Content-Type/i,
      );
      await assert.rejects(
        () => safeFetch(`${base}/slow`, { allowPrivateForTests: true, timeoutMs: 250 }),
        /timed out/i,
      );

      // Telemetry bucket check
      const webReport = getReport();
      assert.ok(webReport.global.byTool.diet_web_fetch, "Telemetry must record diet_web_fetch");
      assert.ok(webReport.global.byTool.diet_web_fetch.cacheHits >= 1);
    } finally {
      await new Promise<void>((resolve) => webTestServer.close(() => resolve()));
    }

    console.log(`[PASS] All 21 end-to-end assertions passed! Combined savings: ${projectSavingsPct.toFixed(1)}%`);
  } finally {
    if (prevTokenDietHome === undefined) {
      delete process.env.TOKEN_DIET_HOME;
    } else {
      process.env.TOKEN_DIET_HOME = prevTokenDietHome;
    }
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    fs.rmSync(noGitTempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    console.log(`[test-runner] Cleaned up temp dir: ${tempDir}`);
  }
}

runTests().catch((error) => {
  console.error("[FAIL] test-runner.ts failed:", error);
  process.exit(1);
});
