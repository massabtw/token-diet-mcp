import { resolveProjectRoot } from "./projectRoot.js";
import { validateShellCommand, validateTargetPath } from "./security.js";
import { estimateTokens, formatFooter, recordMetric } from "./telemetry.js";
import { smartExec } from "./terminalFilter.js";

export const DEFAULT_BATCH_CONCURRENCY = 4;
export const MAX_BATCH_CONCURRENCY = 8;
export const MAX_BATCH_COMMANDS = 20;

export interface BatchCommand {
  id?: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface BatchExecOptions {
  maxConcurrency?: number;
  defaultCwd?: string;
  enforceCwdOnRelative?: boolean;
  recordTelemetry?: boolean;
}

export interface BatchItemResult {
  id: string;
  command: string;
  cwd: string;
  exitCode: number;
  blocked: boolean;
  timedOut: boolean;
  orphansKilled: boolean;
  output: string;
  rawTokens: number;
  sentTokens: number;
  durationMs: number;
}

export interface BatchExecResult {
  output: string;
  items: BatchItemResult[];
  rawTokens: number;
  sentTokens: number;
  failed: number;
  wallMs: number;
}

function clampConcurrency(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_BATCH_CONCURRENCY;
  }
  return Math.min(MAX_BATCH_CONCURRENCY, Math.max(1, Math.floor(value)));
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function extractBodyLines(formattedOutput: string): string[] {
  const lines = formattedOutput.split(/\r?\n/);
  if (lines.length <= 1) {
    return [];
  }
  return lines.slice(1).filter((line) => line.trim().length > 0);
}

function formatItemBlock(item: BatchItemResult): string {
  if (item.blocked) {
    return `[${item.id}] exit=1 | blocked | ${item.output}`;
  }

  const timeStr = formatSeconds(item.durationMs);
  const bodyLines = extractBodyLines(item.output);

  if (item.exitCode === 0 && !item.timedOut) {
    const header = `[${item.id}] exit=0 | ${timeStr} | ok (${item.rawTokens} raw tokens suppressed)`;
    if (bodyLines.length === 0) {
      return header;
    }
    return [header, ...bodyLines.map((line) => `  ${line}`)].join("\n");
  }

  const statusTag = item.timedOut ? "TIMEOUT" : "FAILED";
  const header = `[${item.id}] exit=${item.exitCode} | ${timeStr} | ${statusTag}`;
  if (bodyLines.length === 0) {
    return header;
  }
  return [header, ...bodyLines.map((line) => `  ${line}`)].join("\n");
}

/**
 * Execute multiple shell commands in parallel with bounded concurrency,
 * applying security guardrails, anti-zombie process cleanup, and smart terminal filtering.
 */
export async function runBatchExec(
  commands: BatchCommand[],
  options: BatchExecOptions = {},
): Promise<BatchExecResult> {
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new Error("commands must contain at least 1 command");
  }
  if (commands.length > MAX_BATCH_COMMANDS) {
    throw new Error(`commands supports at most ${MAX_BATCH_COMMANDS} items per batch`);
  }

  const concurrency = clampConcurrency(options.maxConcurrency);
  const enforceCwdOnRelative = options.enforceCwdOnRelative ?? true;
  const shouldRecordTelemetry = options.recordTelemetry ?? true;
  const fallbackCwd = options.defaultCwd?.trim() ? options.defaultCwd.trim() : process.cwd();
  const startedAt = Date.now();

  const items: BatchItemResult[] = new Array<BatchItemResult>(commands.length);
  let nextIndex = 0;
  let firstValidCwd: string | undefined;

  const runOne = async (index: number): Promise<BatchItemResult> => {
    const spec = commands[index];
    const id = spec.id?.trim() ? spec.id.trim() : `cmd${index + 1}`;
    const targetCwdInput = spec.cwd?.trim() ? spec.cwd.trim() : fallbackCwd;

    let resolvedCwd: string;
    try {
      resolvedCwd = validateTargetPath(targetCwdInput, {
        kind: "dir",
        enforceCwdOnRelative,
      });
      validateShellCommand(spec.command);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const rawTokens = estimateTokens(message);
      return {
        id,
        command: spec.command,
        cwd: targetCwdInput,
        exitCode: 1,
        blocked: true,
        timedOut: false,
        orphansKilled: false,
        output: message,
        rawTokens,
        sentTokens: estimateTokens(`[${id}] exit=1 | blocked | ${message}`),
        durationMs: 0,
      };
    }

    if (!firstValidCwd) {
      firstValidCwd = resolvedCwd;
    }

    const res = await smartExec(spec.command, resolvedCwd, {
      timeoutMs: spec.timeoutMs,
    });

    return {
      id,
      command: spec.command,
      cwd: resolvedCwd,
      exitCode: res.exitCode,
      blocked: false,
      timedOut: res.timedOut,
      orphansKilled: res.orphansKilled,
      output: res.output,
      rawTokens: res.rawTokens,
      sentTokens: res.sentTokens,
      durationMs: res.durationMs,
    };
  };

  const workerCount = Math.min(concurrency, commands.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < commands.length) {
        const current = nextIndex++;
        items[current] = await runOne(current);
      }
    }),
  );

  const wallMs = Date.now() - startedAt;
  const failed = items.filter((item) => item.exitCode !== 0 || item.timedOut).length;
  const okCount = items.length - failed;

  const header = `[BATCH] ${items.length} commands | ok=${okCount} failed=${failed} | concurrency=${workerCount} | wall=${formatSeconds(wallMs)}`;
  const body = [header, ...items.map(formatItemBlock)].join("\n");

  const rawTokens = items.reduce((sum, item) => sum + item.rawTokens, 0);
  const sentTokens = estimateTokens(body);

  if (shouldRecordTelemetry) {
    const projectRoot = resolveProjectRoot(firstValidCwd ?? process.cwd());
    recordMetric(projectRoot, "diet_batch_exec", rawTokens, sentTokens, false);
  }

  const output = body + formatFooter(rawTokens, sentTokens, false);
  return {
    output,
    items,
    rawTokens,
    sentTokens,
    failed,
    wallMs,
  };
}
