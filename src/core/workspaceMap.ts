import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync, getTokenDietHome, withFileLockSync } from "./fileStore.js";
import { normalizeProjectPath, resolveProjectRoot } from "./projectRoot.js";
import { isSafePropertyKey, isSensitiveSecretFile, validateTargetPath } from "./security.js";
import { estimateTokens, formatFooter, recordMetric } from "./telemetry.js";

export const DEFAULT_MAP_MAX_DEPTH = 4;
export const MAX_MAP_DEPTH = 12;
export const DEFAULT_MAP_MAX_TOKENS = 1500;
export const MIN_MAP_TOKENS = 200;
export const MAX_MAP_TOKENS = 20_000;

const MAX_SCAN_ENTRIES = 20_000;
const MAX_LINE_COUNT_FILES = 3_000;
const MAX_LINE_COUNT_BYTES = 256 * 1024;
const FOOTER_TOKEN_RESERVE = 50;
const MAX_CACHE_ENTRIES = 20;
const MAX_CACHED_DIR_MTIMES = 5_000;

export const WORKSPACE_NOISE_DIRS = new Set([
  ".git",
  "node_modules",
  "bin",
  "obj",
  "dist",
  "build",
  ".next",
  "coverage",
  ".vs",
  "target",
  "__pycache__",
  ".venv",
]);

const TEXT_ANNOTATION_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".cs",
  ".go",
  ".py",
  ".java",
  ".kt",
  ".kts",
  ".rs",
  ".rb",
  ".php",
  ".sql",
  ".md",
  ".mdx",
  ".json",
  ".yml",
  ".yaml",
  ".toml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".sh",
  ".bash",
  ".ps1",
  ".psm1",
  ".csproj",
  ".sln",
  ".fsproj",
  ".vbproj",
  ".props",
  ".targets",
  ".txt",
]);

export interface WorkspaceMapOptions {
  rootPath?: string;
  maxDepth?: number;
  maxTokens?: number;
  forceRefresh?: boolean;
  useCache?: boolean;
  recordTelemetry?: boolean;
  enforceCwdOnRelative?: boolean;
}

export interface WorkspaceMapResult {
  output: string;
  root: string;
  fileCount: number;
  dirCount: number;
  truncated: boolean;
  degradeLevel: number;
  isCacheHit: boolean;
  rawTokens: number;
  sentTokens: number;
}

interface WorkspaceMapCacheEntry {
  body: string;
  rawTokens: number;
  dirMtimes: Record<string, number>;
  gitignoreMtime: number | null;
  fileCount: number;
  dirCount: number;
  truncated: boolean;
  degradeLevel: number;
  createdAt: number;
}

const memoryMapCache = new Map<string, WorkspaceMapCacheEntry>();

interface FileEntry {
  name: string;
  annotation: string;
}

interface DirNode {
  name: string;
  relPosix: string;
  mtimeMs: number;
  dirs: DirNode[];
  files: FileEntry[];
  unexpandedDirs: number;
  unexpandedFiles: number;
}

interface CompiledRule {
  regex: RegExp;
  dirOnly: boolean;
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const next = pattern[i + 1];
    if (ch === "*" && next === "*") {
      if (pattern[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += escapeRegexChar(ch);
  }
  return out;
}

/**
 * Compile basic .gitignore rules into a predicate over relative POSIX paths.
 */
export function compileGitignore(
  content: string,
): (relPosixPath: string, isDir: boolean) => boolean {
  const rules: CompiledRule[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) {
      continue;
    }

    let pattern = trimmed.replace(/\\/g, "/");
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) {
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) {
      continue;
    }

    const hadLeadingSlash = pattern.startsWith("/");
    if (hadLeadingSlash) {
      pattern = pattern.slice(1);
    }
    if (!pattern) {
      continue;
    }

    const anchored = hadLeadingSlash || pattern.includes("/");
    const src = globToRegexSource(pattern);

    const regex = anchored
      ? new RegExp(`^${src}(?:/.*)?$`)
      : new RegExp(`(?:^|/)${src}(?:/.*)?$`);

    rules.push({ regex, dirOnly });
  }

