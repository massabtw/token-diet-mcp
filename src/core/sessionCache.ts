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
  cachedContentTokens?: number;
  affectedSymbols?: string[];
  changeRatio?: number;
}

export interface FileCacheMetadata {
  fileMtimeMs: number;
  fileSize: number;
  rawHash: string;
}

export interface DiffSymbolSpan {
  name: string;
  qualifiedName?: string;
  kind?: string;
  startLine: number;
  endLine: number;
  isContainer?: boolean;
}

export interface SemanticDiffContext {
  rawContent?: string;
  symbols?: DiffSymbolSpan[];
}

interface CacheEntry {
  hash: string;
  content: string;
  rawContent?: string;
  updatedAt: string;
  lastAccessedMs: number;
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

interface UnifiedDiffOutput {
  hunksText: string;
  changeRatio: number;
  affectedSymbols: string[];
}

const MAX_LCS_CELLS = 250_000;
const UNIFIED_CONTEXT_LINES = 2;

export const MAX_ENTRY_CONTENT_BYTES = 64 * 1024;
export const MAX_ENTRY_RAW_BYTES = 128 * 1024;
export const MAX_CACHE_ENTRIES = 300;
export const MAX_CACHE_TOTAL_BYTES = 8 * 1024 * 1024;
export const SEMANTIC_DIFF_MAX_RATIO = 0.35;

let accessTickCounter = 0;

function nextAccessTimestamp(): number {
  const now = Date.now();
  accessTickCounter = Math.max(now, accessTickCounter + 1);
  return accessTickCounter;
}

function getCachePath(): string {
  return path.join(getTokenDietHome(), "session-cache.json");
}

function buildCacheKey(filePath: string, symbolOrMode: string): string {
  const normalized = normalizeProjectPath(filePath);
  const normPath = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return `${normPath}::${symbolOrMode}`;
}

function estimateEntryBytes(key: string, entry: CacheEntry): number {
  return (
    Buffer.byteLength(key, "utf8") +
    Buffer.byteLength(entry.content, "utf8") +
    (entry.rawContent ? Buffer.byteLength(entry.rawContent, "utf8") : 0) +
    192
  );
}

function pruneCacheStore(store: SessionCacheStore): void {
  const entries = Object.entries(store);
  let totalBytes = 0;
  for (const [key, entry] of entries) {
    totalBytes += estimateEntryBytes(key, entry);
  }

  if (entries.length <= MAX_CACHE_ENTRIES && totalBytes <= MAX_CACHE_TOTAL_BYTES) {
    return;
  }

  // Sort by least recently accessed first (true LRU eviction)
  entries.sort((a, b) => {
    const diff = a[1].lastAccessedMs - b[1].lastAccessedMs;
    return diff !== 0 ? diff : a[1].updatedAt.localeCompare(b[1].updatedAt);
  });

  let remainingCount = entries.length;
  for (const [key, entry] of entries) {
    if (remainingCount <= MAX_CACHE_ENTRIES && totalBytes <= MAX_CACHE_TOTAL_BYTES) {
      break;
    }
    delete store[key];
    remainingCount -= 1;
    totalBytes -= estimateEntryBytes(key, entry);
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
          const updatedAt =
            typeof entry.updatedAt === "string"
              ? entry.updatedAt
              : new Date().toISOString();
          const parsedTime = Date.parse(updatedAt);
          const lastAccessedMs =
            typeof entry.lastAccessedMs === "number" &&
            Number.isFinite(entry.lastAccessedMs)
              ? entry.lastAccessedMs
              : Number.isFinite(parsedTime)
                ? parsedTime
                : 0;

          const parsedEntry: CacheEntry = {
            hash: entry.hash,
            content: entry.content,
            updatedAt,
            lastAccessedMs,
          };
          if (typeof entry.rawContent === "string") {
            parsedEntry.rawContent = entry.rawContent;
          }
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

function buildStoredContent(content: string): string {
  return Buffer.byteLength(content, "utf8") <= MAX_ENTRY_CONTENT_BYTES ? content : "";
}

function buildStoredRawContent(rawContent?: string): string | undefined {
  if (rawContent === undefined) {
    return undefined;
  }
  return Buffer.byteLength(rawContent, "utf8") <= MAX_ENTRY_RAW_BYTES
    ? rawContent
    : undefined;
}

function resolveEnclosingSymbol(
  lineNum: number,
  symbols: DiffSymbolSpan[] | undefined,
): string | undefined {
  if (!symbols || symbols.length === 0 || lineNum <= 0) {
    return undefined;
  }
  const matching = symbols.filter(
    (s) => lineNum >= s.startLine && lineNum <= s.endLine,
  );
  if (matching.length === 0) {
    return undefined;
  }
  // Prefer narrowest non-container symbol (e.g. method/function) over enclosing class
  const nonContainers = matching.filter((s) => !s.isContainer);
  const pool = nonContainers.length > 0 ? nonContainers : matching;
  pool.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine));
  const best = pool[0];
  return best.qualifiedName ?? best.name;
}

function extractLineHintFromSkeletonText(text: string): number | undefined {
  const match = /\[L(\d+)-L\d+\]/.exec(text);
  if (match) {
    return Number.parseInt(match[1], 10);
  }
  return undefined;
}

function buildLineDiffOps(
  oldLines: string[],
  newLines: string[],
): DiffOp[] | null {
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
  const prefixStart = Math.max(0, prefixLen - UNIFIED_CONTEXT_LINES);
  for (let p = prefixStart; p < prefixLen; p++) {
    ops.push({
      type: "eq",
      oldLine: p + 1,
      newLine: p + 1,
      text: newLines[p],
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

  const suffixCount = Math.min(UNIFIED_CONTEXT_LINES, suffixLen);
  for (let s = 0; s < suffixCount; s++) {
    const oldIdx = oldLines.length - suffixLen + s;
    const newIdx = newLines.length - suffixLen + s;
    ops.push({
      type: "eq",
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: newLines[newIdx],
    });
  }

  return ops;
}

/**
 * Compute a unified diff (`@@ -oldStart,oldCount +newStart,newCount @@ SymbolName`)
 * with change-ratio gating and AST symbol attribution.
 */
function computeUnifiedSemanticDiff(
  oldContent: string,
  newContent: string,
  symbols?: DiffSymbolSpan[],
  isSkeletonText = false,
): UnifiedDiffOutput | null {
  const oldLines = oldContent.split(/\r?\n/);
  const newLines = newContent.split(/\r?\n/);
  const ops = buildLineDiffOps(oldLines, newLines);
  if (!ops) {
    return null;
  }

  // Count changed lines by grouping contiguous del/add runs
  let changedLines = 0;
  let k = 0;
  while (k < ops.length) {
    if (ops[k].type === "eq") {
      k++;
      continue;
    }
    let delCount = 0;
    let addCount = 0;
    while (k < ops.length && ops[k].type !== "eq") {
      if (ops[k].type === "del") delCount++;
      else addCount++;
      k++;
    }
    changedLines += Math.max(delCount, addCount);
  }

  if (changedLines === 0) {
    return null;
  }

  const totalLines = Math.max(oldLines.length, newLines.length, 1);
  const changeRatio = changedLines / totalLines;
  if (changeRatio >= SEMANTIC_DIFF_MAX_RATIO) {
    return null;
  }

  // Group change indices into unified hunks with UNIFIED_CONTEXT_LINES context
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== "eq") {
      changeIndices.push(idx);
    }
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const hStart = Math.max(0, idx - UNIFIED_CONTEXT_LINES);
    const hEnd = Math.min(ops.length - 1, idx + UNIFIED_CONTEXT_LINES);
    const prev = hunks[hunks.length - 1];
    if (prev && hStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, hEnd);
    } else {
      hunks.push({ start: hStart, end: hEnd });
    }
  }

  const allAffectedSymbols = new Set<string>();
  const renderedHunks: string[] = [];

  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;

    const hunkSymbols = new Set<string>();
    const bodyLines: string[] = [];

    for (const op of slice) {
      if (op.type === "eq") {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount++;
        newCount++;
        bodyLines.push(` ${op.text}`);
      } else if (op.type === "del") {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount++;
        bodyLines.push(`-${op.text}`);
        if (!isSkeletonText) {
          const sym = resolveEnclosingSymbol(op.oldLine, symbols);
          if (sym) {
            hunkSymbols.add(sym);
            allAffectedSymbols.add(sym);
          }
        }
      } else {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        newCount++;
        bodyLines.push(`+${op.text}`);
        const lookupLine = isSkeletonText
          ? extractLineHintFromSkeletonText(op.text)
          : op.newLine;
        if (lookupLine !== undefined) {
          const sym = resolveEnclosingSymbol(lookupLine, symbols);
          if (sym) {
            hunkSymbols.add(sym);
            allAffectedSymbols.add(sym);
          }
        }
      }
    }

    const headerSym = Array.from(hunkSymbols).slice(0, 2).join(", ");
    const symSuffix = headerSym ? ` ${headerSym}` : "";
    renderedHunks.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${symSuffix}`,
    );
    renderedHunks.push(...bodyLines);
  }

  return {
    hunksText: renderedHunks.join("\n"),
    changeRatio,
    affectedSymbols: Array.from(allAffectedSymbols),
  };
}

function formatSemanticDiffMessage(
  filePath: string,
  symbolOrMode: string,
  shortHash: string,
  diff: UnifiedDiffOutput,
): string {
  const pct = (diff.changeRatio * 100).toFixed(1);
  const lines = [
    `[UPDATED - SEMANTIC DIFF] Target '${filePath}' (${symbolOrMode}) changed (${pct}% modified | Hash: ${shortHash}):`,
  ];
  if (diff.affectedSymbols.length > 0) {
    lines.push(`Affected symbols: ${diff.affectedSymbols.join(", ")}`);
  }
  lines.push(diff.hunksText);
  return lines.join("\n");
}

export function hasSeenFileHashInSession(
  filePath: string,
  rawHash: string,
): boolean {
  if (!rawHash) {
    return false;
  }
  const normalized = normalizeProjectPath(filePath);
  const normPath = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  const prefix = `${normPath}::`;

  return withFileLockSync(getCachePath(), () => {
    const store = loadCache();
    for (const [key, entry] of Object.entries(store)) {
      if (key.startsWith(prefix) && entry.rawHash === rawHash) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Fast-path disk cache lookup indexed by normalized filePath + symbol/mode and verified
 * against persisted raw file hash and mtime/size metadata. Updates LRU access timestamp on hit.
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
      store[key] = {
        ...existing,
        fileMtimeMs: fileMeta.fileMtimeMs,
        fileSize: fileMeta.fileSize,
        lastAccessedMs: nextAccessTimestamp(),
        updatedAt: new Date().toISOString(),
      };
      saveCache(store);

      return {
        isCacheHit: true,
        isDiff: false,
        hash: existing.hash,
        output: buildCacheHitMessage(filePath, symbolOrMode, existing.hash),
        cachedContentTokens:
          existing.content.length > 0 ? Math.ceil(existing.content.length / 4) : undefined,
      };
    }

    return null;
  });
}

/**
 * Check session cache for a file+symbol/mode target, returning:
 * - `[CACHE HIT - UNCHANGED]` if unchanged
 * - `[UPDATED - SEMANTIC DIFF]` with unified `@@ ... @@` hunks & affected AST symbols if <35% changed
 * - full content otherwise
 */
export function checkAndUpdateCache(
  filePath: string,
  symbolOrMode: string,
  content: string,
  forceRefresh = false,
  fileMeta?: FileCacheMetadata,
  diffCtx?: SemanticDiffContext,
): CacheResult {
  const hash = computeSha256(content);
  const shortHash = hash.slice(0, 8);
  const key = buildCacheKey(filePath, symbolOrMode);
  const nowIso = new Date().toISOString();
  const accessMs = nextAccessTimestamp();

  return withFileLockSync(getCachePath(), () => {
    const store = loadCache();
    const existing = Object.hasOwn(store, key) ? store[key] : undefined;

    if (existing && forceRefresh !== true) {
      const rawChanged =
        Boolean(fileMeta?.rawHash) &&
        Boolean(existing.rawHash) &&
        existing.rawHash !== fileMeta?.rawHash;

      // Case 1: Extracted skeleton/symbol hash is identical
      if (existing.hash === hash) {
        // Subcase 1a: Raw file actually changed inside hidden body lines -> try raw semantic diff!
        if (rawChanged && existing.rawContent && diffCtx?.rawContent) {
          const prevRaw = existing.rawContent;
          store[key] = {
            hash,
            content: buildStoredContent(content),
            rawContent: buildStoredRawContent(diffCtx.rawContent),
            updatedAt: nowIso,
            lastAccessedMs: accessMs,
            ...(fileMeta
              ? {
                  fileMtimeMs: fileMeta.fileMtimeMs,
                  fileSize: fileMeta.fileSize,
                  rawHash: fileMeta.rawHash,
                }
              : {}),
          };
          saveCache(store);

          const rawDiff = computeUnifiedSemanticDiff(
            prevRaw,
            diffCtx.rawContent,
            diffCtx.symbols,
            false,
          );
          if (rawDiff) {
            const wrapped = formatSemanticDiffMessage(
              filePath,
              symbolOrMode,
              shortHash,
              rawDiff,
            );
            if (wrapped.length < content.length) {
              return {
                isCacheHit: false,
                isDiff: true,
                hash,
                output: wrapped,
                affectedSymbols: rawDiff.affectedSymbols,
                changeRatio: rawDiff.changeRatio,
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

        // Unchanged cache hit: refresh LRU timestamp and metadata
        store[key] = {
          ...existing,
          ...(fileMeta
            ? {
                fileMtimeMs: fileMeta.fileMtimeMs,
                fileSize: fileMeta.fileSize,
                rawHash: fileMeta.rawHash,
              }
            : {}),
          ...(diffCtx?.rawContent !== undefined && existing.rawContent === undefined
            ? { rawContent: buildStoredRawContent(diffCtx.rawContent) }
            : {}),
          lastAccessedMs: accessMs,
          updatedAt: nowIso,
        };
        saveCache(store);

        return {
          isCacheHit: true,
          isDiff: false,
          hash,
          output: buildCacheHitMessage(filePath, symbolOrMode, hash),
          cachedContentTokens:
            existing.content.length > 0 ? Math.ceil(existing.content.length / 4) : undefined,
        };
      }

      // Case 2: Extracted skeleton/symbol hash changed -> persist new entry and compute semantic diff
      const previousContent = existing.content;
      const previousRawContent = existing.rawContent;

      store[key] = {
        hash,
        content: buildStoredContent(content),
        rawContent: buildStoredRawContent(diffCtx?.rawContent),
        updatedAt: nowIso,
        lastAccessedMs: accessMs,
        ...(fileMeta
          ? {
              fileMtimeMs: fileMeta.fileMtimeMs,
              fileSize: fileMeta.fileSize,
              rawHash: fileMeta.rawHash,
            }
          : {}),
      };
      saveCache(store);

      // Prefer diffing rawContent when reading skeletons so line-number shifts don't bloat hunks
      if (
        symbolOrMode.startsWith("skeleton") &&
        previousRawContent &&
        diffCtx?.rawContent
      ) {
        const rawDiff = computeUnifiedSemanticDiff(
          previousRawContent,
          diffCtx.rawContent,
          diffCtx.symbols,
          false,
        );
        if (rawDiff) {
          const wrapped = formatSemanticDiffMessage(
            filePath,
            symbolOrMode,
            shortHash,
            rawDiff,
          );
          if (wrapped.length < content.length) {
            return {
              isCacheHit: false,
              isDiff: true,
              hash,
              output: wrapped,
              affectedSymbols: rawDiff.affectedSymbols,
              changeRatio: rawDiff.changeRatio,
            };
          }
        }
      }

      if (previousContent.length > 0) {
        const contentDiff = computeUnifiedSemanticDiff(
          previousContent,
          content,
          diffCtx?.symbols,
          symbolOrMode.startsWith("skeleton"),
        );
        if (contentDiff) {
          const wrapped = formatSemanticDiffMessage(
            filePath,
            symbolOrMode,
            shortHash,
            contentDiff,
          );
          if (wrapped.length < content.length) {
            return {
              isCacheHit: false,
              isDiff: true,
              hash,
              output: wrapped,
              affectedSymbols: contentDiff.affectedSymbols,
              changeRatio: contentDiff.changeRatio,
            };
          }
        }
      }

      return {
        isCacheHit: false,
        isDiff: false,
        hash,
        output: content,
      };
    }

    // First-time cache insert or forceRefresh
    store[key] = {
      hash,
      content: buildStoredContent(content),
      rawContent: buildStoredRawContent(diffCtx?.rawContent),
      updatedAt: nowIso,
      lastAccessedMs: accessMs,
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
