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
import {
  DEFAULT_BATCH_CONCURRENCY,
  MAX_BATCH_COMMANDS,
  MAX_BATCH_CONCURRENCY,
  runBatchExec,
} from "./core/batchExec.js";
import { readMemory, upsertMemory } from "./core/memoryManager.js";
import { resolveProjectRoot } from "./core/projectRoot.js";
import {
  compressFileWithDiet,
  DEFAULT_BATCH_MAX_TOKENS,
  readBatchSkeletonsWithDiet,
  readCodeWithDiet,
} from "./core/readPipeline.js";
import { validateShellCommand, validateTargetPath } from "./core/security.js";
import {
  calculateSavingsPercent,
  estimateTokens,
  formatFooter,
  getReport,
  recordMetric,
  type MetricBucket,
} from "./core/telemetry.js";
import { smartExec } from "./core/terminalFilter.js";
import {
  buildWorkspaceMap,
  DEFAULT_MAP_MAX_DEPTH,
  DEFAULT_MAP_MAX_TOKENS,
  MAX_MAP_DEPTH,
  MAX_MAP_TOKENS,
  MIN_MAP_TOKENS,
} from "./core/workspaceMap.js";
import {
  DEFAULT_WEB_MAX_TOKENS,
  MAX_WEB_MAX_TOKENS,
  MIN_WEB_MAX_TOKENS,
} from "./web/htmlCleaner.js";
import { dietWebFetch } from "./web/webFetch.js";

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
    max_tokens: z.number().int().positive().max(100_000).optional(),
  })
  .strict();

const BatchSkeletonArgsSchema = z
  .object({
    paths: z
      .array(nonEmptyString("paths[]"))
      .min(1, "paths must contain at least 1 file")
      .max(50, "paths supports at most 50 files per batch"),
    max_tokens: z.number().int().positive().max(100_000).optional(),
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
    timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  })
  .strict();

const WorkspaceMapArgsSchema = z
  .object({
    rootPath: z.string().trim().min(1).optional(),
    maxDepth: z.number().int().min(1).max(MAX_MAP_DEPTH).optional(),
    maxTokens: z.number().int().min(MIN_MAP_TOKENS).max(MAX_MAP_TOKENS).optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict();

const BatchExecItemSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[\w.-]+$/, "id must contain only letters, digits, _, ., or -")
      .optional(),
    command: nonEmptyString("command"),
    cwd: z.string().trim().min(1).optional(),
    timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  })
  .strict();

