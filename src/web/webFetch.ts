import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync, getTokenDietHome, withFileLockSync } from "../core/fileStore.js";
import { resolveProjectRoot } from "../core/projectRoot.js";
import { isSafePropertyKey } from "../core/security.js";
import { estimateTokens, formatFooter, recordMetric } from "../core/telemetry.js";
import {
  DEFAULT_WEB_MAX_TOKENS,
  extractContent,
  MAX_WEB_MAX_TOKENS,
  MIN_WEB_MAX_TOKENS,
} from "./htmlCleaner.js";
import { safeFetch } from "./safeFetch.js";

export const MAX_WEB_FETCH_RAW_TOKENS = 12_000;
export const DEFAULT_WEB_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MAX_WEB_CACHE_ENTRIES = 100;

export interface WebFetchArgs {
  url: string;
  focusQuery?: string;
  maxTokens?: number;
  forceRefresh?: boolean;
}

export interface WebFetchInternalOptions {
  /**
   * Internal-only test hook; never exposed via MCP tool schema.
   */
  allowPrivateForTests?: boolean;
  timeoutMs?: number;
  ttlMs?: number;
}

export interface WebFetchOutcome {
  output: string;
  cached: boolean;
  finalUrl: string;
  status: number;
  contentType: string;
  rawTokens: number;
  sentTokens: number;
  truncated: boolean;
  omittedSections: string[];
}

interface WebCacheEntry {
  finalUrl: string;
  status: number;
  contentType: string;
  title: string;
  markdown: string;
  rawTokens: number;
  truncated: boolean;
  omittedSections: string[];
  cachedAtMs: number;
}

type WebCacheStore = Record<string, WebCacheEntry>;

const memoryCache = new Map<string, WebCacheEntry>();

function getWebCachePath(): string {
  return path.join(getTokenDietHome(), "web-cache.json");
}

function canonicalizeUrlForCache(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

function normalizeBudget(maxTokens?: number): number {
  const raw = maxTokens ?? DEFAULT_WEB_MAX_TOKENS;
  return Math.min(MAX_WEB_MAX_TOKENS, Math.max(MIN_WEB_MAX_TOKENS, Math.round(raw)));
}

function buildCacheKey(args: WebFetchArgs): string {
  const canonicalUrl = canonicalizeUrlForCache(args.url);
  const focus = (args.focusQuery ?? "").trim().toLowerCase();
  const budget = normalizeBudget(args.maxTokens);
  return crypto
    .createHash("sha256")
    .update(`${canonicalUrl}|${focus}|${budget}`, "utf8")
    .digest("hex");
}

function isValidCacheEntry(value: unknown): value is WebCacheEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const e = value as Record<string, unknown>;
  return (
    typeof e.finalUrl === "string" &&
    typeof e.status === "number" &&
    typeof e.contentType === "string" &&
    typeof e.title === "string" &&
    typeof e.markdown === "string" &&
    typeof e.rawTokens === "number" &&
    Number.isFinite(e.rawTokens) &&
    typeof e.truncated === "boolean" &&
    Array.isArray(e.omittedSections) &&
    typeof e.cachedAtMs === "number" &&
    Number.isFinite(e.cachedAtMs)
  );
}

function pruneWebCache(store: WebCacheStore, nowMs: number, ttlMs: number): void {
  for (const key of Object.keys(store)) {
    const entry = store[key];
    if (!isValidCacheEntry(entry) || nowMs - entry.cachedAtMs > ttlMs) {
      delete store[key];
    }
  }

  const keys = Object.keys(store);
  if (keys.length <= MAX_WEB_CACHE_ENTRIES) {
    return;
  }

  keys.sort((a, b) => store[a].cachedAtMs - store[b].cachedAtMs);
  const excess = keys.length - MAX_WEB_CACHE_ENTRIES;
  for (let i = 0; i < excess; i++) {
    delete store[keys[i]];
  }
}

