import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync, getTokenDietHome, withFileLockSync } from "./fileStore.js";
import { normalizeProjectPath, resolveProjectRoot } from "./projectRoot.js";
import { isSafePropertyKey } from "./security.js";

export { normalizeProjectPath, resolveProjectRoot };

export interface MetricBucket {
  calls: number;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  cacheHits: number;
  semanticDiffs?: number;
}

export interface ProjectTelemetry extends MetricBucket {
  tools: Record<string, MetricBucket>;
}

export interface TelemetryData {
  totalCalls: number;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  cacheHits: number;
  byProject: Record<string, ProjectTelemetry>;
  byTool: Record<string, MetricBucket>;
  updatedAt: string;
}

export interface TelemetryReport {
  global: TelemetryData;
  project?: ProjectTelemetry & { projectRoot: string };
  savedPercent: number;
}

function getTelemetryPath(): string {
  return path.join(getTokenDietHome(), "telemetry.json");
}

function createEmptyBucket(): MetricBucket {
  return {
    calls: 0,
    rawTokens: 0,
    sentTokens: 0,
    savedTokens: 0,
    cacheHits: 0,
    semanticDiffs: 0,
  };
}

function createEmptyProjectTelemetry(): ProjectTelemetry {
  return {
    ...createEmptyBucket(),
    tools: {},
  };
}

function createEmptyTelemetry(): TelemetryData {
  return {
    totalCalls: 0,
    rawTokens: 0,
    sentTokens: 0,
    savedTokens: 0,
    cacheHits: 0,
    byProject: {},
    byTool: {},
    updatedAt: new Date().toISOString(),
  };
}

function safeNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/**
 * Calculate savings percentage from raw and sent token totals (1 decimal place).
 * Can be negative when sentTokens exceeds rawTokens.
 */
export function calculateSavingsPercent(rawTokens: number, sentTokens: number): number {
  const safeRaw = safeNonNegNumber(rawTokens);
  const safeSent = safeNonNegNumber(sentTokens);
  if (safeRaw <= 0) {
    return 0;
  }
  const saved = safeRaw - safeSent;
  const pct = Math.round((saved / safeRaw) * 1000) / 10;
  return Object.is(pct, -0) ? 0 : pct;
}

function normalizeBucket(raw: unknown): MetricBucket {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyBucket();
  }
  const obj = raw as Record<string, unknown>;
  const rawTokens = safeNonNegNumber(obj.rawTokens);
  const sentTokens = safeNonNegNumber(obj.sentTokens);
  return {
    calls: safeNonNegNumber(obj.calls),
    rawTokens,
    sentTokens,
    savedTokens: rawTokens - sentTokens,
    cacheHits: safeNonNegNumber(obj.cacheHits),
    semanticDiffs: safeNonNegNumber(obj.semanticDiffs),
  };
}

function mergeBucket(target: MetricBucket, source: MetricBucket): void {
  target.calls += source.calls;
  target.rawTokens += source.rawTokens;
  target.sentTokens += source.sentTokens;
  target.savedTokens = target.rawTokens - target.sentTokens;
  target.cacheHits += source.cacheHits;
  target.semanticDiffs = (target.semanticDiffs ?? 0) + (source.semanticDiffs ?? 0);
}

