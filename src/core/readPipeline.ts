import * as fs from "node:fs";
import * as path from "node:path";
import {
  extractFileSymbols,
  extractSkeleton,
  type SkeletonDetailLevel,
} from "./astPruner.js";
import { resolveProjectRoot } from "./projectRoot.js";
import { validateTargetPath } from "./security.js";
import { compressFile } from "./semanticCompressor.js";
import {
  checkAndUpdateCache,
  computeContentHash,
  hasSeenFileHashInSession,
  lookupFileCache,
  type FileCacheMetadata,
} from "./sessionCache.js";
import { estimateTokens, formatFooter, recordMetric } from "./telemetry.js";
import { enforceTokenBudget } from "./treeSitterAst.js";

export const MIN_COMPRESSION_TOKENS = 150;
export const DEFAULT_BATCH_MAX_TOKENS = 3000;

export interface ToolReadOutcome {
  output: string;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  isCacheHit: boolean;
  isDiff: boolean;
  isBypassed: boolean;
  projectRoot: string;
}

export interface ReadCodeOptions {
  toolName: "diet_read_skeleton" | "diet_read_symbol";
  filePath: string;
  symbolOrMode: string;
  forceRefresh?: boolean;
  maxTokens?: number;
  extractor: (resolvedPath: string) => Promise<string> | string;
  minCompressionTokens?: number;
  enforceCwdOnRelative?: boolean;
}

export interface CompressFileOptions {
  filePath: string;
  queryFocus?: string;
  forceRefresh?: boolean;
  minCompressionTokens?: number;
  enforceCwdOnRelative?: boolean;
}

export interface BatchSkeletonOptions {
  paths: string[];
  maxTokens?: number;
  forceRefresh?: boolean;
  enforceCwdOnRelative?: boolean;
}

export interface BatchSkeletonOutcome {
  output: string;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  fileCount: number;
  cacheHits: number;
  semanticDiffs: number;
  degradedLevelsUsed: SkeletonDetailLevel[];
  projectRoot: string;
}

function buildOutputWithFooter(
  candidateBody: string,
  rawTokens: number,
  isCacheHit: boolean,
): { output: string; sentTokens: number } {
  let sentTokens = estimateTokens(candidateBody);
  let output = candidateBody + formatFooter(rawTokens, sentTokens, isCacheHit);

  for (let i = 0; i < 2; i++) {
    const nextSent = estimateTokens(output);
    if (nextSent === sentTokens) {
      break;
    }
    sentTokens = nextSent;
    output = candidateBody + formatFooter(rawTokens, sentTokens, isCacheHit);
  }

  sentTokens = estimateTokens(output);
  return { output, sentTokens };
}

function fitBodyWithFooterToMaxTokens(
  body: string,
  rawTokens: number,
  isCacheHit: boolean,
  maxTokens: number,
): { output: string; sentTokens: number } {
  let result = buildOutputWithFooter(body, rawTokens, isCacheHit);
  if (result.sentTokens <= maxTokens) {
    return result;
  }

  const footerOverhead = Math.max(
    1,
    estimateTokens(formatFooter(rawTokens, maxTokens, isCacheHit)),
  );
  const bodyBudget = Math.max(4, maxTokens - footerOverhead);
  let trimmedBody = enforceTokenBudget(body, bodyBudget);
  result = buildOutputWithFooter(trimmedBody, rawTokens, isCacheHit);

  // Fine-tune if footer digits pushed total 1-2 tokens over maxTokens
  while (result.sentTokens > maxTokens && trimmedBody.length > 8) {
    const excessChars = Math.max(4, (result.sentTokens - maxTokens) * 4);
    trimmedBody = trimmedBody.slice(0, Math.max(4, trimmedBody.length - excessChars)).trimEnd();
    result = buildOutputWithFooter(trimmedBody, rawTokens, isCacheHit);
  }

  return result;
}

