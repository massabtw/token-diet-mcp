#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import { Command, Option } from "commander";
import { readMemory } from "./core/memoryManager.js";
import { resolveProjectRoot } from "./core/projectRoot.js";
import { validateTargetPath } from "./core/security.js";
import { clearCache } from "./core/sessionCache.js";
import {
  calculateSavingsPercent,
  getReport,
  type MetricBucket,
} from "./core/telemetry.js";
import { ALL_IDE_TARGETS, type IdeTarget } from "./setup/ideConfigs.js";
import {
  installMcp,
  resolveDistIndexPath,
  uninstallMcp,
  type SetupResult,
} from "./setup/installer.js";
import { generateAgentRules } from "./templates/agentRules.js";
import { openBrowser } from "./ui/openBrowser.js";
import { startUiServer } from "./ui/server.js";

interface McpServerEntry {
  command: string;
  args: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function getTerminalColumns(): number {
  const envCols = Number.parseInt(process.env.COLUMNS ?? "", 10);
  const cols =
    process.stdout.columns ||
    (Number.isFinite(envCols) && envCols > 0 ? envCols : 80);
  return Math.max(56, cols);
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

function truncateRight(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  if (maxLen <= 3) {
    return text.slice(0, maxLen);
  }
  return `${text.slice(0, maxLen - 3)}...`;
}

function formatResponsiveProjectLabel(
  projRoot: string,
  maxWidth: number,
  termWidth: number,
): string {
  if (projRoot.length <= maxWidth) {
    return projRoot;
  }
  if (termWidth < 110) {
    const cleaned = projRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    const folderName = path.posix.basename(cleaned) || projRoot;
    return folderName.length <= maxWidth
      ? folderName
      : truncateRight(folderName, maxWidth);
  }
  return truncateLeft(projRoot, maxWidth);
}

function renderTable(
  headers: string[],
  rows: string[][],
  rightAlignCols: Set<number>,
  termWidth: number,
  isProjectTable = false,
): string {
  const numericWidths = headers.map((h, i) =>
    i === 0 ? 0 : Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const borderOverhead = headers.length * 3 + 1;
  const fixedColsWidth = numericWidths.reduce((sum, w) => sum + w, 0);
  const maxCol0Budget = Math.max(8, termWidth - borderOverhead - fixedColsWidth);

  const formattedRows = rows.map((row) => {
    const rawCol0 = row[0] ?? "";
    const col0 = isProjectTable
      ? formatResponsiveProjectLabel(rawCol0, maxCol0Budget, termWidth)
      : truncateRight(rawCol0, maxCol0Budget);
    return [col0, ...row.slice(1)];
  });

  const widths = headers.map((h, i) =>
    Math.min(
      i === 0 ? maxCol0Budget : Number.MAX_SAFE_INTEGER,
      Math.max(h.length, ...formattedRows.map((r) => (r[i] ?? "").length)),
    ),
  );

  const separator = `+${widths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const formatRow = (cells: string[]): string =>
    `|${cells
      .map((cell, idx) => {
        const w = widths[idx];
        const safeCell = cell.length > w ? truncateRight(cell, w) : cell;
        const padded = rightAlignCols.has(idx)
          ? safeCell.padStart(w, " ")
          : safeCell.padEnd(w, " ");
        return ` ${padded} `;
      })
      .join("|")}|`;

  const lines: string[] = [separator, formatRow(headers), separator];
  for (const row of formattedRows) {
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
  const termWidth = getTerminalColumns();
  const bannerWidth = Math.min(60, termWidth);
  const resolvedTarget = targetDirArg ? resolveProjectRoot(targetDirArg) : undefined;
  const report = getReport(resolvedTarget);

  const rawScopeLabel = resolvedTarget
    ? report.project
      ? `Project (${report.project.projectRoot})`
      : `Project (${resolvedTarget} - no project calls recorded yet)`
    : "Global (All Projects)";
  const maxScopeLen = Math.max(20, termWidth - 26);
  const scopeLabel =
    rawScopeLabel.length > maxScopeLen
      ? truncateLeft(rawScopeLabel, maxScopeLen)
      : rawScopeLabel;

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

  const title = "TOKEN DIET MCP - SAVINGS DASHBOARD";
  const padLeft = Math.max(0, Math.floor((bannerWidth - title.length) / 2));
  console.log("=".repeat(bannerWidth));
  console.log(`${" ".repeat(padLeft)}${title}`);
  console.log("=".repeat(bannerWidth));
  console.log(`Scope                   : ${scopeLabel}`);
  console.log(`Last Updated            : ${report.global.updatedAt}`);
  console.log("-".repeat(bannerWidth));
  console.log(`Total Intercepted Calls : ${formatNum(summarySource.calls)}`);
  console.log(`Cache Hits              : ${formatNum(summarySource.cacheHits)}`);
  console.log(`Original Raw Tokens     : ${formatNum(summarySource.rawTokens)}`);
  console.log(`Tokens Sent to Model    : ${formatNum(summarySource.sentTokens)}`);
  console.log(`Total Saved Tokens      : ${formatNum(summarySource.savedTokens)}`);
  console.log(`Overall Savings %       : ${summarySource.savedPct}`);
  console.log("=".repeat(bannerWidth));

  if (resolvedTarget) {
    const globalSaved = report.global.rawTokens - report.global.sentTokens;
    console.log(
      `Global Totals           : calls=${formatNum(report.global.totalCalls)} | saved=${formatNum(globalSaved)} (${formatPct(report.global.rawTokens, report.global.sentTokens)})`,
    );
  }

  const useCompactHeaders = termWidth < 110;
  const toolHeaders = useCompactHeaders
    ? ["Tool", "Calls", "Hits", "Raw", "Sent", "Saved", "Save%"]
    : ["Tool", "Calls", "Hits", "Raw Tokens", "Sent Tokens", "Saved Tokens", "Savings %"];
  const projectHeaders = useCompactHeaders
    ? ["Project", "Calls", "Hits", "Raw", "Sent", "Saved", "Save%"]
    : ["Project", "Calls", "Hits", "Raw Tokens", "Sent Tokens", "Saved Tokens", "Savings %"];

  const toolsMap = report.project ? report.project.tools : report.global.byTool;
  const toolEntries = Object.entries(toolsMap).sort(
    (a, b) => b[1].savedTokens - a[1].savedTokens,
  );

  if (toolEntries.length > 0) {
    console.log("");
    console.log("Breakdown by Tool:");
    console.log(
      renderTable(
        toolHeaders,
        toolEntries.map(([name, bucket]) => bucketToRow(name, bucket)),
        new Set([1, 2, 3, 4, 5, 6]),
        termWidth,
        false,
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
        projectHeaders,
        projectEntries.map(([projRoot, bucket]) => bucketToRow(projRoot, bucket)),
        new Set([1, 2, 3, 4, 5, 6]),
        termWidth,
        true,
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

async function handleUi(options: { port?: string; open?: boolean }): Promise<void> {
  const rawPort = (options.port ?? "4747").trim();
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid --port value "${rawPort}". Expected an integer between 0 and 65535.`);
  }
  const requestedPort = Number.parseInt(rawPort, 10);
  if (requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Port ${requestedPort} out of range (0-65535).`);
  }

  const handle = await startUiServer({ port: requestedPort });
  console.log(`Token Diet UI running at ${handle.url}`);
  if (requestedPort !== 0 && handle.port !== requestedPort) {
    console.log(`Note: Port ${requestedPort} was busy; using ${handle.port} instead.`);
  }
  console.log("Press Ctrl+C to stop.");

  if (options.open !== false) {
    openBrowser(handle.url);
  }

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
      void handle.close().finally(() => {
        resolve();
      });
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

function parseSetupTargets(rawTarget?: string): IdeTarget[] | "all" {
  const value = (rawTarget ?? "all").trim().toLowerCase();
  if (!value || value === "all") {
    return "all";
  }

  const parts = value
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return "all";
  }
  if (parts.includes("all")) {
    return "all";
  }

  const validSet = new Set<string>(ALL_IDE_TARGETS);
  const parsed: IdeTarget[] = [];
  for (const part of parts) {
    if (!validSet.has(part)) {
      throw new Error(
        `Invalid --target "${part}". Valid targets: ${ALL_IDE_TARGETS.join(", ")}, all.`,
      );
    }
    if (!parsed.includes(part as IdeTarget)) {
      parsed.push(part as IdeTarget);
    }
  }
  return parsed;
}

function printSetupResults(
  mode: "setup" | "uninstall",
  results: SetupResult[],
  dryRun: boolean,
): void {
  const termWidth = getTerminalColumns();
  const title =
    mode === "setup"
      ? dryRun
        ? "Token Diet Multi-IDE Setup (Dry Run)"
        : "Token Diet Multi-IDE Setup"
      : dryRun
        ? "Token Diet Multi-IDE Uninstall (Dry Run)"
        : "Token Diet Multi-IDE Uninstall";

  console.log(title);
  console.log(
    renderTable(
      ["IDE", "Status", "Config"],
      results.map((r) => [r.label, r.status, r.configPath]),
      new Set(),
      termWidth,
      true,
    ),
  );

  const backups = results.filter((r) => r.backupPath);
  if (backups.length > 0) {
    console.log("");
    console.log("Backups created:");
    for (const item of backups) {
      console.log(`  - ${item.backupPath}`);
    }
  }

  if (dryRun) {
    const diffs = results.filter((r) => r.diff);
    if (diffs.length > 0) {
      console.log("");
      console.log("Planned changes:");
      for (const item of diffs) {
        console.log(`\n[${item.label}]`);
        console.log(item.diff);
      }
    }
  }

  const errors = results.filter((r) => r.status === "error");
  if (errors.length > 0) {
    console.error("");
    for (const errItem of errors) {
      console.error(`Error (${errItem.label}): ${errItem.error ?? "Unknown error"}`);
    }
    process.exitCode = 1;
  }
}

function handleSetup(
  mode: "setup" | "uninstall",
  opts: { dryRun?: boolean; target?: string; home?: string },
): void {
  const targets = parseSetupTargets(opts.target);
  const dryRun = Boolean(opts.dryRun);
  const homeDir = opts.home ? path.resolve(opts.home) : undefined;

  const results =
    mode === "setup"
      ? installMcp({ targets, dryRun, homeDir })
      : uninstallMcp({ targets, dryRun, homeDir });

  printSetupResults(mode, results, dryRun);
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

program
  .command("ui")
  .description("Start the local telemetry web dashboard (bound strictly to 127.0.0.1)")
  .option("--port <number>", "Preferred port (falls back to next free port if busy)", "4747")
  .option("--no-open", "Do not open the browser automatically")
  .action(async (opts: { port?: string; open?: boolean }) => {
    await handleUi(opts);
  });

program
  .command("setup")
  .description("Register token-diet-mcp across detected IDEs and CLIs")
  .option("--dry-run", "Show detected IDEs and planned changes without modifying files")
  .option(
    "--target <targets>",
    "Target IDE(s): antigravity,claude,cursor,windsurf,codex,all",
    "all",
  )
  .addOption(new Option("--home <dir>", "Override home directory").hideHelp())
  .action((opts: { dryRun?: boolean; target?: string; home?: string }) => {
    handleSetup("setup", opts);
  });

program
  .command("uninstall")
  .description("Remove token-diet-mcp from detected IDE and CLI configurations")
  .option("--dry-run", "Show planned removals without modifying files")
  .option(
    "--target <targets>",
    "Target IDE(s): antigravity,claude,cursor,windsurf,codex,all",
    "all",
  )
  .addOption(new Option("--home <dir>", "Override home directory").hideHelp())
  .action((opts: { dryRun?: boolean; target?: string; home?: string }) => {
    handleSetup("uninstall", opts);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${message}`);
  process.exit(1);
});