const BatchExecArgsSchema = z
  .object({
    commands: z
      .array(BatchExecItemSchema)
      .min(1, "commands must contain at least 1 command")
      .max(MAX_BATCH_COMMANDS, `commands supports at most ${MAX_BATCH_COMMANDS} items per batch`),
    maxConcurrency: z.number().int().min(1).max(MAX_BATCH_CONCURRENCY).optional(),
    cwd: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine(
    (data) => {
      const seen = new Set<string>();
      for (const item of data.commands) {
        if (!item.id) {
          continue;
        }
        if (seen.has(item.id)) {
          return false;
        }
        seen.add(item.id);
      }
      return true;
    },
    { message: "commands[].id must be unique" },
  );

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

const WebFetchArgsSchema = z
  .object({
    url: nonEmptyString("url").max(2048, "url must be at most 2048 characters"),
    focusQuery: z
      .string()
      .trim()
      .max(300, "focusQuery must be at most 300 characters")
      .optional(),
    maxTokens: z
      .number()
      .int()
      .min(MIN_WEB_MAX_TOKENS)
      .max(MAX_WEB_MAX_TOKENS)
      .optional(),
    forceRefresh: z.boolean().optional(),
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
    name: "diet_workspace_map",
    description:
      `Generate a compact project directory tree (default maxDepth=${DEFAULT_MAP_MAX_DEPTH}, maxTokens=${DEFAULT_MAP_MAX_TOKENS}) filtering noise directories, .gitignore rules, and secret files, with line/size annotations and mtime caching.`,
    inputSchema: {
      type: "object",
      properties: {
        rootPath: {
          type: "string",
          description: "Optional project root directory path (defaults to current working directory).",
        },
        maxDepth: {
          type: "number",
          description: `Maximum directory depth to scan (1-${MAX_MAP_DEPTH}, default ${DEFAULT_MAP_MAX_DEPTH}).`,
        },
        maxTokens: {
          type: "number",
          description: `Token budget ceiling (${MIN_MAP_TOKENS}-${MAX_MAP_TOKENS}, default ${DEFAULT_MAP_MAX_TOKENS}).`,
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass mtime cache and force a fresh directory scan.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "diet_read_skeleton",
    description:
      "Extract a pruned structural AST/signature skeleton (web-tree-sitter WASM for C#, TS/TSX, JS, Go, Python; fallback for others) with [Lstart-Lend] ranges, hidden bodies, SHA-256 semantic diffing, and optional max_tokens progressive degradation.",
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
        max_tokens: {
          type: "number",
          description:
            "Optional token budget ceiling. Progressively degrades output (1: strip comments/XML docs, 2: hide private/internal members, 3: compact public signatures) to fit.",
        },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_batch_skeleton",
    description:
      `Extract structural AST skeletons for multiple source files in a single call within a shared max_tokens budget (default: ${DEFAULT_BATCH_MAX_TOKENS}), using session cache hits/semantic diffs and progressive degradation across files. Prefer this when exploring multiple layers of a feature.`,
    inputSchema: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 50,
          description: "List of source file paths to inspect in a single batch.",
        },
        max_tokens: {
          type: "number",
          description: `Optional total token budget ceiling across all returned skeletons (defaults to ${DEFAULT_BATCH_MAX_TOKENS}).`,
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass session cache hit/diff responses and recompute skeletons.",
        },
      },
      required: ["paths"],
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
        timeoutMs: {
          type: "number",
          description: "Optional execution timeout in milliseconds (1000-600000, default 120000).",
        },
      },
      required: ["command", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "diet_batch_exec",
    description:
      `Execute up to ${MAX_BATCH_COMMANDS} independent shell commands in parallel (default maxConcurrency=${DEFAULT_BATCH_CONCURRENCY}) with security guardrails, anti-zombie process cleanup, smart terminal filtering, and consolidated compact output.`,
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "array",
          minItems: 1,
          maxItems: MAX_BATCH_COMMANDS,
          description: "List of commands to execute in parallel.",
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                description: "Optional short identifier for the command result.",
              },
              command: {
                type: "string",
                description: "Shell command to execute.",
              },
              cwd: {
                type: "string",
                description: "Optional working directory override for this command.",
              },
              timeoutMs: {
                type: "number",
                description: "Optional timeout in milliseconds (1000-600000, default 120000).",
              },
            },
            required: ["command"],
            additionalProperties: false,
          },
        },
        maxConcurrency: {
          type: "number",
          description: `Maximum parallel workers (1-${MAX_BATCH_CONCURRENCY}, default ${DEFAULT_BATCH_CONCURRENCY}).`,
        },
        cwd: {
          type: "string",
          description: "Optional default working directory for commands without an explicit cwd.",
        },
      },
      required: ["commands"],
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
  {
    name: "diet_web_fetch",
    description:
      `Fetch a public HTTP/HTTPS page with SSRF guardrails, strip HTML boilerplate into compact Markdown, optionally filter by focusQuery, enforce maxTokens (default ${DEFAULT_WEB_MAX_TOKENS}), and cache for 30 minutes.`,
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public HTTP or HTTPS URL to fetch (max 2048 chars).",
        },
        focusQuery: {
          type: "string",
          description: "Optional keywords or topic to filter relevant sections before budgeting.",
        },
        maxTokens: {
          type: "number",
          description: `Output token budget (${MIN_WEB_MAX_TOKENS}-${MAX_WEB_MAX_TOKENS}, default ${DEFAULT_WEB_MAX_TOKENS}).`,
        },
        forceRefresh: {
          type: "boolean",
          description: "Bypass the 30-minute TTL cache and fetch fresh content.",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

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
  const saved = bucket.rawTokens - bucket.sentTokens;
  const pct = calculateSavingsPercent(bucket.rawTokens, bucket.sentTokens).toFixed(1);
  const diffSuffix =
    (bucket.semanticDiffs ?? 0) > 0 ? `, diffs=${bucket.semanticDiffs}` : "";
  return `- ${name}: calls=${bucket.calls}, cacheHits=${bucket.cacheHits}${diffSuffix}, raw=${bucket.rawTokens}, sent=${bucket.sentTokens}, saved=${saved} (${pct}%)`;
}

