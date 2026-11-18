import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync, getTokenDietHome, withFileLockSync } from "./fileStore.js";
import { isSafePropertyKey } from "./security.js";

export interface MetricBucket {
  calls: number;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  cacheHits: number;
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

function normalizeBucket(raw: unknown): MetricBucket {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyBucket();
  }
  const obj = raw as Record<string, unknown>;
  return {
    calls: safeNonNegNumber(obj.calls),
    rawTokens: safeNonNegNumber(obj.rawTokens),
    sentTokens: safeNonNegNumber(obj.sentTokens),
    savedTokens: safeNonNegNumber(obj.savedTokens),
    cacheHits: safeNonNegNumber(obj.cacheHits),
  };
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
        if (isSafePropertyKey(projPath)) {
          byProject[projPath] = normalizeProjectTelemetry(projData);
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

    return {
      totalCalls: safeNonNegNumber(obj.totalCalls),
      rawTokens: safeNonNegNumber(obj.rawTokens),
      sentTokens: safeNonNegNumber(obj.sentTokens),
      savedTokens: safeNonNegNumber(obj.savedTokens),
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
  savedTokens: number,
  isCacheHit: boolean,
): void {
  bucket.calls += 1;
  bucket.rawTokens += rawTokens;
  bucket.sentTokens += sentTokens;
  bucket.savedTokens += savedTokens;
  if (isCacheHit) {
    bucket.cacheHits += 1;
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
): TelemetryData {
  const normRoot = path.resolve(projectRoot || process.cwd());
  const safeToolName = isSafePropertyKey(toolName) ? toolName : "unknown_tool";
  const safeRaw = safeNonNegNumber(rawTokens);
  const safeSent = safeNonNegNumber(sentTokens);
  const saved = Math.max(0, safeRaw - safeSent);

  return withFileLockSync(getTelemetryPath(), () => {
    const data = loadTelemetry();

    data.totalCalls += 1;
    data.rawTokens += safeRaw;
    data.sentTokens += safeSent;
    data.savedTokens += saved;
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
    addToBucket(data.byTool[safeToolName], safeRaw, safeSent, saved, isCacheHit);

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
      addToBucket(projectEntry, safeRaw, safeSent, saved, isCacheHit);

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
        saved,
        isCacheHit,
      );
    }

    saveTelemetry(data);
    return data;
  });
}

/**
 * Return global telemetry, optional project-scoped telemetry, and saved percentage (0..100, 1 decimal).
 */
export function getReport(projectRoot?: string): TelemetryReport {
  const global = loadTelemetry();

  let matchedKey: string | undefined;
  let matchedProject: ProjectTelemetry | undefined;

  if (projectRoot && projectRoot.trim().length > 0) {
    const normRoot = path.resolve(projectRoot);
    if (global.byProject[normRoot]) {
      matchedKey = normRoot;
      matchedProject = global.byProject[normRoot];
    } else if (process.platform === "win32") {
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
  const targetSaved = matchedProject
    ? matchedProject.savedTokens
    : global.savedTokens;

  const rawPercent =
    targetRaw > 0 ? Math.round((targetSaved / targetRaw) * 1000) / 10 : 0;
  const savedPercent = Math.min(100, Math.max(0, rawPercent));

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
  const saved = Math.max(0, safeRaw - safeSent);
  const pct = safeRaw > 0 ? Math.round((saved / safeRaw) * 100) : 0;
  return `\n---\n[TokenDiet] Raw: ${safeRaw} tokens -> Sent: ${safeSent} tokens | Saved: ${saved} tokens (${pct}%)`;
}