function loadDiskCache(): WebCacheStore {
  const cachePath = getWebCachePath();
  if (!fs.existsSync(cachePath)) {
    return {};
  }
  try {
    const raw = fs.readFileSync(cachePath, "utf8").trim();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const clean: WebCacheStore = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isSafePropertyKey(k) && isValidCacheEntry(v)) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function readCachedEntry(
  cacheKey: string,
  ttlMs: number,
): WebCacheEntry | null {
  const nowMs = Date.now();
  const memKey = `${getTokenDietHome()}::${cacheKey}`;
  const memHit = memoryCache.get(memKey);
  if (memHit) {
    if (nowMs - memHit.cachedAtMs <= ttlMs) {
      return memHit;
    }
    memoryCache.delete(memKey);
  }

  const store = loadDiskCache();
  const diskHit = store[cacheKey];
  if (diskHit && nowMs - diskHit.cachedAtMs <= ttlMs) {
    memoryCache.set(memKey, diskHit);
    return diskHit;
  }
  return null;
}

function writeCachedEntry(
  cacheKey: string,
  entry: WebCacheEntry,
  ttlMs: number,
): void {
  const memKey = `${getTokenDietHome()}::${cacheKey}`;
  memoryCache.set(memKey, entry);

  const cachePath = getWebCachePath();
  withFileLockSync(cachePath, () => {
    const store = loadDiskCache();
    store[cacheKey] = entry;
    pruneWebCache(store, Date.now(), ttlMs);
    atomicWriteFileSync(cachePath, JSON.stringify(store, null, 2));
  });
}

function formatWebOutput(
  entry: WebCacheEntry,
  cached: boolean,
  ageMs: number,
  rawTokens: number,
  sentTokens: number,
): string {
  const headerLines = [
    `[WEB] ${entry.finalUrl} | ${entry.status} | ${entry.contentType}`,
  ];
  if (cached) {
    const ageMin = Math.max(0, Math.floor(ageMs / 60_000));
    headerLines.push(`[CACHE HIT - age ${ageMin}m]`);
  }

  const body =
    entry.markdown.trim().length > 0
      ? entry.markdown
      : "_(No readable text content extracted)_";

  return `${headerLines.join("\n")}\n\n${body}${formatFooter(rawTokens, sentTokens, cached)}`;
}

/**
 * Fetch a web URL with anti-SSRF protection, strip HTML boilerplate into compact Markdown,
 * enforce token budget and focusQuery filtering, and cache responses with a 30-minute TTL.
 */
export async function dietWebFetch(
  args: WebFetchArgs,
  internal: WebFetchInternalOptions = {},
): Promise<WebFetchOutcome> {
  const ttlMs = internal.ttlMs ?? DEFAULT_WEB_CACHE_TTL_MS;
  const maxTokens = normalizeBudget(args.maxTokens);
  const cacheKey = buildCacheKey(args);
  const projectRoot = resolveProjectRoot(process.cwd());

  if (!args.forceRefresh) {
    const hit = readCachedEntry(cacheKey, ttlMs);
    if (hit) {
      const ageMs = Math.max(0, Date.now() - hit.cachedAtMs);
      const bodyPayload = `[WEB] ${hit.finalUrl} | ${hit.status} | ${hit.contentType}\n[CACHE HIT - age ${Math.max(0, Math.floor(ageMs / 60_000))}m]\n\n${hit.markdown}`;
      const sentTokens = estimateTokens(bodyPayload);
      const rawTokens = Math.max(sentTokens, hit.rawTokens);
      recordMetric(projectRoot, "diet_web_fetch", rawTokens, sentTokens, true);
      return {
        output: formatWebOutput(hit, true, ageMs, rawTokens, sentTokens),
        cached: true,
        finalUrl: hit.finalUrl,
        status: hit.status,
        contentType: hit.contentType,
        rawTokens,
        sentTokens,
        truncated: hit.truncated,
        omittedSections: hit.omittedSections,
      };
    }
  }

  const fetched = await safeFetch(args.url, {
    timeoutMs: internal.timeoutMs,
    allowPrivateForTests: internal.allowPrivateForTests,
  });

  const extracted = extractContent({
    body: fetched.body,
    contentType: fetched.contentType,
    url: fetched.finalUrl,
    focusQuery: args.focusQuery,
    maxTokens,
  });

  const cappedRawTokens = Math.min(
    MAX_WEB_FETCH_RAW_TOKENS,
    Math.max(1, estimateTokens(fetched.body)),
  );

  const entry: WebCacheEntry = {
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    contentType: fetched.contentType,
    title: extracted.title,
    markdown: extracted.markdown,
    rawTokens: cappedRawTokens,
    truncated: extracted.truncated,
    omittedSections: extracted.omittedSections,
    cachedAtMs: Date.now(),
  };

  writeCachedEntry(cacheKey, entry, ttlMs);

  const bodyPayload = `[WEB] ${entry.finalUrl} | ${entry.status} | ${entry.contentType}\n\n${entry.markdown}`;
  const sentTokens = estimateTokens(bodyPayload);

  recordMetric(projectRoot, "diet_web_fetch", cappedRawTokens, sentTokens, false);

  return {
    output: formatWebOutput(entry, false, 0, cappedRawTokens, sentTokens),
    cached: false,
    finalUrl: entry.finalUrl,
    status: entry.status,
    contentType: entry.contentType,
    rawTokens: cappedRawTokens,
    sentTokens,
    truncated: entry.truncated,
    omittedSections: entry.omittedSections,
  };
}

export function clearWebCache(): void {
  memoryCache.clear();
  const cachePath = getWebCachePath();
  if (fs.existsSync(cachePath)) {
    fs.unlinkSync(cachePath);
  }
}
