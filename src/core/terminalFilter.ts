import { exec } from "node:child_process";
import { validateShellCommand } from "./security.js";

export interface SmartExecResult {
  exitCode: number;
  output: string;
  rawOutput: string;
  rawTokens: number;
  sentTokens: number;
}

const OSC_REGEX = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const DCS_PM_APC_REGEX = /\x1B[PX^_][^\x1B]*\x1B\\/g;
const CSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_REGEX = /\x1B[@-Z\\-_]/g;
const MAX_CRITICAL_LINES = 60;
const MAX_STACK_LINES = 5;
export const MAX_SMART_EXEC_RAW_TOKENS = 4000;

function capRawTokens(rawOutput: string): number {
  return Math.min(Math.ceil(rawOutput.length / 4), MAX_SMART_EXEC_RAW_TOKENS);
}

function stripAnsiAndControl(text: string): string {
  const stripped = text
    .replace(OSC_REGEX, "")
    .replace(DCS_PM_APC_REGEX, "")
    .replace(CSI_REGEX, "")
    .replace(ESC_TWO_BYTE_REGEX, "")
    .replace(/\r\n/g, "\n");

  // Simulate terminal carriage-return overwrite on lone \r progress bars/spinners
  return stripped
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) {
        return line;
      }
      const frames = line.split("\r").filter((f) => f.length > 0);
      return frames.length > 0 ? frames[frames.length - 1] : "";
    })
    .join("\n");
}

function isStackTraceLine(line: string): boolean {
  return /^\s+at\s+/.test(line);
}

function isWarningOnlyLine(line: string): boolean {
  const looksLikeWarning =
    /\bwarning\b/i.test(line) ||
    /^\s*(?:npm\s+WARN|WARN\b)/i.test(line);

  if (!looksLikeWarning) {
    return false;
  }

  // Keep lines that are warnings in name only or combine an explicit error/failure token
  const hasExplicitFailure =
    /\berror\s+(?:TS|CS)\d{4,5}\b/i.test(line) ||
    /[A-Za-z]*Error:/.test(line) ||
    /\b[A-Za-z0-9_]*Exception\b/.test(line) ||
    /\bTS\d{4,5}\b/.test(line) ||
    /\bFAIL\b/.test(line) ||
    /\bFailed\b/.test(line);

  return !hasExplicitFailure;
}

function isTestSummaryLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) {
    return false;
  }

  // dotnet test (PT-BR & EN)
  if (
    /^(?:Aprovado|Com falha|Ignorado|Total|Dura[cç][aã]o)\s*:/i.test(trimmed) ||
    /^(?:Passed|Failed|Skipped|Total(?:\s+tests)?|Duration)\s*:/i.test(trimmed) ||
    /^(?:Passed|Failed|Aprovado|Com falha)!\s*(?:-|\||$)/i.test(trimmed) ||
    /^(?:Test Run (?:Successful|Failed)|Execu[cç][aã]o de teste|Resumo do teste)/i.test(trimmed)
  ) {
    return true;
  }

  // jest & vitest (jest uses ":", vitest uses spaces e.g. "Test Files  2 passed (2)")
  if (
    /^(?:Test Suites|Test Files|Tests|Snapshots|Time|Duration|Start at)\s*:/i.test(trimmed) ||
    /^(?:Test Files|Tests|Duration|Start at)\s+\S/i.test(trimmed) ||
    /^Ran all test suites\b/i.test(trimmed)
  ) {
    return true;
  }

  // pytest summary lines (e.g. "=== 1 failed, 12 passed in 0.42s ===" or "12 passed in 0.42s")
  if (
    /^=+\s*.*\b\d+\s+(?:passed|failed|error(?:s)?|skipped|xfailed|xpassed)\b.*=+$/.test(trimmed) ||
    /^\d+\s+(?:passed|failed|error(?:s)?|skipped)\b.*\bin\s+[\d.]+s\b/i.test(trimmed)
  ) {
    return true;
  }

  return false;
}

function extractTestSummaryLines(rawOutput: string): string[] {
  const lines = stripAnsiAndControl(rawOutput).split("\n");
  const seen = new Set<string>();
  const summaries: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !isTestSummaryLine(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    summaries.push(trimmed);
    if (summaries.length >= 12) {
      break;
    }
  }
  return summaries;
}

function isCriticalErrorLine(line: string): boolean {
  if (isWarningOnlyLine(line)) {
    return false;
  }

  if (/\b0\s+error(?:\(s\)|s)?\b/i.test(line)) {
    return false;
  }

  if (
    /\berror(?::|\s)/i.test(line) ||
    /[A-Za-z]*Error:/.test(line) ||
    /\bFAIL\b/.test(line) ||
    /\bFailed\b/i.test(line) ||
    /\b[A-Za-z0-9_]*Exception\b/.test(line) ||
    /\bTS\d{4,5}\b/.test(line) ||
    /\bCS\d{4}\b/.test(line) ||
    /\bERR!\b/.test(line) ||
    /\bfatal:/i.test(line) ||
    /\bTraceback\b/.test(line) ||
    /^\s*File ".*", line \d+/.test(line)
  ) {
    return true;
  }

  return false;
}