/**
 * Execute diet_read_skeleton / diet_read_symbol with:
 * 1. Small-file passthrough bypass (< MIN_COMPRESSION_TOKENS, unless maxTokens requires trimming).
 * 2. Disk-persisted cache lookup by filePath + rawHash/mtime/size.
 * 3. Semantic unified delta diff ([UPDATED - SEMANTIC DIFF]) on small edits.
 * 4. Anti-overhead passthrough if final output (including footer) >= rawTokens.
 */
export async function readCodeWithDiet(
  options: ReadCodeOptions,
): Promise<ToolReadOutcome> {
  const minTokens = options.minCompressionTokens ?? MIN_COMPRESSION_TOKENS;
  const resolvedPath = validateTargetPath(options.filePath, {
    kind: "file",
    enforceCwdOnRelative: options.enforceCwdOnRelative ?? true,
  });

  const stat = fs.statSync(resolvedPath);
  const rawContent = fs.readFileSync(resolvedPath, "utf8");
  const rawTokens = estimateTokens(rawContent);
  const projectRoot = resolveProjectRoot(resolvedPath);
  const maxTokens = options.maxTokens;

  if (
    rawTokens < minTokens &&
    (maxTokens === undefined || rawTokens <= maxTokens)
  ) {
    if (options.toolName === "diet_read_symbol") {
      await options.extractor(resolvedPath);
    }
    recordMetric(projectRoot, options.toolName, rawTokens, rawTokens, false, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
      isDiff: false,
      isBypassed: true,
      projectRoot,
    };
  }

  const effectiveMode =
    options.toolName === "diet_read_skeleton" &&
    maxTokens !== undefined &&
    options.symbolOrMode === "skeleton"
      ? `skeleton:max=${maxTokens}`
      : options.symbolOrMode;

  const fileMeta: FileCacheMetadata = {
    fileMtimeMs: stat.mtimeMs,
    fileSize: stat.size,
    rawHash: computeContentHash(rawContent),
  };
  const forceRefresh = options.forceRefresh ?? false;
  const fileHashAlreadySeen =
    options.toolName === "diet_read_symbol" &&
    hasSeenFileHashInSession(resolvedPath, fileMeta.rawHash);

  let cacheRes = lookupFileCache(
    resolvedPath,
    effectiveMode,
    fileMeta,
    forceRefresh,
  );
  if (!cacheRes) {
    const extracted = await options.extractor(resolvedPath);
    let symbols = undefined;
    try {
      symbols = await extractFileSymbols(resolvedPath);
    } catch {
      symbols = undefined;
    }

    cacheRes = checkAndUpdateCache(
      resolvedPath,
      effectiveMode,
      extracted,
      forceRefresh,
      fileMeta,
      {
        rawContent,
        symbols,
      },
    );
  }

  let telemetryRawTokens = rawTokens;
  let output: string;
  let sentTokens: number;

  if (options.toolName === "diet_read_symbol" && fileHashAlreadySeen) {
    if (cacheRes.isCacheHit) {
      telemetryRawTokens = Math.max(
        estimateTokens(cacheRes.output),
        cacheRes.cachedContentTokens ?? estimateTokens(cacheRes.output),
      );
      const built = buildOutputWithFooter(cacheRes.output, telemetryRawTokens, true);
      output = built.output;
      sentTokens = built.sentTokens;
    } else {
      // Subsequent distinct symbol from an already-seen file hash: do not double-count full-file rawTokens
      let built = buildOutputWithFooter(
        cacheRes.output,
        estimateTokens(cacheRes.output),
        false,
      );
      if (built.sentTokens !== estimateTokens(cacheRes.output)) {
        built = buildOutputWithFooter(cacheRes.output, built.sentTokens, false);
      }
      telemetryRawTokens = built.sentTokens;
      output = built.output;
      sentTokens = built.sentTokens;
    }
  } else {
    const built =
      maxTokens !== undefined
        ? fitBodyWithFooterToMaxTokens(
            cacheRes.output,
            rawTokens,
            cacheRes.isCacheHit,
            maxTokens,
          )
        : buildOutputWithFooter(
            cacheRes.output,
            rawTokens,
            cacheRes.isCacheHit,
          );
    output = built.output;
    sentTokens = built.sentTokens;
  }

  if (
    !(options.toolName === "diet_read_symbol" && fileHashAlreadySeen) &&
    sentTokens >= rawTokens &&
    (maxTokens === undefined || rawTokens <= maxTokens)
  ) {
    recordMetric(projectRoot, options.toolName, rawTokens, rawTokens, false, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
      isDiff: false,
      isBypassed: true,
      projectRoot,
    };
  }

  recordMetric(
    projectRoot,
    options.toolName,
    telemetryRawTokens,
    sentTokens,
    cacheRes.isCacheHit,
    cacheRes.isDiff,
  );
  return {
    output,
    rawTokens: telemetryRawTokens,
    sentTokens,
    savedTokens: telemetryRawTokens - sentTokens,
    isCacheHit: cacheRes.isCacheHit,
    isDiff: cacheRes.isDiff,
    isBypassed: false,
    projectRoot,
  };
}

