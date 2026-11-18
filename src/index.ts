#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { extractSkeleton, extractSymbol } from "./core/astPruner.js";
import { readMemory, upsertMemory } from "./core/memoryManager.js";
import { validateShellCommand, validateTargetPath } from "./core/security.js";
import { compressFile } from "./core/semanticCompressor.js";
import { checkAndUpdateCache } from "./core/sessionCache.js";
import {
  estimateTokens,
  formatFooter,
  getReport,
  recordMetric,
  type MetricBucket,
} from "./core/telemetry.js";
import { smartExec } from "./core/terminalFilter.js";

const ROOT_MARKERS = [".agent-memory.json", ".git", "package.json"] as const;
const CONFIG_BASELINE_FILES = [
  "package.json",
  "tsconfig.json",
  "docker-compose.yml",
  "docker-compose.yaml",
  "pyproject.toml",
  "requirements.txt",
  "README.md",
] as const;

const nonEmptyString = (field: string) =>
  z.string().trim().min(1, `${field} is required`);

const ProjectMemoryArgsSchema = z
  .object({
    projectRoot: nonEmptyString("projectRoot"),
    action: z.enum(["read", "upsert"]),
    stack: z.string().optional(),
    keyFiles: z.record(z.string(), z.string()).optional(),
    decision: z.string().optional(),
  })
  .strict();

const ReadSkeletonArgsSchema = z
  .object({
    filePath: nonEmptyString("filePath"),
    forceRefresh: z.boolean().optional(),
  })
  .strict();

const ReadSymbolArgsSchema = z
  .object({
    filePath: nonEmptyString("filePath"),
    symbolName: nonEmptyString("symbolName"),
    forceRefresh: z.boolean().optional(),
  })
  .strict();

const SmartExecArgsSchema = z
  .object({
    command: nonEmptyString("command"),
    cwd: nonEmptyString("cwd"),
  })
  .strict();

const CompressFileArgsSchema = z
  .object({
    filePath: nonEmptyString("filePath"),
    queryFocus: z.string().optional(),
  })
  .strict();

const TokenReportArgsSchema = z
  .object({
    projectRoot: z.string().optional(),
  })
  .strict();