  return (relPosixPath: string, isDir: boolean): boolean => {
    const normalized = relPosixPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized) {
      return false;
    }
    for (const rule of rules) {
      if (rule.dirOnly) {
        if (isDir && rule.regex.test(normalized)) {
          return true;
        }
        // Also match files inside an ignored directory
        const lastSlash = normalized.lastIndexOf("/");
        if (lastSlash > 0 && rule.regex.test(normalized.slice(0, lastSlash))) {
          return true;
        }
        continue;
      }
      if (rule.regex.test(normalized)) {
        return true;
      }
    }
    return false;
  };
}

function clampDepth(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAP_MAX_DEPTH;
  }
  return Math.min(MAX_MAP_DEPTH, Math.max(1, Math.floor(value)));
}

function clampMaxTokens(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAP_MAX_TOKENS;
  }
  return Math.min(MAX_MAP_TOKENS, Math.max(MIN_MAP_TOKENS, Math.floor(value)));
}

function countLinesFast(filePath: string): number {
  const buf = fs.readFileSync(filePath);
  if (buf.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) {
      lines += 1;
    }
  }
  return lines;
}

function formatSizeKB(bytes: number): string {
  if (bytes < 1024) {
    return "<1KB";
  }
  return `${Math.round(bytes / 1024)}KB`;
}

function annotateFile(
  fullPath: string,
  name: string,
  lineCountBudget: { remaining: number },
): string {
  try {
    const stat = fs.statSync(fullPath);
    const ext = path.extname(name).toLowerCase();
    if (
      lineCountBudget.remaining > 0 &&
      stat.size <= MAX_LINE_COUNT_BYTES &&
      TEXT_ANNOTATION_EXTS.has(ext)
    ) {
      lineCountBudget.remaining -= 1;
      const lines = countLinesFast(fullPath);
      return `${lines}L`;
    }
    return formatSizeKB(stat.size);
  } catch {
    return "?";
  }
}

function sortDirents(entries: fs.Dirent[]): fs.Dirent[] {
  return [...entries].sort((a, b) => a.name.localeCompare(b.name));
}

interface ScanState {
  scannedEntries: number;
  fileCount: number;
  dirCount: number;
  lineCountBudget: { remaining: number };
  dirMtimes: Record<string, number>;
  isIgnored: (relPosix: string, isDir: boolean) => boolean;
}