function formatReportText(projectRoot?: string): string {
  const report = getReport(projectRoot);
  const globalSaved = report.global.rawTokens - report.global.sentTokens;
  const globalPct = calculateSavingsPercent(
    report.global.rawTokens,
    report.global.sentTokens,
  ).toFixed(1);

  const lines: string[] = [
    "=== Token Diet Telemetry Report ===",
    `Updated: ${report.global.updatedAt}`,
    "",
    "[Global Summary]",
    `- Total Intercepted Calls: ${report.global.totalCalls}`,
    `- Cache Hits: ${report.global.cacheHits}`,
    `- Original Raw Tokens: ${report.global.rawTokens}`,
    `- Tokens Sent to Model: ${report.global.sentTokens}`,
    `- Total Saved Tokens: ${globalSaved}`,
    `- Overall Savings: ${globalPct}%`,
  ];

  if (projectRoot) {
    lines.push("");
    if (report.project) {
      const projectSaved = report.project.rawTokens - report.project.sentTokens;
      lines.push(`[Project Scope: ${report.project.projectRoot}]`);
      lines.push(`- Calls: ${report.project.calls}`);
      lines.push(`- Cache Hits: ${report.project.cacheHits}`);
      lines.push(`- Raw Tokens: ${report.project.rawTokens}`);
      lines.push(`- Sent Tokens: ${report.project.sentTokens}`);
      lines.push(`- Saved Tokens: ${projectSaved} (${report.savedPercent.toFixed(1)}%)`);
      const projectTools = Object.entries(report.project.tools);
      if (projectTools.length > 0) {
        lines.push("- Project Tools:");
        for (const [toolName, bucket] of projectTools) {
          lines.push(`  ${formatBucketLine(toolName, bucket)}`);
        }
      }
    } else {
      lines.push(`[Project Scope: ${resolveProjectRoot(projectRoot)}]`);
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

async function handleCachedCodeRead(
  toolName: "diet_read_skeleton" | "diet_read_symbol",
  filePath: string,
  symbolOrMode: string,
  forceRefresh: boolean,
  extractor: (resolvedPath: string) => Promise<string> | string,
  maxTokens?: number,
): Promise<CallToolResult> {
  const outcome = await readCodeWithDiet({
    toolName,
    filePath,
    symbolOrMode,
    forceRefresh,
    maxTokens,
    extractor,
  });
  return textResult(outcome.output);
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
        const projectRoot = resolveProjectRoot(resolvedRoot);

        if (args.action === "read") {
          const memory = readMemory(resolvedRoot);
          const output = JSON.stringify(memory, null, 2);
          const sentTokens = estimateTokens(output);
          const rawTokens = Math.max(sentTokens, baselineRaw);
          recordMetric(projectRoot, "diet_project_memory", rawTokens, sentTokens, false);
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
        recordMetric(projectRoot, "diet_project_memory", rawTokens, sentTokens, false);
        return textResult(output + formatFooter(rawTokens, sentTokens, false));
      }

      case "diet_read_skeleton": {
        const args = ReadSkeletonArgsSchema.parse(safeArgs);
        const bodyBudget =
          args.max_tokens !== undefined
            ? args.max_tokens > 32
              ? args.max_tokens - 26
              : args.max_tokens
            : undefined;
        return await handleCachedCodeRead(
          "diet_read_skeleton",
          args.filePath,
          "skeleton",
          args.forceRefresh ?? false,
          (resolvedPath) => extractSkeleton(resolvedPath, { maxTokens: bodyBudget }),
          args.max_tokens,
        );
      }

      case "diet_batch_skeleton": {
        const args = BatchSkeletonArgsSchema.parse(safeArgs);
        const outcome = await readBatchSkeletonsWithDiet({
          paths: args.paths,
          maxTokens: args.max_tokens,
          forceRefresh: args.forceRefresh ?? false,
        });
        return textResult(outcome.output);
      }

      case "diet_read_symbol": {
        const args = ReadSymbolArgsSchema.parse(safeArgs);
        return await handleCachedCodeRead(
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
        const res = await smartExec(args.command, resolvedCwd, {
          timeoutMs: args.timeoutMs,
        });
        const projectRoot = resolveProjectRoot(resolvedCwd);
        recordMetric(projectRoot, "diet_smart_exec", res.rawTokens, res.sentTokens, false);
        return textResult(res.output + formatFooter(res.rawTokens, res.sentTokens, false));
      }

      case "diet_batch_exec": {
        const args = BatchExecArgsSchema.parse(safeArgs);
        const res = await runBatchExec(args.commands, {
          maxConcurrency: args.maxConcurrency,
          defaultCwd: args.cwd,
        });
        return textResult(res.output);
      }

      case "diet_workspace_map": {
        const args = WorkspaceMapArgsSchema.parse(safeArgs);
        const res = buildWorkspaceMap({
          rootPath: args.rootPath,
          maxDepth: args.maxDepth,
          maxTokens: args.maxTokens,
          forceRefresh: args.forceRefresh ?? false,
        });
        return textResult(res.output);
      }

      case "diet_compress_file": {
        const args = CompressFileArgsSchema.parse(safeArgs);
        const outcome = await compressFileWithDiet({
          filePath: args.filePath,
          queryFocus: args.queryFocus,
        });
        return textResult(outcome.output);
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

      case "diet_web_fetch": {
        const args = WebFetchArgsSchema.parse(safeArgs);
        const outcome = await dietWebFetch({
          url: args.url,
          focusQuery: args.focusQuery,
          maxTokens: args.maxTokens,
          forceRefresh: args.forceRefresh,
        });
        return textResult(outcome.output);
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
