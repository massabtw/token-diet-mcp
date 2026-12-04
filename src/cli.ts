#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { readMemory } from "./core/memoryManager.js";
import { resolveProjectRoot } from "./core/projectRoot.js";
import { validateTargetPath } from "./core/security.js";
import { clearCache } from "./core/sessionCache.js";
import {
  calculateSavingsPercent,
  getReport,
  type MetricBucket,
} from "./core/telemetry.js";
import { generateAgentRules } from "./templates/agentRules.js";

interface McpServerEntry {
  command: string;
  args: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveDistIndexPath(): string {
  const selfPath = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(selfPath);
  if (selfPath.endsWith(".ts")) {
    return path.resolve(selfDir, "..", "dist", "index.js");
  }
  return path.resolve(selfDir, "index.js");
}

function upsertMcpJson(targetDir: string, distIndexPath: string): string {
  const vscodeDir = path.join(targetDir, ".vscode");
  fs.mkdirSync(vscodeDir, { recursive: true });

  const mcpJsonPath = path.join(vscodeDir, "mcp.json");
  const serverEntry: McpServerEntry = {
    command: "node",
    args: [distIndexPath],
  };

  let config: Record<string, unknown> = {};

  if (fs.existsSync(mcpJsonPath)) {
    const raw = fs.readFileSync(mcpJsonPath, "utf8").trim();
    if (raw.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid JSON in existing ${mcpJsonPath}: ${msg}`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Expected JSON object in ${mcpJsonPath}`);
      }
      config = { ...parsed };
    }
  }

  const hasServers = isPlainObject(config.servers);
  const hasMcpServers = isPlainObject(config.mcpServers);

  if (hasServers) {
    config.servers = {
      ...(config.servers as Record<string, unknown>),
      "token-diet": serverEntry,
    };
  }

  if (hasMcpServers) {
    config.mcpServers = {
      ...(config.mcpServers as Record<string, unknown>),
      "token-diet": serverEntry,
    };
  }

  if (!hasServers && !hasMcpServers) {
    config.servers = {
      "token-diet": serverEntry,
    };
  }

  fs.writeFileSync(mcpJsonPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return mcpJsonPath;
}

function formatNum(value: number): string {
  return value.toLocaleString("en-US");
}

function formatPct(raw: number, sent: number): string {
  return `${calculateSavingsPercent(raw, sent).toFixed(1)}%`;
}

function truncateLeft(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  if (maxLen <= 3) {
    return text.slice(-maxLen);
  }
  return `...${text.slice(-(maxLen - 3))}`;
}

