import * as fs from "node:fs";
import * as path from "node:path";
import { getTokenDietHome } from "../core/fileStore.js";
import { normalizeProjectPath } from "../core/projectRoot.js";
import { isSafePropertyKey } from "../core/security.js";
import {
  calculateSavingsPercent,
  getReport,
  type MetricBucket,
  type ProjectTelemetry,
} from "../core/telemetry.js";

export interface PricingProfile {
  id: string;
  label: string;
  usdPerMTok: number;
}

export interface ToolStatRow extends MetricBucket {
  name: string;
  savedPercent: number;
}

export interface ProjectStatRow extends MetricBucket {
  projectRoot: string;
  name: string;
  savedPercent: number;
}

export interface StatsTotals {
  calls: number;
  cacheHits: number;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  savedPercent: number;
}

export interface StatsPayload {
  version: string;
  updatedAt: string;
  scope: {
    project: string | null;
    matched: boolean;
  };
  totals: StatsTotals;
  byTool: ToolStatRow[];
  byProject: ProjectStatRow[];
  projects: string[];
  pricing: {
    profiles: PricingProfile[];
    selected: PricingProfile;
  };
  estimatedCostSavedUsd: number;
}

const DEFAULT_PRICING: PricingProfile[] = [
  { id: "gemini-pro", label: "Gemini Pro ($1.25 / 1M)", usdPerMTok: 1.25 },
  { id: "gemini-flash", label: "Gemini Flash ($0.30 / 1M)", usdPerMTok: 0.3 },
  { id: "claude-sonnet", label: "Claude Sonnet ($3.00 / 1M)", usdPerMTok: 3.0 },
  { id: "claude-opus", label: "Claude Opus ($5.00 / 1M)", usdPerMTok: 5.0 },
  { id: "gpt", label: "GPT ($2.00 / 1M)", usdPerMTok: 2.0 },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Load pricing profiles, merging optional user overrides from ~/.token-diet/pricing.json.
 */
export function loadPricingProfiles(): PricingProfile[] {
  const byId = new Map<string, PricingProfile>();
  for (const profile of DEFAULT_PRICING) {
    byId.set(profile.id, { ...profile });
  }

  const pricingPath = path.join(getTokenDietHome(), "pricing.json");
  if (!fs.existsSync(pricingPath)) {
    return Array.from(byId.values());
  }

  try {
    const raw = fs.readFileSync(pricingPath, "utf8").trim();
    if (!raw) {
      return Array.from(byId.values());
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return Array.from(byId.values());
    }

    for (const [id, entry] of Object.entries(parsed)) {
      if (!isSafePropertyKey(id) || !id.trim()) {
        continue;
      }
      if (!isPlainObject(entry)) {
        continue;
      }
      const rate = entry.usdPerMTok;
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
        continue;
      }
      const existing = byId.get(id);
      const label =
        typeof entry.label === "string" && entry.label.trim().length > 0
          ? entry.label.trim()
          : existing?.label ?? `${id} ($${rate.toFixed(2)} / 1M)`;
      byId.set(id, { id, label, usdPerMTok: rate });
    }
  } catch {
    // Ignore malformed user pricing.json and fall back to defaults
  }

  return Array.from(byId.values());
}

function projectBaseName(projectRoot: string): string {
  const cleaned = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = path.posix.basename(cleaned);
  return base || projectRoot;
}

function matchProjectEntry(
  byProject: Record<string, ProjectTelemetry>,
  requested: string,
): [string, ProjectTelemetry] | undefined {
  if (Object.hasOwn(byProject, requested)) {
    return [requested, byProject[requested]];
  }
  const lower = requested.toLowerCase();
  const exactInsensitive = Object.entries(byProject).find(
    ([key]) => key.toLowerCase() === lower,
  );
  if (exactInsensitive) {
    return exactInsensitive;
  }
  const normalized = normalizeProjectPath(requested);
  if (Object.hasOwn(byProject, normalized)) {
    return [normalized, byProject[normalized]];
  }
  const normLower = normalized.toLowerCase();
  return Object.entries(byProject).find(
    ([key]) => key.toLowerCase() === normLower,
  );
}

