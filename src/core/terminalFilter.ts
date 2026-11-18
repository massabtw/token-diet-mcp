import { exec } from "node:child_process";

export interface SmartExecResult {
  exitCode: number;
  output: string;
  rawOutput: string;
  rawTokens: number;
  sentTokens: number;
}

const ANSI_REGEX = /\x1B\[[0-9;]*[A-Za-z]/g;
const MAX_CRITICAL_LINES = 60;
const MAX_STACK_LINES = 5;

function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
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

function isCriticalErrorLine(line: string): boolean {
  if (isWarningOnlyLine(line)) {
    return false;
  }

  if (/\b0\s+error(?:\(s\)|s)?\b/i.test(line)) {
    return false;
  }

  if (
    /error\s/i.test(line) ||
    /Error:/.test(line) ||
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
  const rawLines = stripAnsi(rawOutput).split(/\r?\n/);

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

    if (kept.length >= maxBodyLines) {
      break;
    }
  }

  if (kept.length === 0) {
    const fallbackLines = rawLines
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0 && !isWarningOnlyLine(l));

    const tail = (fallbackLines.length > 0 ? fallbackLines : rawLines.filter((l) => l.trim().length > 0))
      .slice(-Math.min(15, maxBodyLines));

    for (const line of tail) {
      const key = line.trim();
      if (!seen.has(key)) {
        seen.add(key);
        kept.push(line);
      }
    }
  }

  if (kept.length === 0) {
    return `${header} Command failed with no diagnostic output.`;
  }

  return [header, ...kept.slice(0, maxBodyLines)].join("\n");
}

export async function smartExec(command: string, cwd: string): Promise<SmartExecResult> {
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
            const rawTokens = Math.ceil(rawOutput.length / 4);
            const output = `[SUCCESS - Exit 0] Command '${command}' completed cleanly with zero errors. (${rawTokens} tokens of verbose logs suppressed).`;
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
          const rawTokens = Math.ceil(rawOutput.length / 4);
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