function renderTable(headers: string[], rows: string[][], rightAlignCols: Set<number>): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );

  const separator = `+${widths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const formatRow = (cells: string[]): string =>
    `|${cells
      .map((cell, idx) => {
        const w = widths[idx];
        const padded = rightAlignCols.has(idx) ? cell.padStart(w, " ") : cell.padEnd(w, " ");
        return ` ${padded} `;
      })
      .join("|")}|`;

  const lines: string[] = [separator, formatRow(headers), separator];
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  lines.push(separator);
  return lines.join("\n");
}

function bucketToRow(name: string, bucket: MetricBucket): string[] {
  const saved = bucket.rawTokens - bucket.sentTokens;
  return [
    name,
    formatNum(bucket.calls),
    formatNum(bucket.cacheHits),
    formatNum(bucket.rawTokens),
    formatNum(bucket.sentTokens),
    formatNum(saved),
    formatPct(bucket.rawTokens, bucket.sentTokens),
  ];
}

function handleInit(targetDirArg?: string): void {
  const targetDir = validateTargetPath(targetDirArg ?? process.cwd(), {
    kind: "dir",
    allowMissingDir: true,
    enforceCwdOnRelative: false,
  });
  fs.mkdirSync(targetDir, { recursive: true });

  const ruleTargets: Array<{ filename: string; target: "antigravity" | "cursor" | "claude" }> = [
    { filename: ".antigravityrules", target: "antigravity" },
    { filename: ".cursorrules", target: "cursor" },
    { filename: "CLAUDE.md", target: "claude" },
  ];

  for (const entry of ruleTargets) {
    const dest = path.join(targetDir, entry.filename);
    fs.writeFileSync(dest, generateAgentRules(entry.target), "utf8");
  }

  const distIndexPath = resolveDistIndexPath();
  const mcpJsonPath = upsertMcpJson(targetDir, distIndexPath);
  const memory = readMemory(targetDir);

  console.log("=== Token Diet MCP Initialized ===");
  console.log(`Target Project   : ${targetDir}`);
  console.log(`MCP Server Entry : ${distIndexPath}`);
  console.log(`Detected Stack   : ${memory.stack}`);
  console.log("Files Configured :");
  console.log("  - .antigravityrules");
  console.log("  - .cursorrules");
  console.log("  - CLAUDE.md");
  console.log(`  - ${path.relative(targetDir, mcpJsonPath)}`);
  console.log("  - .agent-memory.json");
}

function handleStats(targetDirArg?: string): void {
  const resolvedTarget = targetDirArg ? resolveProjectRoot(targetDirArg) : undefined;
  const report = getReport(resolvedTarget);

  const scopeLabel = resolvedTarget
    ? report.project
      ? `Project (${report.project.projectRoot})`
      : `Project (${resolvedTarget} - no project calls recorded yet)`
    : "Global (All Projects)";

  const summarySource = report.project
    ? {
        calls: report.project.calls,
        cacheHits: report.project.cacheHits,
        rawTokens: report.project.rawTokens,
        sentTokens: report.project.sentTokens,
        savedTokens: report.project.rawTokens - report.project.sentTokens,
        savedPct: `${report.savedPercent.toFixed(1)}%`,
      }
    : resolvedTarget
      ? {
          calls: 0,
          cacheHits: 0,
          rawTokens: 0,
          sentTokens: 0,
          savedTokens: 0,
          savedPct: "0.0%",
        }
      : {
          calls: report.global.totalCalls,
          cacheHits: report.global.cacheHits,
          rawTokens: report.global.rawTokens,
          sentTokens: report.global.sentTokens,
          savedTokens: report.global.rawTokens - report.global.sentTokens,
          savedPct: `${report.savedPercent.toFixed(1)}%`,
        };

  console.log("============================================================");
  console.log("                TOKEN DIET MCP - SAVINGS DASHBOARD          ");
  console.log("============================================================");
  console.log(`Scope                   : ${scopeLabel}`);
  console.log(`Last Updated            : ${report.global.updatedAt}`);
  console.log("------------------------------------------------------------");
  console.log(`Total Intercepted Calls : ${formatNum(summarySource.calls)}`);
  console.log(`Cache Hits              : ${formatNum(summarySource.cacheHits)}`);
  console.log(`Original Raw Tokens     : ${formatNum(summarySource.rawTokens)}`);
  console.log(`Tokens Sent to Model    : ${formatNum(summarySource.sentTokens)}`);
  console.log(`Total Saved Tokens      : ${formatNum(summarySource.savedTokens)}`);
  console.log(`Overall Savings %       : ${summarySource.savedPct}`);
  console.log("============================================================");

  if (resolvedTarget) {
    const globalSaved = report.global.rawTokens - report.global.sentTokens;
    console.log(
      `Global Totals           : calls=${formatNum(report.global.totalCalls)} | saved=${formatNum(globalSaved)} (${formatPct(report.global.rawTokens, report.global.sentTokens)})`,
    );
  }

  const toolsMap = report.project ? report.project.tools : report.global.byTool;
  const toolEntries = Object.entries(toolsMap).sort(
    (a, b) => b[1].savedTokens - a[1].savedTokens,
  );

  if (toolEntries.length > 0) {
    console.log("");
    console.log("Breakdown by Tool:");
    console.log(
      renderTable(
        ["Tool", "Calls", "Hits", "Raw Tokens", "Sent Tokens", "Saved Tokens", "Savings %"],
        toolEntries.map(([name, bucket]) => bucketToRow(name, bucket)),
        new Set([1, 2, 3, 4, 5, 6]),
      ),
    );
  }

  const projectEntries = Object.entries(report.global.byProject).sort(
    (a, b) => b[1].savedTokens - a[1].savedTokens,
  );

  if (projectEntries.length > 0) {
    console.log("");
    console.log("Breakdown by Project:");
    console.log(
      renderTable(
        ["Project", "Calls", "Hits", "Raw Tokens", "Sent Tokens", "Saved Tokens", "Savings %"],
        projectEntries.map(([projRoot, bucket]) =>
          bucketToRow(truncateLeft(projRoot, 44), bucket),
        ),
        new Set([1, 2, 3, 4, 5, 6]),
      ),
    );
  } else {
    console.log("");
    console.log("No project telemetry recorded yet.");
  }
}

function handleClearCache(): void {
  clearCache();
  console.log("Token Diet session cache cleared (~/.token-diet/session-cache.json).");
}

const program = new Command();

program
  .name("token-diet")
  .description("Universal MCP Server & CLI for AI Agent Token Optimization")
  .version("1.0.0");

program
  .command("init")
  .description("Configure Token Diet rules, .vscode/mcp.json, and .agent-memory.json in a project")
  .argument("[targetDir]", "Target project directory (defaults to current working directory)")
  .action((targetDir?: string) => {
    handleInit(targetDir);
  });

program
  .command("stats")
  .description("Display Token Diet savings dashboard globally or for a specific project")
  .argument("[targetDir]", "Optional project directory to scope primary summary")
  .action((targetDir?: string) => {
    handleStats(targetDir);
  });

program
  .command("clear-cache")
  .description("Clear the persisted SHA-256 session cache (~/.token-diet/session-cache.json)")
  .action(() => {
    handleClearCache();
  });

try {
  program.parse(process.argv);
} catch (err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${message}`);
  process.exit(1);
}