function mergeProjectTelemetry(target: ProjectTelemetry, source: ProjectTelemetry): void {
  mergeBucket(target, source);
  for (const [toolName, toolBucket] of Object.entries(source.tools)) {
    if (!isSafePropertyKey(toolName)) {
      continue;
    }
    if (!Object.hasOwn(target.tools, toolName)) {
      Object.defineProperty(target.tools, toolName, {
        value: createEmptyBucket(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    mergeBucket(target.tools[toolName], toolBucket);
  }
}

function normalizeProjectTelemetry(raw: unknown): ProjectTelemetry {
  const bucket = normalizeBucket(raw);
  const tools: Record<string, MetricBucket> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rawTools = (raw as Record<string, unknown>).tools;
    if (rawTools && typeof rawTools === "object" && !Array.isArray(rawTools)) {
      for (const [toolName, toolBucket] of Object.entries(
        rawTools as Record<string, unknown>,
      )) {
        if (isSafePropertyKey(toolName)) {
          tools[toolName] = normalizeBucket(toolBucket);
        }
      }
    }
  }
  return {
    ...bucket,
    tools,
  };
}

function loadTelemetry(): TelemetryData {
  const telemetryPath = getTelemetryPath();
  if (!fs.existsSync(telemetryPath)) {
    return createEmptyTelemetry();
  }

  try {
    const content = fs.readFileSync(telemetryPath, "utf8");
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return createEmptyTelemetry();
    }

    const obj = parsed as Record<string, unknown>;
    const byProject: Record<string, ProjectTelemetry> = {};
    if (
      obj.byProject &&
      typeof obj.byProject === "object" &&
      !Array.isArray(obj.byProject)
    ) {
      for (const [projPath, projData] of Object.entries(
        obj.byProject as Record<string, unknown>,
      )) {
        if (!isSafePropertyKey(projPath)) {
          continue;
        }
        const resolvedRoot = resolveProjectRoot(projPath);
        if (!isSafePropertyKey(resolvedRoot)) {
          continue;
        }
        const normalizedProj = normalizeProjectTelemetry(projData);
        if (!Object.hasOwn(byProject, resolvedRoot)) {
          Object.defineProperty(byProject, resolvedRoot, {
            value: normalizedProj,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          mergeProjectTelemetry(byProject[resolvedRoot], normalizedProj);
        }
      }
    }

    const byTool: Record<string, MetricBucket> = {};
    if (
      obj.byTool &&
      typeof obj.byTool === "object" &&
      !Array.isArray(obj.byTool)
    ) {
      for (const [toolName, toolData] of Object.entries(
        obj.byTool as Record<string, unknown>,
      )) {
        if (isSafePropertyKey(toolName)) {
          byTool[toolName] = normalizeBucket(toolData);
        }
      }
    }

    const rawTokens = safeNonNegNumber(obj.rawTokens);
    const sentTokens = safeNonNegNumber(obj.sentTokens);

    return {
      totalCalls: safeNonNegNumber(obj.totalCalls),
      rawTokens,
      sentTokens,
      savedTokens: rawTokens - sentTokens,
      cacheHits: safeNonNegNumber(obj.cacheHits),
      byProject,
      byTool,
      updatedAt:
        typeof obj.updatedAt === "string"
          ? obj.updatedAt
          : new Date().toISOString(),
    };
  } catch {
    return createEmptyTelemetry();
  }
}

function saveTelemetry(data: TelemetryData): void {
  atomicWriteFileSync(getTelemetryPath(), JSON.stringify(data, null, 2));
}

function addToBucket(
  bucket: MetricBucket,
  rawTokens: number,
  sentTokens: number,
  isCacheHit: boolean,
  isDiff = false,
): void {
  bucket.calls += 1;
  bucket.rawTokens += rawTokens;
  bucket.sentTokens += sentTokens;
  bucket.savedTokens = bucket.rawTokens - bucket.sentTokens;
  if (isCacheHit) {
    bucket.cacheHits += 1;
  }
  if (isDiff) {
    bucket.semanticDiffs = (bucket.semanticDiffs ?? 0) + 1;
  }
}

/**
 * Estimate token count from text length using the ~4 chars/token heuristic.
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Record a tool invocation metric globally, per tool, and per project,
 * persisting the updated telemetry to ~/.token-diet/telemetry.json.
 */
export function recordMetric(
  projectRoot: string,
  toolName: string,
  rawTokens: number,
  sentTokens: number,
  isCacheHit = false,
  isDiff = false,
): TelemetryData {
  const normRoot = resolveProjectRoot(projectRoot || process.cwd());
  const safeToolName = isSafePropertyKey(toolName) ? toolName : "unknown_tool";
  const safeRaw = safeNonNegNumber(rawTokens);
  const safeSent = safeNonNegNumber(sentTokens);

  return withFileLockSync(getTelemetryPath(), () => {
    const data = loadTelemetry();

    data.totalCalls += 1;
    data.rawTokens += safeRaw;
    data.sentTokens += safeSent;
    data.savedTokens = data.rawTokens - data.sentTokens;
    if (isCacheHit) {
      data.cacheHits += 1;
    }
    data.updatedAt = new Date().toISOString();

    if (!Object.hasOwn(data.byTool, safeToolName)) {
      Object.defineProperty(data.byTool, safeToolName, {
        value: createEmptyBucket(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    addToBucket(data.byTool[safeToolName], safeRaw, safeSent, isCacheHit, isDiff);

    if (isSafePropertyKey(normRoot)) {
      if (!Object.hasOwn(data.byProject, normRoot)) {
        Object.defineProperty(data.byProject, normRoot, {
          value: createEmptyProjectTelemetry(),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      const projectEntry = data.byProject[normRoot];
      addToBucket(projectEntry, safeRaw, safeSent, isCacheHit, isDiff);

      if (!Object.hasOwn(projectEntry.tools, safeToolName)) {
        Object.defineProperty(projectEntry.tools, safeToolName, {
          value: createEmptyBucket(),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      addToBucket(
        projectEntry.tools[safeToolName],
        safeRaw,
        safeSent,
        isCacheHit,
        isDiff,
      );
    }

    saveTelemetry(data);
    return data;
  });
}

/**
 * Return global telemetry, optional project-scoped telemetry, and saved percentage (1 decimal).
 */
export function getReport(projectRoot?: string): TelemetryReport {
  const global = loadTelemetry();

  let matchedKey: string | undefined;
  let matchedProject: ProjectTelemetry | undefined;

  if (projectRoot && projectRoot.trim().length > 0) {
    const normRoot = resolveProjectRoot(projectRoot);
    if (Object.hasOwn(global.byProject, normRoot)) {
      matchedKey = normRoot;
      matchedProject = global.byProject[normRoot];
    } else {
      const lower = normRoot.toLowerCase();
      const found = Object.entries(global.byProject).find(
        ([k]) => k.toLowerCase() === lower,
      );
      if (found) {
        matchedKey = found[0];
        matchedProject = found[1];
      }
    }
  }

  const targetRaw = matchedProject ? matchedProject.rawTokens : global.rawTokens;
  const targetSent = matchedProject
    ? matchedProject.sentTokens
    : global.sentTokens;
  const savedPercent = calculateSavingsPercent(targetRaw, targetSent);

  if (matchedProject && matchedKey) {
    return {
      global,
      project: {
        ...matchedProject,
        projectRoot: matchedKey,
      },
      savedPercent,
    };
  }

  return {
    global,
    savedPercent,
  };
}

/**
 * Format the standard TokenDiet telemetry footer appended to tool outputs.
 */
export function formatFooter(
  rawTokens: number,
  sentTokens: number,
  isCacheHit = false,
): string {
  void isCacheHit;
  const safeRaw = safeNonNegNumber(rawTokens);
  const safeSent = safeNonNegNumber(sentTokens);
  const saved = safeRaw - safeSent;
  const pct = calculateSavingsPercent(safeRaw, safeSent);
  return `\n---\n[TokenDiet] Raw: ${safeRaw} tokens -> Sent: ${safeSent} tokens | Saved: ${saved} tokens (${pct.toFixed(1)}%)`;
}