/**
 * Execute diet_compress_file with small-file bypass, disk cache hit/invalidation,
 * and anti-overhead passthrough when compressed + footer >= rawTokens.
 */
export async function compressFileWithDiet(
  options: CompressFileOptions,
): Promise<ToolReadOutcome> {
  const minTokens = options.minCompressionTokens ?? MIN_COMPRESSION_TOKENS;
  const resolvedPath = validateTargetPath(options.filePath, {
    kind: "file",
    enforceCwdOnRelative: options.enforceCwdOnRelative ?? true,
  });

  const stat = fs.statSync(resolvedPath);
  const rawContent = fs.readFileSync(resolvedPath, "utf8");
  const rawTokens = estimateTokens(rawContent);
  const projectRoot = resolveProjectRoot(resolvedPath);

  if (rawTokens < minTokens) {
    recordMetric(projectRoot, "diet_compress_file", rawTokens, rawTokens, false, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
      isDiff: false,
      isBypassed: true,
      projectRoot,
    };
  }

  const cacheMode = options.queryFocus?.trim()
    ? `compress:${options.queryFocus.trim()}`
    : "compress";
  const fileMeta: FileCacheMetadata = {
    fileMtimeMs: stat.mtimeMs,
    fileSize: stat.size,
    rawHash: computeContentHash(rawContent),
  };
  const forceRefresh = options.forceRefresh ?? false;

  let cacheRes = lookupFileCache(resolvedPath, cacheMode, fileMeta, forceRefresh);
  if (!cacheRes) {
    const compressed = await compressFile(resolvedPath, options.queryFocus);
    cacheRes = checkAndUpdateCache(
      resolvedPath,
      cacheMode,
      compressed,
      forceRefresh,
      fileMeta,
      { rawContent },
    );
  }

  const { output, sentTokens } = buildOutputWithFooter(
    cacheRes.output,
    rawTokens,
    cacheRes.isCacheHit,
  );

  if (sentTokens >= rawTokens) {
    recordMetric(projectRoot, "diet_compress_file", rawTokens, rawTokens, false, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
      isDiff: false,
      isBypassed: true,
      projectRoot,
    };
  }

  recordMetric(
    projectRoot,
    "diet_compress_file",
    rawTokens,
    sentTokens,
    cacheRes.isCacheHit,
    cacheRes.isDiff,
  );
  return {
    output,
    rawTokens,
    sentTokens,
    savedTokens: rawTokens - sentTokens,
    isCacheHit: cacheRes.isCacheHit,
    isDiff: cacheRes.isDiff,
    isBypassed: false,
    projectRoot,
  };
}

