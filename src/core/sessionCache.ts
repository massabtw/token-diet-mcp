import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync, getTokenDietHome, withFileLockSync } from "./fileStore.js";
import { normalizeProjectPath } from "./projectRoot.js";

export interface CacheResult {
  isCacheHit: boolean;
  isDiff: boolean;
  hash: string;
  output: string;
}

export interface FileCacheMetadata {
  fileMtimeMs: number;
  fileSize: number;
  rawHash: string;
}

interface CacheEntry {
  hash: string;
  content: string;
  updatedAt: string;
  fileMtimeMs?: number;
  fileSize?: number;
  rawHash?: string;
}

type SessionCacheStore = Record<string, CacheEntry>;

interface DiffOp {
  type: "eq" | "del" | "add";
  oldLine: number;
  newLine: number;
  text: string;
}

const MAX_LCS_CELLS = 250_000;
const MAX_CACHE_ENTRIES = 500;

function getCachePath(): string {
  return path.join(getTokenDietHome(), "session-cache.json");
}

function buildCacheKey(filePath: string, symbolOrMode: string): string {
  const normalized = normalizeProjectPath(filePath);
  const normPath = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return `${normPath}::${symbolOrMode}`;
}

function pruneCacheStore(store: SessionCacheStore): void {
  const entries = Object.entries(store);
  if (entries.length <= MAX_CACHE_ENTRIES) {
    return;
  }
  entries.sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
  const toRemove = entries.length - MAX_CACHE_ENTRIES;
  for (let i = 0; i < toRemove; i++) {
    delete store[entries[i][0]];
  }
}

function loadCache(): SessionCacheStore {
  const cachePath = getCachePath();
  if (!fs.existsSync(cachePath)) {
    return {};
  }

  try {
    const raw = fs.readFileSync(cachePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    const store: SessionCacheStore = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const entry = value as Record<string, unknown>;
        if (
          typeof entry.hash === "string" &&
          typeof entry.content === "string"
        ) {
          const parsedEntry: CacheEntry = {
            hash: entry.hash,
            content: entry.content,
            updatedAt:
              typeof entry.updatedAt === "string"
                ? entry.updatedAt
                : new Date().toISOString(),
          };
          if (typeof entry.fileMtimeMs === "number" && Number.isFinite(entry.fileMtimeMs)) {
            parsedEntry.fileMtimeMs = entry.fileMtimeMs;
          }
          if (typeof entry.fileSize === "number" && Number.isFinite(entry.fileSize)) {
            parsedEntry.fileSize = entry.fileSize;
          }
          if (typeof entry.rawHash === "string" && entry.rawHash.length > 0) {
            parsedEntry.rawHash = entry.rawHash;
          }
          store[key] = parsedEntry;
        }
      }
    }
    return store;
  } catch {
    return {};
  }
}

function saveCache(store: SessionCacheStore): void {
  pruneCacheStore(store);
  atomicWriteFileSync(getCachePath(), JSON.stringify(store, null, 2));
}

function computeSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Compute SHA-256 hash for file or extracted content.
 */
export function computeContentHash(content: string): string {
  return computeSha256(content);
}

function buildCacheHitMessage(
  filePath: string,
  symbolOrMode: string,
  hash: string,
): string {
  const shortHash = hash.slice(0, 8);
  return `[CACHE HIT - UNCHANGED] Target '${filePath}' (${symbolOrMode}) has not changed since your last read in this session (Hash: ${shortHash}). Use the code already in your context window instead of re-reading.`;
}

/**
 * Compute a compact line-by-line diff with 1-based line numbers and 1 surrounding context line.
 * Returns null if the diff cannot be computed compactly or has no line differences.
 */
function computeCompactLineDiff(
  oldContent: string,
  newContent: string,
): string | null {
  const oldLines = oldContent.split(/\r?\n/);
  const newLines = newContent.split(/\r?\n/);

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLines.length - prefixLen &&
    suffixLen < newLines.length - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] ===
      newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (midOld.length === 0 && midNew.length === 0) {
    return null;
  }

  if (midOld.length * midNew.length > MAX_LCS_CELLS) {
    return null;
  }

  const m = midOld.length;
  const n = midNew.length;
  const dp: Int32Array[] = Array.from(
    { length: m + 1 },
    () => new Int32Array(n + 1),
  );

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (midOld[i] === midNew[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops: DiffOp[] = [];
  if (prefixLen > 0) {
    ops.push({
      type: "eq",
      oldLine: prefixLen,
      newLine: prefixLen,
      text: newLines[prefixLen - 1],
    });
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midOld[i] === midNew[j]) {
      ops.push({
        type: "eq",
        oldLine: prefixLen + i + 1,
        newLine: prefixLen + j + 1,
        text: midNew[j],
      });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({
        type: "del",
        oldLine: prefixLen + i + 1,
        newLine: prefixLen + j + 1,
        text: midOld[i],
      });
      i++;
    } else {
      ops.push({
        type: "add",
        oldLine: prefixLen + i + 1,
        newLine: prefixLen + j + 1,
        text: midNew[j],
      });
      j++;
    }
  }

  while (i < m) {
    ops.push({
      type: "del",
      oldLine: prefixLen + i + 1,
      newLine: prefixLen + j + 1,
      text: midOld[i],
    });
    i++;
  }

  while (j < n) {
    ops.push({
      type: "add",
      oldLine: prefixLen + i + 1,
      newLine: prefixLen + j + 1,
      text: midNew[j],
    });
    j++;
  }

  if (suffixLen > 0) {
    ops.push({
      type: "eq",
      oldLine: oldLines.length - suffixLen + 1,
      newLine: newLines.length - suffixLen + 1,
      text: newLines[newLines.length - suffixLen],
    });
  }

  const keep = new Array<boolean>(ops.length).fill(false);
  let hasChanges = false;
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== "eq") {
      hasChanges = true;
      keep[k] = true;
      if (k > 0) {
        keep[k - 1] = true;
      }
      if (k + 1 < ops.length) {
        keep[k + 1] = true;
      }
    }
  }

  if (!hasChanges) {
    return null;
  }

  const diffLines: string[] = [];
  let inGap = false;
  for (let k = 0; k < ops.length; k++) {
    if (!keep[k]) {
      if (diffLines.length > 0 && !inGap) {
        diffLines.push("...");
        inGap = true;
      }
      continue;
    }
    inGap = false;
    const op = ops[k];
    if (op.type === "eq") {
      diffLines.push(`  L${op.newLine}: ${op.text}`);
    } else if (op.type === "del") {
      diffLines.push(`- L${op.oldLine}: ${op.text}`);
    } else {
      diffLines.push(`+ L${op.newLine}: ${op.text}`);
    }
  }

  return diffLines.length > 0 ? diffLines.join("\n") : null;
}

