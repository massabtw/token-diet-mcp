import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const WIN_DRIVE_RE = /^([a-zA-Z]):(?:[\\/](.*))?$/;
const WSL_MNT_RE = /^\/mnt\/([a-zA-Z])(?:[\\/](.*))?$/;

/**
 * Normalize a project or file path across Windows (`C:\...`) and WSL (`/mnt/c/...`)
 * into a single canonical representation with forward slashes and no trailing slash.
 */
export function normalizeProjectPath(inputPath?: string): string {
  const trimmed = (inputPath ?? "").trim();
  const target = trimmed.length > 0 ? trimmed : process.cwd();

  if (process.platform === "win32") {
    const wslMatch = WSL_MNT_RE.exec(target);
    let unified: string;
    if (wslMatch) {
      const drive = wslMatch[1].toUpperCase();
      const rest = (wslMatch[2] ?? "").replace(/\\/g, "/");
      unified = path.posix.normalize(`${drive}:/${rest}`);
    } else {
      const resolved = path.resolve(target).replace(/\\/g, "/");
      const driveFixed = resolved.replace(/^([a-zA-Z]):/, (_, d: string) => `${d.toUpperCase()}:`);
      unified = path.posix.normalize(driveFixed);
    }
    if (/^[A-Z]:\/$/.test(unified)) {
      return unified;
    }
    return unified.replace(/\/+$/, "");
  }

  const winMatch = WIN_DRIVE_RE.exec(target);
  if (winMatch) {
    const drive = winMatch[1].toLowerCase();
    const rest = (winMatch[2] ?? "").replace(/\\/g, "/");
    const unified = path.posix.normalize(`/mnt/${drive}/${rest}`);
    return unified === "/" ? unified : unified.replace(/\/+$/, "");
  }

  const wslMatch = WSL_MNT_RE.exec(target);
  if (wslMatch) {
    const drive = wslMatch[1].toLowerCase();
    const rest = (wslMatch[2] ?? "").replace(/\\/g, "/");
    const unified = path.posix.normalize(`/mnt/${drive}/${rest}`);
    return unified === "/" ? unified : unified.replace(/\/+$/, "");
  }

  const resolved = path.resolve(target.replace(/\\/g, "/")).replace(/\\/g, "/");
  return resolved === "/" ? resolved : resolved.replace(/\/+$/, "");
}

function toOsPath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    return path.resolve(process.cwd());
  }

  if (process.platform === "win32") {
    const wslMatch = WSL_MNT_RE.exec(trimmed);
    if (wslMatch) {
      const drive = wslMatch[1].toUpperCase();
      const rest = (wslMatch[2] ?? "").replace(/\//g, "\\");
      return path.resolve(`${drive}:\\${rest}`);
    }
    return path.resolve(trimmed);
  }

  const winMatch = WIN_DRIVE_RE.exec(trimmed);
  if (winMatch) {
    const drive = winMatch[1].toLowerCase();
    const rest = (winMatch[2] ?? "").replace(/\\/g, "/");
    return path.posix.normalize(`/mnt/${drive}/${rest}`);
  }

  return path.resolve(trimmed.replace(/\\/g, "/"));
}

/**
 * Resolve the canonical project root for any file or directory path:
 * 1. Nearest ancestor containing `.git` (directory or worktree file).
 * 2. Fallback: outermost/workspace-root `package.json` (stopping before `os.homedir()`).
 * 3. Fallback: normalized starting directory.
 */
export function resolveProjectRoot(targetPath?: string): string {
  const raw = (targetPath ?? "").trim();
  let osPath = toOsPath(raw.length > 0 ? raw : process.cwd());

  let startDir = osPath;
  if (fs.existsSync(osPath)) {
    try {
      osPath = fs.realpathSync(osPath);
    } catch {
      // Ignore realpath failure and keep osPath
    }
    try {
      startDir = fs.statSync(osPath).isDirectory() ? osPath : path.dirname(osPath);
    } catch {
      startDir = osPath;
    }
  }

  // Pass 1: Nearest .git ancestor
  let current = startDir;
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return normalizeProjectPath(current);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  // Pass 2: Outermost package.json (avoid matching a stray package.json in homedir)
  const normHome = normalizeProjectPath(os.homedir());
  const normStart = normalizeProjectPath(startDir);
  let outermostPkgRoot: string | undefined;
  current = startDir;
  while (true) {
    if (normalizeProjectPath(current) === normHome && normStart !== normHome) {
      break;
    }
    if (fs.existsSync(path.join(current, "package.json"))) {
      outermostPkgRoot = current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  if (outermostPkgRoot) {
    return normalizeProjectPath(outermostPkgRoot);
  }

  // Pass 3: Starting directory
  return normalizeProjectPath(startDir);
}