const TOOLS: Tool[] = [
  {
    name: "diet_project_memory",
    description:
      "Read or upsert compact persistent project memory (.agent-memory.json) with stack, key files, and architectural decisions (<150 tokens). Always call with action='read' at the start of a task.",
    inputSchema: {
      type: "object",
      properties: {
        projectRoot: {
          type: "string",
          description: "Absolute or relative path to the project root directory.",
        },
        action: {
          type: "string",
          enum: ["read", "upsert"],
          description: "Whether to read existing/auto-scanned memory or upsert new entries.",
        },
        stack: {
          type: "string",
          description: "Optional updated technology stack summary (for upsert).",
        },
        keyFiles: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional map of key file paths to short role descriptions (for upsert).",
        },
        decision: {
          type: "string",
          description: "Optional architectural decision to append (deduplicated, max 12 retained).",
        },
      },
      required: ["projectRoot", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_read_skeleton",
    description:
      "Extract a pruned structural AST/signature skeleton of a source file with [Lstart-Lend] ranges and hidden method bodies, cached via SHA-256 diffing.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the source code file to inspect.",
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass session cache hit/diff response and return full skeleton.",
        },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_read_symbol",
    description:
      "Extract only a specific function, method, class, interface, type, or component from a source file with 1-based line numbers and SHA-256 session caching.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the source code file.",
        },
        symbolName: {
          type: "string",
          description: "Name of the class, interface, function, method, or component to extract.",
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass session cache hit/diff response and return full symbol source.",
        },
      },
      required: ["filePath", "symbolName"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_smart_exec",
    description:
      "Execute a build, test, or linter command and filter verbose terminal output: suppresses noisy logs on exit 0 and keeps only real errors + up to 5 stack trace lines on failure.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute (e.g. 'npm run build', 'dotnet build', 'pytest').",
        },
        cwd: {
          type: "string",
          description: "Working directory where the command should run.",
        },
      },
      required: ["command", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_compress_file",
    description:
      "Semantically compress large JSON arrays, SQL dumps, or long documentation files, optionally focusing extraction on a specific queryFocus.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the JSON, SQL, Markdown, or text file to compress.",
        },
        queryFocus: {
          type: "string",
          description: "Optional topic, table name, or keywords to prioritize during compression.",
        },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_token_report",
    description:
      "Return Token Diet telemetry showing intercepted calls, cache hits, raw vs. sent tokens, and savings percentages globally and per project/tool.",
    inputSchema: {
      type: "object",
      properties: {
        projectRoot: {
          type: "string",
          description: "Optional project root path to include project-specific breakdown.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
];

function resolveProjectRoot(filePath: string): string {
  const resolved = path.resolve(filePath);
  const startDir = path.dirname(resolved);
  let current = startDir;

  while (true) {
    for (const marker of ROOT_MARKERS) {
      if (fs.existsSync(path.join(current, marker))) {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return startDir;
}

function estimateRootScanTokens(projectRoot: string): number {
  let totalTokens = 0;

  try {
    const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
    const listing = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n");
    totalTokens += estimateTokens(listing);

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const isBaseline =
        (CONFIG_BASELINE_FILES as readonly string[]).includes(entry.name) ||
        entry.name.endsWith(".csproj") ||
        entry.name.endsWith(".sln");
      if (!isBaseline) {
        continue;
      }
      try {
        const content = fs.readFileSync(path.join(projectRoot, entry.name), "utf8");
        totalTokens += estimateTokens(content.slice(0, 16384));
      } catch {
        // Ignore unreadable config file during baseline estimation
      }
    }
  } catch {
    return 0;
  }

  return totalTokens;
}

function textResult(text: string, isError = false): CallToolResult {
  if (isError) {
    return {
      content: [{ type: "text", text }],
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text }],
  };
}

function formatBucketLine(name: string, bucket: MetricBucket): string {
  const pct =
    bucket.rawTokens > 0
      ? Math.round((bucket.savedTokens / bucket.rawTokens) * 1000) / 10
      : 0;
  return `- ${name}: calls=${bucket.calls}, cacheHits=${bucket.cacheHits}, raw=${bucket.rawTokens}, sent=${bucket.sentTokens}, saved=${bucket.savedTokens} (${pct}%)`;
}

function formatReportText(projectRoot?: string): string {
  const report = getReport(projectRoot);
  const globalPct =
    report.global.rawTokens > 0
      ? Math.round((report.global.savedTokens / report.global.rawTokens) * 1000) / 10
      : 0;

  const lines: string[] = [
    "=== Token Diet Telemetry Report ===",
    `Updated: ${report.global.updatedAt}`,
    "",
    "[Global Summary]",
    `- Total Intercepted Calls: ${report.global.totalCalls}`,
    `- Cache Hits: ${report.global.cacheHits}`,
    `- Original Raw Tokens: ${report.global.rawTokens}`,
    `- Tokens Sent to Model: ${report.global.sentTokens}`,
    `- Total Saved Tokens: ${report.global.savedTokens}`,
    `- Overall Savings: ${globalPct}%`,
  ];

  if (projectRoot) {
    lines.push("");
    if (report.project) {
      lines.push(`[Project Scope: ${report.project.projectRoot}]`);
      lines.push(`- Calls: ${report.project.calls}`);
      lines.push(`- Cache Hits: ${report.project.cacheHits}`);
      lines.push(`- Raw Tokens: ${report.project.rawTokens}`);
      lines.push(`- Sent Tokens: ${report.project.sentTokens}`);
      lines.push(`- Saved Tokens: ${report.project.savedTokens} (${report.savedPercent}%)`);
      const projectTools = Object.entries(report.project.tools);
      if (projectTools.length > 0) {
        lines.push("- Project Tools:");
        for (const [toolName, bucket] of projectTools) {
          lines.push(`  ${formatBucketLine(toolName, bucket)}`);
        }
      }
    } else {
      lines.push(`[Project Scope: ${path.resolve(projectRoot)}]`);
      lines.push("- No metrics recorded for this project yet.");
    }
  }

  const globalTools = Object.entries(report.global.byTool);
  if (globalTools.length > 0) {
    lines.push("", "[Per-Tool Breakdown (Global)]");
    for (const [toolName, bucket] of globalTools) {
      lines.push(formatBucketLine(toolName, bucket));
    }
  }

  const projects = Object.entries(report.global.byProject);
  if (projects.length > 0) {
    lines.push("", "[Per-Project Breakdown]");
    for (const [projPath, bucket] of projects) {
      lines.push(formatBucketLine(projPath, bucket));
    }
  }

  return lines.join("\n");
}

function formatError(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`)
      .join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

function handleCachedCodeRead(
  toolName: "diet_read_skeleton" | "diet_read_symbol",
  filePath: string,
  symbolOrMode: string,
  forceRefresh: boolean,
  extractor: (resolvedPath: string) => string,
): CallToolResult {
  const resolvedPath = validateTargetPath(filePath, {
    kind: "file",
    enforceCwdOnRelative: true,
  });
  const rawContent = fs.readFileSync(resolvedPath, "utf8");
  const rawTokens = estimateTokens(rawContent);
  const extracted = extractor(resolvedPath);
  const cacheRes = checkAndUpdateCache(resolvedPath, symbolOrMode, extracted, forceRefresh);
  const sentTokens = estimateTokens(cacheRes.output);
  const projectRoot = resolveProjectRoot(resolvedPath);

  recordMetric(projectRoot, toolName, rawTokens, sentTokens, cacheRes.isCacheHit);
  return textResult(
    cacheRes.output + formatFooter(rawTokens, sentTokens, cacheRes.isCacheHit),
  );
}

const server = new Server(
  {
    name: "token-diet-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
  const { name, arguments: rawArgs } = request.params;
  const safeArgs = rawArgs ?? {};

  try {
    switch (name) {
      case "diet_project_memory": {
        const args = ProjectMemoryArgsSchema.parse(safeArgs);
        const resolvedRoot = validateTargetPath(args.projectRoot, {
          kind: "dir",
          allowMissingDir: true,
          enforceCwdOnRelative: true,
        });
        const baselineRaw = estimateRootScanTokens(resolvedRoot);

        if (args.action === "read") {
          const memory = readMemory(resolvedRoot);
          const output = JSON.stringify(memory, null, 2);
          const sentTokens = estimateTokens(output);
          const rawTokens = Math.max(sentTokens, baselineRaw);
          recordMetric(resolvedRoot, "diet_project_memory", rawTokens, sentTokens, false);
          return textResult(output + formatFooter(rawTokens, sentTokens, false));
        }

        const updated = upsertMemory(resolvedRoot, {
          stack: args.stack,
          keyFiles: args.keyFiles,
          decision: args.decision,
        });
        const output = JSON.stringify(updated, null, 2);
        const sentTokens = estimateTokens(output);
        const payloadTokens = estimateTokens(
          JSON.stringify({
            stack: args.stack,
            keyFiles: args.keyFiles,
            decision: args.decision,
          }),
        );
        const rawTokens = Math.max(sentTokens, baselineRaw, sentTokens + payloadTokens);
        recordMetric(resolvedRoot, "diet_project_memory", rawTokens, sentTokens, false);
        return textResult(output + formatFooter(rawTokens, sentTokens, false));
      }

      case "diet_read_skeleton": {
        const args = ReadSkeletonArgsSchema.parse(safeArgs);
        return handleCachedCodeRead(
          "diet_read_skeleton",
          args.filePath,
          "skeleton",
          args.forceRefresh ?? false,
          (resolvedPath) => extractSkeleton(resolvedPath),
        );
      }

      case "diet_read_symbol": {
        const args = ReadSymbolArgsSchema.parse(safeArgs);
        return handleCachedCodeRead(
          "diet_read_symbol",
          args.filePath,
          args.symbolName,
          args.forceRefresh ?? false,
          (resolvedPath) => extractSymbol(resolvedPath, args.symbolName),
        );
      }

      case "diet_smart_exec": {
        const args = SmartExecArgsSchema.parse(safeArgs);
        const resolvedCwd = validateTargetPath(args.cwd, {
          kind: "dir",
          enforceCwdOnRelative: true,
        });
        validateShellCommand(args.command);
        const res = await smartExec(args.command, resolvedCwd);
        recordMetric(resolvedCwd, "diet_smart_exec", res.rawTokens, res.sentTokens, false);
        return textResult(res.output + formatFooter(res.rawTokens, res.sentTokens, false));
      }

      case "diet_compress_file": {
        const args = CompressFileArgsSchema.parse(safeArgs);
        const resolvedPath = validateTargetPath(args.filePath, {
          kind: "file",
          enforceCwdOnRelative: true,
        });
        const rawContent = fs.readFileSync(resolvedPath, "utf8");
        const rawTokens = estimateTokens(rawContent);
        const compressed = await compressFile(resolvedPath, args.queryFocus);
        const sentTokens = estimateTokens(compressed);
        const projectRoot = resolveProjectRoot(resolvedPath);
        recordMetric(projectRoot, "diet_compress_file", rawTokens, sentTokens, false);
        return textResult(compressed + formatFooter(rawTokens, sentTokens, false));
      }

      case "diet_token_report": {
        const args = TokenReportArgsSchema.parse(safeArgs);
        const resolvedRoot = args.projectRoot?.trim()
          ? validateTargetPath(args.projectRoot, {
              kind: "dir",
              allowMissingDir: true,
              enforceCwdOnRelative: true,
            })
          : undefined;
        return textResult(formatReportText(resolvedRoot));
      }

      default:
        return textResult(`Error: Unknown tool '${name}'`, true);
    }
  } catch (err) {
    return textResult(`Error: ${formatError(err)}`, true);
  }
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err: unknown) => {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`Fatal error starting token-diet-mcp: ${detail}\n`);
  process.exit(1);
});