/**
 * Fast-path disk cache lookup indexed by normalized filePath + symbol/mode and verified
 * against persisted raw file hash and mtime/size metadata.
 */
export function lookupFileCache(
  filePath: string,
  symbolOrMode: string,
  fileMeta: FileCacheMetadata,
  forceRefresh = false,
): CacheResult | null {
  if (forceRefresh) {
    return null;
  }

  const key = buildCacheKey(filePath, symbolOrMode);
  return withFileLockSync(getCachePath(), () => {
    const store = loadCache();
    const existing = Object.hasOwn(store, key) ? store[key] : undefined;
    if (!existing) {
      return null;
    }

    if (existing.rawHash !== undefined && existing.rawHash === fileMeta.rawHash) {
      if (
        existing.fileMtimeMs !== fileMeta.fileMtimeMs ||
        existing.fileSize !== fileMeta.fileSize
      ) {
        store[key] = {
          ...existing,
          fileMtimeMs: fileMeta.fileMtimeMs,
          fileSize: fileMeta.fileSize,
          updatedAt: new Date().toISOString(),
        };
        saveCache(store);
      }

      return {
        isCacheHit: true,
        isDiff: false,
        hash: existing.hash,
        output: buildCacheHitMessage(filePath, symbolOrMode, existing.hash),
      };
    }

    return null;
  });
}

/**
 * Check session cache for a file+symbol/mode target, returning a cache-hit notice if unchanged,
 * a compact diff if significantly smaller than full content on modification, or full content otherwise.
 */
export function checkAndUpdateCache(
  filePath: string,
  symbolOrMode: string,
  content: string,
  forceRefresh = false,
  fileMeta?: FileCacheMetadata,
): CacheResult {
  const hash = computeSha256(content);
  const shortHash = hash.slice(0, 8);
  const key = buildCacheKey(filePath, symbolOrMode);

  return withFileLockSync(getCachePath(), () => {
    const store = loadCache();
    const existing = Object.hasOwn(store, key) ? store[key] : undefined;

    if (existing && forceRefresh !== true) {
      if (existing.hash === hash) {
        if (
          fileMeta &&
          (existing.fileMtimeMs !== fileMeta.fileMtimeMs ||
            existing.fileSize !== fileMeta.fileSize ||
            existing.rawHash !== fileMeta.rawHash)
        ) {
          store[key] = {
            ...existing,
            fileMtimeMs: fileMeta.fileMtimeMs,
            fileSize: fileMeta.fileSize,
            rawHash: fileMeta.rawHash,
            updatedAt: new Date().toISOString(),
          };
          saveCache(store);
        }

        return {
          isCacheHit: true,
          isDiff: false,
          hash,
          output: buildCacheHitMessage(filePath, symbolOrMode, hash),
        };
      }

      const previousContent = existing.content;
      store[key] = {
        hash,
        content,
        updatedAt: new Date().toISOString(),
        ...(fileMeta
          ? {
              fileMtimeMs: fileMeta.fileMtimeMs,
              fileSize: fileMeta.fileSize,
              rawHash: fileMeta.rawHash,
            }
          : {}),
      };
      saveCache(store);

      const diffText = computeCompactLineDiff(previousContent, content);
      if (diffText !== null) {
        const wrapped = `[UPDATED - COMPACT DIFF] Target '${filePath}' (${symbolOrMode}) changed (Hash: ${shortHash}):\n${diffText}`;
        if (wrapped.length < content.length * 0.8 && wrapped.length < content.length - 20) {
          return {
            isCacheHit: false,
            isDiff: true,
            hash,
            output: wrapped,
          };
        }
      }

      return {
        isCacheHit: false,
        isDiff: false,
        hash,
        output: content,
      };
    }

    store[key] = {
      hash,
      content,
      updatedAt: new Date().toISOString(),
      ...(fileMeta
        ? {
            fileMtimeMs: fileMeta.fileMtimeMs,
            fileSize: fileMeta.fileSize,
            rawHash: fileMeta.rawHash,
          }
        : {}),
    };
    saveCache(store);

    return {
      isCacheHit: false,
      isDiff: false,
      hash,
      output: content,
    };
  });
}

/**
 * Clear the persisted session cache by resetting session-cache.json to {}.
 */
export function clearCache(): void {
  withFileLockSync(getCachePath(), () => {
    saveCache({});
  });
}
