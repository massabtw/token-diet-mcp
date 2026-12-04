import * as fs from "node:fs";
import { resolveProjectRoot } from "./projectRoot.js";
import { validateTargetPath } from "./security.js";
import { compressFile } from "./semanticCompressor.js";
import {
  checkAndUpdateCache,
  computeContentHash,
  lookupFileCache,
  type FileCacheMetadata,
} from "./sessionCache.js";
import { estimateTokens, formatFooter, recordMetric } from "./telemetry.js";

export const MIN_COMPRESSION_TOKENS = 150;

export interface ToolReadOutcome {
  output: string;
  rawTokens: number;
  sentTokens: number;
  savedTokens: number;
  isCacheHit: boolean;
  isBypassed: boolean;
  projectRoot: string;
}

export interface ReadCodeOptions {
  toolName: "diet_read_skeleton" | "diet_read_symbol";
  filePath: string;
  symbolOrMode: string;
  forceRefresh?: boolean;
  extractor: (resolvedPath: string) => string;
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

/**
 * Execute diet_read_skeleton / diet_read_symbol with:
 * 1. Small-file passthrough bypass (< MIN_COMPRESSION_TOKENS).
 * 2. Disk-persisted cache lookup by filePath + rawHash/mtime/size.
 * 3. Anti-overhead passthrough if final output (including footer) >= rawTokens.
 */
export function readCodeWithDiet(options: ReadCodeOptions): ToolReadOutcome {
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
    if (options.toolName === "diet_read_symbol") {
      options.extractor(resolvedPath);
    }
    recordMetric(projectRoot, options.toolName, rawTokens, rawTokens, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
      isBypassed: true,
      projectRoot,
    };
  }

  const fileMeta: FileCacheMetadata = {
    fileMtimeMs: stat.mtimeMs,
    fileSize: stat.size,
    rawHash: computeContentHash(rawContent),
  };
  const forceRefresh = options.forceRefresh ?? false;

  let cacheRes = lookupFileCache(
    resolvedPath,
    options.symbolOrMode,
    fileMeta,
    forceRefresh,
  );
  if (!cacheRes) {
    const extracted = options.extractor(resolvedPath);
    cacheRes = checkAndUpdateCache(
      resolvedPath,
      options.symbolOrMode,
      extracted,
      forceRefresh,
      fileMeta,
    );
  }

  const { output, sentTokens } = buildOutputWithFooter(
    cacheRes.output,
    rawTokens,
    cacheRes.isCacheHit,
  );

  if (sentTokens >= rawTokens) {
    recordMetric(projectRoot, options.toolName, rawTokens, rawTokens, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
      isBypassed: true,
      projectRoot,
    };
  }

  recordMetric(
    projectRoot,
    options.toolName,
    rawTokens,
    sentTokens,
    cacheRes.isCacheHit,
  );
  return {
    output,
    rawTokens,
    sentTokens,
    savedTokens: rawTokens - sentTokens,
    isCacheHit: cacheRes.isCacheHit,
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
    recordMetric(projectRoot, "diet_compress_file", rawTokens, rawTokens, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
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
    );
  }

  const { output, sentTokens } = buildOutputWithFooter(
    cacheRes.output,
    rawTokens,
    cacheRes.isCacheHit,
  );

  if (sentTokens >= rawTokens) {
    recordMetric(projectRoot, "diet_compress_file", rawTokens, rawTokens, false);
    return {
      output: rawContent,
      rawTokens,
      sentTokens: rawTokens,
      savedTokens: 0,
      isCacheHit: false,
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
  );
  return {
    output,
    rawTokens,
    sentTokens,
    savedTokens: rawTokens - sentTokens,
    isCacheHit: cacheRes.isCacheHit,
    isBypassed: false,
    projectRoot,
  };
}