function toToolRows(tools: Record<string, MetricBucket>): ToolStatRow[] {
  return Object.entries(tools)
    .map(([name, bucket]) => ({
      name,
      calls: bucket.calls,
      rawTokens: bucket.rawTokens,
      sentTokens: bucket.sentTokens,
      savedTokens: bucket.savedTokens,
      cacheHits: bucket.cacheHits,
      ...(typeof bucket.semanticDiffs === "number"
        ? { semanticDiffs: bucket.semanticDiffs }
        : {}),
      savedPercent: calculateSavingsPercent(bucket.rawTokens, bucket.sentTokens),
    }))
    .sort((a, b) => b.savedTokens - a.savedTokens || a.name.localeCompare(b.name));
}

function toProjectRows(byProject: Record<string, ProjectTelemetry>): ProjectStatRow[] {
  return Object.entries(byProject)
    .map(([projectRoot, bucket]) => ({
      projectRoot,
      name: projectBaseName(projectRoot),
      calls: bucket.calls,
      rawTokens: bucket.rawTokens,
      sentTokens: bucket.sentTokens,
      savedTokens: bucket.savedTokens,
      cacheHits: bucket.cacheHits,
      ...(typeof bucket.semanticDiffs === "number"
        ? { semanticDiffs: bucket.semanticDiffs }
        : {}),
      savedPercent: calculateSavingsPercent(bucket.rawTokens, bucket.sentTokens),
    }))
    .sort(
      (a, b) =>
        b.savedTokens - a.savedTokens || a.projectRoot.localeCompare(b.projectRoot),
    );
}

/**
 * Aggregate telemetry statistics for the local UI API, optionally scoped to a project and model tariff.
 */
export function buildStatsPayload(options: {
  version: string;
  project?: string;
  model?: string;
}): StatsPayload {
  const global = getReport().global;
  const profiles = loadPricingProfiles();
  const requestedModel = options.model?.trim();
  const selectedProfile =
    (requestedModel
      ? profiles.find((p) => p.id === requestedModel)
      : undefined) ?? profiles[0];

  const byProject = toProjectRows(global.byProject);
  const projects = byProject.map((p) => p.projectRoot);

  const requestedProject = options.project?.trim();
  let scopeProject: string | null = null;
  let matched = true;
  let totals: StatsTotals;
  let byTool: ToolStatRow[];

  if (requestedProject) {
    scopeProject = requestedProject;
    const hit = matchProjectEntry(global.byProject, requestedProject);
    if (hit) {
      const [matchedKey, bucket] = hit;
      scopeProject = matchedKey;
      matched = true;
      totals = {
        calls: bucket.calls,
        cacheHits: bucket.cacheHits,
        rawTokens: bucket.rawTokens,
        sentTokens: bucket.sentTokens,
        savedTokens: bucket.savedTokens,
        savedPercent: calculateSavingsPercent(bucket.rawTokens, bucket.sentTokens),
      };
      byTool = toToolRows(bucket.tools);
    } else {
      matched = false;
      totals = {
        calls: 0,
        cacheHits: 0,
        rawTokens: 0,
        sentTokens: 0,
        savedTokens: 0,
        savedPercent: 0,
      };
      byTool = [];
    }
  } else {
    totals = {
      calls: global.totalCalls,
      cacheHits: global.cacheHits,
      rawTokens: global.rawTokens,
      sentTokens: global.sentTokens,
      savedTokens: global.savedTokens,
      savedPercent: calculateSavingsPercent(global.rawTokens, global.sentTokens),
    };
    byTool = toToolRows(global.byTool);
  }

  const estimatedCostSavedUsd = Number(
    ((totals.savedTokens / 1_000_000) * selectedProfile.usdPerMTok).toFixed(4),
  );

  return {
    version: options.version,
    updatedAt: global.updatedAt,
    scope: {
      project: scopeProject,
      matched,
    },
    totals,
    byTool,
    byProject,
    projects,
    pricing: {
      profiles,
      selected: selectedProfile,
    },
    estimatedCostSavedUsd,
  };
}