interface BatchFileEntry {
  displayPath: string;
  resolvedPath?: string;
  rawTokens: number;
  text: string;
  isCacheHit: boolean;
  isDiff: boolean;
  degradable: boolean;
  detailLevel: SkeletonDetailLevel;
  errorMessage?: string;
}

function renderBatchBody(entries: BatchFileEntry[], maxTokens: number): string {
  const header = `=== BATCH SKELETON (${entries.length} file${entries.length === 1 ? "" : "s"} | max_tokens: ${maxTokens}) ===`;
  const sections = entries.map((entry) => {
    if (entry.errorMessage) {
      return `=== FILE: ${entry.displayPath} [ERROR] ===\n${entry.errorMessage}`;
    }
    const levelTag =
      entry.detailLevel > 0 ? ` [detail_level=${entry.detailLevel}]` : "";
    return `=== FILE: ${entry.displayPath}${levelTag} ===\n${entry.text}`;
  });
  return `${header}\n\n${sections.join("\n\n")}`;
}

/**
 * Extract skeletons for multiple source files in a single call while enforcing a global
 * `max_tokens` budget via progressive AST degradation (Levels 1 -> 2 -> 3) and safe truncation.
 */
export async function readBatchSkeletonsWithDiet(
  options: BatchSkeletonOptions,
): Promise<BatchSkeletonOutcome> {
  if (!Array.isArray(options.paths) || options.paths.length === 0) {
    throw new Error("paths must contain at least 1 file path");
  }

  const maxTokens = options.maxTokens ?? DEFAULT_BATCH_MAX_TOKENS;
  const forceRefresh = options.forceRefresh ?? false;
  const enforceCwd = options.enforceCwdOnRelative ?? true;

  const seenResolved = new Set<string>();
  const entries: BatchFileEntry[] = [];
  let validCount = 0;
  let firstValidPath: string | undefined;

  for (const inputPath of options.paths) {
    let resolvedPath: string;
    try {
      resolvedPath = validateTargetPath(inputPath, {
        kind: "file",
        enforceCwdOnRelative: enforceCwd,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entries.push({
        displayPath: inputPath,
        rawTokens: 0,
        text: "",
        isCacheHit: false,
        isDiff: false,
        degradable: false,
        detailLevel: 0,
        errorMessage: msg,
      });
      continue;
    }

    const dedupKey =
      process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
    if (seenResolved.has(dedupKey)) {
      continue;
    }
    seenResolved.add(dedupKey);
    validCount++;
    if (!firstValidPath) {
      firstValidPath = resolvedPath;
    }

    const stat = fs.statSync(resolvedPath);
    const rawContent = fs.readFileSync(resolvedPath, "utf8");
    const rawTokens = estimateTokens(rawContent);
    const displayPath = path.isAbsolute(inputPath)
      ? resolvedPath
      : inputPath;

    const fileMeta: FileCacheMetadata = {
      fileMtimeMs: stat.mtimeMs,
      fileSize: stat.size,
      rawHash: computeContentHash(rawContent),
    };

    let cacheRes = lookupFileCache(
      resolvedPath,
      "skeleton",
      fileMeta,
      forceRefresh,
    );
    if (!cacheRes) {
      const level0 = await extractSkeleton(resolvedPath, { detailLevel: 0 });
      let symbols = undefined;
      try {
        symbols = await extractFileSymbols(resolvedPath);
      } catch {
        symbols = undefined;
      }
      cacheRes = checkAndUpdateCache(
        resolvedPath,
        "skeleton",
        level0,
        forceRefresh,
        fileMeta,
        {
          rawContent,
          symbols,
        },
      );
    }

    entries.push({
      displayPath,
      resolvedPath,
      rawTokens,
      text: cacheRes.output,
      isCacheHit: cacheRes.isCacheHit,
      isDiff: cacheRes.isDiff,
      degradable: !cacheRes.isCacheHit && !cacheRes.isDiff,
      detailLevel: 0,
    });
  }

  if (validCount === 0) {
    const reasons = entries
      .map((e) => `${e.displayPath}: ${e.errorMessage ?? "invalid"}`)
      .join("; ");
    throw new Error(`No readable files in batch: ${reasons}`);
  }

  const totalRawTokens = entries.reduce((sum, e) => sum + e.rawTokens, 0);
  const projectRoot = resolveProjectRoot(firstValidPath!);
  const cacheHits = entries.filter((e) => e.isCacheHit).length;
  const semanticDiffs = entries.filter((e) => e.isDiff).length;
  const allCacheHits = validCount > 0 && cacheHits === validCount;
  const anyDiff = semanticDiffs > 0;

  let body = renderBatchBody(entries, maxTokens);
  let built = buildOutputWithFooter(body, totalRawTokens, allCacheHits);

  // Stage-by-stage progressive AST degradation across degradable files (largest first)
  for (const level of [1, 2, 3] as const) {
    if (built.sentTokens <= maxTokens) {
      break;
    }

    const candidates = entries
      .filter((e) => e.degradable && e.resolvedPath && e.detailLevel < level)
      .sort((a, b) => estimateTokens(b.text) - estimateTokens(a.text));

    for (const item of candidates) {
      if (built.sentTokens <= maxTokens) {
        break;
      }
      item.text = await extractSkeleton(item.resolvedPath!, {
        detailLevel: level,
      });
      item.detailLevel = level;
      body = renderBatchBody(entries, maxTokens);
      built = buildOutputWithFooter(body, totalRawTokens, allCacheHits);
    }
  }

  // Final proportional/line-boundary budget fit if even Level 3 exceeds maxTokens
  if (built.sentTokens > maxTokens) {
    const footerTokens = Math.max(
      1,
      estimateTokens(formatFooter(totalRawTokens, maxTokens, allCacheHits)),
    );
    const headerOnly = `=== BATCH SKELETON (${entries.length} file${entries.length === 1 ? "" : "s"} | max_tokens: ${maxTokens}) ===\n`;
    const headerTokens = estimateTokens(headerOnly);
    const availableForEntries = Math.max(
      12,
      maxTokens - footerTokens - headerTokens,
    );

    const perEntryMin = Math.max(
      16,
      Math.floor(availableForEntries / Math.max(1, entries.length)),
    );
    const totalEntryTokens = entries.reduce(
      (sum, e) => sum + Math.max(1, estimateTokens(e.text)),
      0,
    );

    for (const entry of entries) {
      if (entry.errorMessage) continue;
      const share = Math.max(
        perEntryMin,
        Math.floor(
          (Math.max(1, estimateTokens(entry.text)) /
            Math.max(1, totalEntryTokens)) *
            availableForEntries,
        ),
      );
      const sectionOverhead = estimateTokens(
        `=== FILE: ${entry.displayPath} [detail_level=${entry.detailLevel}] ===\n`,
      );
      const textBudget = Math.max(8, share - sectionOverhead);
      if (estimateTokens(entry.text) > textBudget) {
        entry.text = enforceTokenBudget(entry.text, textBudget);
      }
    }

    body = renderBatchBody(entries, maxTokens);
    built = fitBodyWithFooterToMaxTokens(
      body,
      totalRawTokens,
      allCacheHits,
      maxTokens,
    );
  }

  const degradedLevelsUsed = Array.from(
    new Set(
      entries
        .filter((e) => e.detailLevel > 0)
        .map((e) => e.detailLevel),
    ),
  ).sort((a, b) => a - b);

  recordMetric(
    projectRoot,
    "diet_batch_skeleton",
    totalRawTokens,
    built.sentTokens,
    allCacheHits,
    anyDiff,
  );

  return {
    output: built.output,
    rawTokens: totalRawTokens,
    sentTokens: built.sentTokens,
    savedTokens: totalRawTokens - built.sentTokens,
    fileCount: validCount,
    cacheHits,
    semanticDiffs,
    degradedLevelsUsed,
    projectRoot,
  };
}