function filterErrorOutput(rawOutput: string, exitCode: number): string {
  const header = `[FAILED - Exit ${exitCode}]`;
  const maxBodyLines = MAX_CRITICAL_LINES - 1;
  const rawLines = stripAnsiAndControl(rawOutput).split("\n");
  const summaryLines = extractTestSummaryLines(rawOutput);
  const errorLineCap = Math.max(1, maxBodyLines - summaryLines.length);

  const seen = new Set<string>();
  const kept: string[] = [];
  let stackCount = 0;

  for (const originalLine of rawLines) {
    const trimmed = originalLine.trimEnd();
    if (!trimmed.trim()) {
      continue;
    }

    const dedupeKey = trimmed.trim();
    if (seen.has(dedupeKey)) {
      continue;
    }

    if (isTestSummaryLine(trimmed)) {
      continue;
    }

    if (isStackTraceLine(trimmed)) {
      if (stackCount < MAX_STACK_LINES) {
        seen.add(dedupeKey);
        kept.push(trimmed);
        stackCount += 1;
      }
      continue;
    }

    if (isCriticalErrorLine(trimmed)) {
      seen.add(dedupeKey);
      kept.push(trimmed);
    }

    if (kept.length >= errorLineCap) {
      break;
    }
  }

  if (kept.length === 0 && summaryLines.length === 0) {
    const fallbackLines = rawLines
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0 && !isWarningOnlyLine(l));

    const tail = (fallbackLines.length > 0 ? fallbackLines : rawLines.filter((l) => l.trim().length > 0))
      .slice(-Math.min(15, errorLineCap));

    for (const line of tail) {
      const key = line.trim();
      if (!seen.has(key)) {
        seen.add(key);
        kept.push(line);
      }
    }
  }

  const finalLines = [...kept.slice(0, errorLineCap)];
  for (const sumLine of summaryLines) {
    if (!seen.has(sumLine)) {
      seen.add(sumLine);
      finalLines.push(sumLine);
    }
  }

  if (finalLines.length === 0) {
    return `${header} Command failed with no diagnostic output.`;
  }

  return [header, ...finalLines.slice(0, maxBodyLines)].join("\n");
}

export async function smartExec(command: string, cwd: string): Promise<SmartExecResult> {
  try {
    validateShellCommand(command);
  } catch (validationErr) {
    const message = validationErr instanceof Error ? validationErr.message : String(validationErr);
    const rawTokens = Math.ceil(message.length / 4);
    const output = `[FAILED - Exit 1]\n${message}`;
    const sentTokens = Math.ceil(output.length / 4);
    return {
      exitCode: 1,
      output,
      rawOutput: message,
      rawTokens,
      sentTokens,
    };
  }

  return new Promise<SmartExecResult>((resolve) => {
    try {
      exec(
        command,
        {
          cwd,
          timeout: 120000,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const stdoutStr = typeof stdout === "string" ? stdout : String(stdout ?? "");
          const stderrStr = typeof stderr === "string" ? stderr : String(stderr ?? "");

          let rawOutput = [stdoutStr, stderrStr]
            .map((part) => part.trim())
            .filter(Boolean)
            .join("\n")
            .trim();

          if (!error) {
            const rawTokens = capRawTokens(rawOutput);
            const summaryLines = extractTestSummaryLines(rawOutput);
            const baseOutput = `[SUCCESS - Exit 0] Command '${command}' completed cleanly with zero errors. (${rawTokens} tokens of verbose logs suppressed).`;
            const output =
              summaryLines.length > 0
                ? `${baseOutput}\n${summaryLines.join("\n")}`
                : baseOutput;
            const sentTokens = Math.ceil(output.length / 4);
            resolve({
              exitCode: 0,
              output,
              rawOutput,
              rawTokens,
              sentTokens,
            });
            return;
          }

          if (!rawOutput && error.message) {
            rawOutput = error.message;
          }

          const exitCode = typeof error.code === "number" && error.code !== 0 ? error.code : 1;
          const rawTokens = capRawTokens(rawOutput);
          const output = filterErrorOutput(rawOutput, exitCode);
          const sentTokens = Math.ceil(output.length / 4);

          resolve({
            exitCode,
            output,
            rawOutput,
            rawTokens,
            sentTokens,
          });
        }
      );
    } catch (syncError) {
      const message = syncError instanceof Error ? syncError.message : String(syncError);
      const rawOutput = message;
      const rawTokens = Math.ceil(rawOutput.length / 4);
      const output = `[FAILED - Exit 1]\n${message}`;
      const sentTokens = Math.ceil(output.length / 4);
      resolve({
        exitCode: 1,
        output,
        rawOutput,
        rawTokens,
        sentTokens,
      });
    }
  });
}