function scanDir(
  absDir: string,
  name: string,
  relPosix: string,
  depth: number,
  maxDepth: number,
  state: ScanState,
): DirNode {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(absDir).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  const dirKey = relPosix || ".";
  if (Object.keys(state.dirMtimes).length <= MAX_CACHED_DIR_MTIMES) {
    state.dirMtimes[dirKey] = mtimeMs;
  }

  const node: DirNode = {
    name,
    relPosix,
    mtimeMs,
    dirs: [],
    files: [],
    unexpandedDirs: 0,
    unexpandedFiles: 0,
  };

  let rawEntries: fs.Dirent[];
  try {
    rawEntries = sortDirents(fs.readdirSync(absDir, { withFileTypes: true }));
  } catch {
    return node;
  }

  for (const entry of rawEntries) {
    if (state.scannedEntries >= MAX_SCAN_ENTRIES) {
      break;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }

    const childRel = relPosix ? `${relPosix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      if (WORKSPACE_NOISE_DIRS.has(entry.name)) {
        continue;
      }
      if (state.isIgnored(childRel, true)) {
        continue;
      }
      state.scannedEntries += 1;
      state.dirCount += 1;

      if (depth >= maxDepth) {
        node.unexpandedDirs += 1;
      } else {
        const childAbs = path.join(absDir, entry.name);
        node.dirs.push(scanDir(childAbs, entry.name, childRel, depth + 1, maxDepth, state));
      }
      continue;
    }

    if (entry.isFile()) {
      if (isSensitiveSecretFile(entry.name) || isSensitiveSecretFile(childRel)) {
        continue;
      }
      if (state.isIgnored(childRel, false)) {
        continue;
      }
      state.scannedEntries += 1;
      state.fileCount += 1;

      if (depth >= maxDepth) {
        node.unexpandedFiles += 1;
      } else {
        const annotation = annotateFile(
          path.join(absDir, entry.name),
          entry.name,
          state.lineCountBudget,
        );
        node.files.push({ name: entry.name, annotation });
      }
    }
  }

  return node;
}

function countSubtreeFiles(node: DirNode): number {
  let total = node.files.length + node.unexpandedFiles;
  for (const child of node.dirs) {
    total += countSubtreeFiles(child);
  }
  return total;
}

interface RenderProfile {
  maxFilesPerDir: number;
  maxDirsPerDir: number;
  renderDepth: number;
}

function renderTree(
  root: DirNode,
  totalDirs: number,
  totalFiles: number,
  profile: RenderProfile,
): string {
  const lines: string[] = [`${root.name}/ (${totalDirs} dirs, ${totalFiles} files)`];

  const renderChildren = (node: DirNode, indent: string, depth: number) => {
    const visibleDirs = node.dirs.slice(0, profile.maxDirsPerDir);
    const hiddenDirs = node.dirs.length - visibleDirs.length + node.unexpandedDirs;

    for (const dir of visibleDirs) {
      if (depth >= profile.renderDepth) {
        const subFiles = countSubtreeFiles(dir);
        lines.push(`${indent}${dir.name}/ (+${subFiles} files)`);
      } else {
        const collapsedSuffix =
          profile.maxFilesPerDir === 0 && dir.files.length > 0
            ? ` (+${dir.files.length} files)`
            : "";
        lines.push(`${indent}${dir.name}/${collapsedSuffix}`);
        renderChildren(dir, `${indent}  `, depth + 1);
      }
    }

    if (hiddenDirs > 0) {
      lines.push(`${indent}... +${hiddenDirs} dirs`);
    }

    if (profile.maxFilesPerDir > 0) {
      const visibleFiles = node.files.slice(0, profile.maxFilesPerDir);
      const hiddenFiles = node.files.length - visibleFiles.length + node.unexpandedFiles;
      for (const file of visibleFiles) {
        lines.push(`${indent}${file.name} ${file.annotation}`);
      }
      if (hiddenFiles > 0) {
        lines.push(`${indent}... +${hiddenFiles} files`);
      }
    } else if (node.unexpandedFiles > 0) {
      lines.push(`${indent}... +${node.unexpandedFiles} files`);
    }
  };

  renderChildren(root, "  ", 0);
  return lines.join("\n");
}

function renderWithinBudget(
  root: DirNode,
  dirCount: number,
  fileCount: number,
  maxDepth: number,
  bodyBudget: number,
): { body: string; truncated: boolean; degradeLevel: number } {
  const profiles: RenderProfile[] = [
    { maxFilesPerDir: 25, maxDirsPerDir: 25, renderDepth: maxDepth },
    { maxFilesPerDir: 10, maxDirsPerDir: 20, renderDepth: maxDepth },
    { maxFilesPerDir: 4, maxDirsPerDir: 15, renderDepth: Math.max(1, maxDepth - 1) },
    { maxFilesPerDir: 0, maxDirsPerDir: 10, renderDepth: Math.max(1, maxDepth - 2) },
  ];

  let lastRendered = "";
  for (let level = 0; level < profiles.length; level++) {
    const rendered = renderTree(root, dirCount, fileCount, profiles[level]);
    lastRendered = rendered;
    if (estimateTokens(rendered) <= bodyBudget) {
      return {
        body: rendered,
        truncated: level > 0,
        degradeLevel: level,
      };
    }
  }

  // Level 4: hard line truncation to stay strictly under token budget
  const lines = lastRendered.split("\n");
  const marker = "... [truncated to fit maxTokens]";
  const kept: string[] = [];
  for (const line of lines) {
    const candidate = [...kept, line, marker].join("\n");
    if (kept.length > 0 && estimateTokens(candidate) > bodyBudget) {
      break;
    }
    kept.push(line);
  }
  kept.push(marker);

  return {
    body: kept.join("\n"),
    truncated: true,
    degradeLevel: 4,
  };
}

function getCacheFilePath(): string {
  return path.join(getTokenDietHome(), "workspace-map-cache.json");
}

function loadDiskMapCache(): Record<string, WorkspaceMapCacheEntry> {
  const cachePath = getCacheFilePath();
  if (!fs.existsSync(cachePath)) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, WorkspaceMapCacheEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isSafePropertyKey(k) || !v || typeof v !== "object" || Array.isArray(v)) {
        continue;
      }
      const entry = v as Partial<WorkspaceMapCacheEntry>;
      if (
        typeof entry.body === "string" &&
        typeof entry.rawTokens === "number" &&
        entry.dirMtimes &&
        typeof entry.dirMtimes === "object"
      ) {
        clean[k] = entry as WorkspaceMapCacheEntry;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function saveDiskMapCacheEntry(cacheKey: string, entry: WorkspaceMapCacheEntry): void {
  if (!isSafePropertyKey(cacheKey)) {
    return;
  }
  const cachePath = getCacheFilePath();
  withFileLockSync(cachePath, () => {
    const store = loadDiskMapCache();
    delete store[cacheKey];
    store[cacheKey] = entry;

    const keys = Object.keys(store);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => (store[a].createdAt ?? 0) - (store[b].createdAt ?? 0));
      for (const oldest of keys.slice(0, keys.length - MAX_CACHE_ENTRIES)) {
        delete store[oldest];
      }
    }

    atomicWriteFileSync(cachePath, JSON.stringify(store));
  });
}

function setMemoryCacheEntry(cacheKey: string, entry: WorkspaceMapCacheEntry): void {
  memoryMapCache.delete(cacheKey);
  memoryMapCache.set(cacheKey, entry);
  while (memoryMapCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = memoryMapCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    memoryMapCache.delete(oldestKey);
  }
}

function getGitignoreMtime(gitignorePath: string): number | null {
  try {
    if (fs.existsSync(gitignorePath) && !fs.lstatSync(gitignorePath).isSymbolicLink()) {
      return fs.statSync(gitignorePath).mtimeMs;
    }
  } catch {
    // Ignore stat errors
  }
  return null;
}

function isCacheEntryValid(
  resolvedRoot: string,
  gitignorePath: string,
  entry: WorkspaceMapCacheEntry,
): boolean {
  if (getGitignoreMtime(gitignorePath) !== entry.gitignoreMtime) {
    return false;
  }

  for (const [relDir, expectedMtime] of Object.entries(entry.dirMtimes)) {
    const absDir = relDir === "." ? resolvedRoot : path.join(resolvedRoot, relDir);
    try {
      if (fs.statSync(absDir).mtimeMs !== expectedMtime) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Estimate raw token count of an unfiltered recursive directory listing at the same depth.
 * Only sums path lengths; never exposes ignored or sensitive filenames.
 */
function estimateRawListingTokens(absRoot: string, maxDepth: number): number {
  let chars = 0;
  let count = 0;

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (count >= MAX_SCAN_ENTRIES) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (count >= MAX_SCAN_ENTRIES) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      chars += relPath.length + (entry.isDirectory() ? 2 : 1);
      count += 1;

      if (entry.isDirectory() && depth < maxDepth) {
        walk(path.join(dir, entry.name), relPath, depth + 1);
      }
    }
  };

  walk(absRoot, "", 0);
  return Math.ceil(chars / 4);
}

/**
 * Scan a workspace directory and build a compact, security-filtered project tree
 * within the specified depth and token budget, with mtime caching and telemetry.
 */
export function buildWorkspaceMap(options: WorkspaceMapOptions = {}): WorkspaceMapResult {
  const maxDepth = clampDepth(options.maxDepth);
  const maxTokens = clampMaxTokens(options.maxTokens);
  const forceRefresh = options.forceRefresh ?? false;
  const useCache = options.useCache ?? true;
  const shouldRecordTelemetry = options.recordTelemetry ?? true;
  const enforceCwdOnRelative = options.enforceCwdOnRelative ?? true;

  const targetInput = options.rootPath?.trim() ? options.rootPath.trim() : process.cwd();
  const resolvedRoot = validateTargetPath(targetInput, {
    kind: "dir",
    enforceCwdOnRelative,
  });

  const gitignorePath = path.join(resolvedRoot, ".gitignore");
  const cacheKey = `${normalizeProjectPath(resolvedRoot)}|${maxDepth}|${maxTokens}`;
  const projectRoot = resolveProjectRoot(resolvedRoot);

  if (useCache && !forceRefresh) {
    let cached = memoryMapCache.get(cacheKey);
    if (!cached) {
      const diskCache = loadDiskMapCache();
      if (Object.hasOwn(diskCache, cacheKey)) {
        cached = diskCache[cacheKey];
        setMemoryCacheEntry(cacheKey, cached);
      }
    }

    if (cached && isCacheEntryValid(resolvedRoot, gitignorePath, cached)) {
      const hitBody = `[WORKSPACE MAP - CACHE HIT]\n${cached.body}`;
      const sentTokens = estimateTokens(hitBody);
      const rawTokens = Math.max(cached.rawTokens, sentTokens);
      if (shouldRecordTelemetry) {
        recordMetric(projectRoot, "diet_workspace_map", rawTokens, sentTokens, true);
      }
      return {
        output: hitBody + formatFooter(rawTokens, sentTokens, true),
        root: resolvedRoot,
        fileCount: cached.fileCount,
        dirCount: cached.dirCount,
        truncated: cached.truncated,
        degradeLevel: cached.degradeLevel,
        isCacheHit: true,
        rawTokens,
        sentTokens,
      };
    }
  }

  let isIgnored: (relPosix: string, isDir: boolean) => boolean = () => false;
  const gitignoreMtime = getGitignoreMtime(gitignorePath);
  if (gitignoreMtime !== null) {
    try {
      isIgnored = compileGitignore(fs.readFileSync(gitignorePath, "utf8"));
    } catch {
      // Ignore unreadable .gitignore
    }
  }

  const state: ScanState = {
    scannedEntries: 0,
    fileCount: 0,
    dirCount: 0,
    lineCountBudget: { remaining: MAX_LINE_COUNT_FILES },
    dirMtimes: {},
    isIgnored,
  };

  const rootName = path.basename(resolvedRoot) || resolvedRoot;
  const tree = scanDir(resolvedRoot, rootName, "", 0, maxDepth, state);

  const bodyBudget = Math.max(80, maxTokens - FOOTER_TOKEN_RESERVE);
  const rendered = renderWithinBudget(
    tree,
    state.dirCount,
    state.fileCount,
    maxDepth,
    bodyBudget,
  );

  const rawListingTokens = estimateRawListingTokens(resolvedRoot, maxDepth);
  const sentTokens = estimateTokens(rendered.body);
  const rawTokens = Math.max(rawListingTokens, sentTokens);

  if (useCache && Object.keys(state.dirMtimes).length <= MAX_CACHED_DIR_MTIMES) {
    const entry: WorkspaceMapCacheEntry = {
      body: rendered.body,
      rawTokens,
      dirMtimes: state.dirMtimes,
      gitignoreMtime,
      fileCount: state.fileCount,
      dirCount: state.dirCount,
      truncated: rendered.truncated,
      degradeLevel: rendered.degradeLevel,
      createdAt: Date.now(),
    };
    setMemoryCacheEntry(cacheKey, entry);
    saveDiskMapCacheEntry(cacheKey, entry);
  }

  if (shouldRecordTelemetry) {
    recordMetric(projectRoot, "diet_workspace_map", rawTokens, sentTokens, false);
  }

  return {
    output: rendered.body + formatFooter(rawTokens, sentTokens, false),
    root: resolvedRoot,
    fileCount: state.fileCount,
    dirCount: state.dirCount,
    truncated: rendered.truncated,
    degradeLevel: rendered.degradeLevel,
    isCacheHit: false,
    rawTokens,
    sentTokens,
  };
}
