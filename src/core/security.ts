import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const MAX_READ_BYTES = 5 * 1024 * 1024; // 5 MiB

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_ENV_SUFFIXES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.schema",
]);

const SENSITIVE_EXACT_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  ".git-credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "shadow",
  "passwd",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
]);

const ROOT_MARKERS = [".agent-memory.json", ".git", "package.json"] as const;

export function isSafePropertyKey(key: string): boolean {
  return !UNSAFE_OBJECT_KEYS.has(key);
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isWithinDirectory(candidatePath: string, parentDir: string): boolean {
  const normCandidate = normalizeForCompare(candidatePath);
  const normParent = normalizeForCompare(parentDir);
  if (normCandidate === normParent) {
    return true;
  }
  const withSep = normParent.endsWith(path.sep) ? normParent : `${normParent}${path.sep}`;
  return normCandidate.startsWith(withSep);
}

export function isFilesystemRoot(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  return normalizeForCompare(resolved) === normalizeForCompare(parsed.root);
}

function getBlockedSystemPrefixes(): string[] {
  const home = os.homedir();
  const prefixes: string[] = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
    path.join(home, ".kube"),
    path.join(home, ".docker"),
    path.join(home, ".azure"),
    path.join(home, ".token-diet"),
  ];

  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const programData = process.env.ProgramData || "C:\\ProgramData";
    prefixes.push(sysRoot, programFiles, programFilesX86, programData);
  } else {
    prefixes.push("/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/var/run", "/private/etc");
  }

  return prefixes;
}

function isBlockedSystemPath(targetPath: string): boolean {
  for (const prefix of getBlockedSystemPrefixes()) {
    if (isWithinDirectory(targetPath, prefix)) {
      return true;
    }
  }
  return false;
}

export function isSensitiveSecretFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(base);

  if (ALLOWED_ENV_SUFFIXES.has(base)) {
    return false;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (SENSITIVE_EXACT_NAMES.has(base)) {
    return true;
  }
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  if (
    base.startsWith("id_rsa.") ||
    base.startsWith("id_dsa.") ||
    base.startsWith("id_ecdsa.") ||
    base.startsWith("id_ed25519.")
  ) {
    return true;
  }
  if (
    (base.includes("secret") || base.includes("credential")) &&
    (ext === ".json" || ext === ".yaml" || ext === ".yml" || ext === ".toml" || ext === ".ini")
  ) {
    return true;
  }

  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalized.endsWith("/.git/config") || normalized.endsWith("/.git/credentials")) {
    return true;
  }

  return false;
}

function resolveNearestExistingRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let cursor = resolved;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realExisting = fs.realpathSync(cursor);
  return tailSegments.length > 0 ? path.join(realExisting, ...tailSegments) : realExisting;
}

function findEnclosingProjectDir(resolvedPath: string): string {
  let current = fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory()
    ? resolvedPath
    : path.dirname(resolvedPath);

  while (true) {
    for (const marker of ROOT_MARKERS) {
      if (fs.existsSync(path.join(current, marker))) {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return path.dirname(resolvedPath);
}

function assertNotBinaryFile(filePath: string): void {
  const fd = fs.openSync(filePath, "r");
  try {
    const probe = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (probe[i] === 0) {
        throw new Error(`Refusing to read binary file: ${filePath}`);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export interface ValidatePathOptions {
  kind: "file" | "dir";
  allowMissingDir?: boolean;
  enforceCwdOnRelative?: boolean;
  maxBytes?: number;
}

export function validateTargetPath(inputPath: string, options: ValidatePathOptions): string {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new Error("Path must be a non-empty string");
  }
  if (inputPath.includes("\0")) {
    throw new Error("Path contains invalid null byte");
  }

  const resolved = path.resolve(inputPath);
  const cwd = path.resolve(process.cwd());
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : cwd;

  if (options.enforceCwdOnRelative && !path.isAbsolute(inputPath)) {
    if (!isWithinDirectory(resolved, cwd)) {
      throw new Error(`Path traversal outside working directory is blocked: ${inputPath}`);
    }
  }

  const realTarget = resolveNearestExistingRealPath(resolved);

  if (options.enforceCwdOnRelative && !path.isAbsolute(inputPath)) {
    if (!isWithinDirectory(realTarget, realCwd)) {
      throw new Error(`Symlink or traversal outside working directory is blocked: ${inputPath}`);
    }
  }

  if (isFilesystemRoot(resolved) || isFilesystemRoot(realTarget)) {
    throw new Error(`Access to filesystem root is blocked: ${resolved}`);
  }

  if (isBlockedSystemPath(resolved) || isBlockedSystemPath(realTarget)) {
    throw new Error(`Access to protected system directory is blocked: ${resolved}`);
  }

  // Detect symlink/junction escaping its project boundary or working directory
  if (normalizeForCompare(resolved) !== normalizeForCompare(realTarget)) {
    const logicalBoundary = findEnclosingProjectDir(resolved);
    const realBoundary = fs.existsSync(logicalBoundary)
      ? fs.realpathSync(logicalBoundary)
      : logicalBoundary;
    const withinProject = isWithinDirectory(realTarget, realBoundary);
    const withinCwd = isWithinDirectory(realTarget, realCwd);
    if (!withinProject && !withinCwd) {
      throw new Error(`Symlink/junction escaping project boundary is blocked: ${inputPath}`);
    }
  }

  if (options.kind === "file") {
    if (isSensitiveSecretFile(resolved) || isSensitiveSecretFile(realTarget)) {
      throw new Error(`Access to sensitive secret/credential file is blocked: ${path.basename(resolved)}`);
    }
    if (!fs.existsSync(realTarget)) {
      throw new Error(`File not found: ${resolved}`);
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      throw new Error(`Expected a file but found directory: ${resolved}`);
    }
    const maxBytes = options.maxBytes ?? MAX_READ_BYTES;
    if (stat.size > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size (${stat.size} bytes > ${maxBytes} bytes): ${resolved}`
      );
    }
    if (stat.size > 0) {
      assertNotBinaryFile(realTarget);
    }
    return realTarget;
  }

  // kind === "dir"
  if (fs.existsSync(realTarget)) {
    const stat = fs.statSync(realTarget);
    if (!stat.isDirectory()) {
      throw new Error(`Expected a directory but found file: ${resolved}`);
    }
  } else if (!options.allowMissingDir) {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }

  return realTarget;
}

export function validateShellCommand(command: string): void {
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new Error("Command must be a non-empty string");
  }
  if (command.includes("\0") || command.includes("\n") || command.includes("\r")) {
    throw new Error("Command injection rejected: control characters or newlines are not allowed");
  }

  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (ch === "\\" && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (inDouble) {
      // Subshell expansion works inside double quotes on POSIX shells
      if (ch === "`" || (ch === "$" && next === "(")) {
        throw new Error("Command injection rejected: subshell substitution is not allowed");
      }
      continue;
    }

    if (inSingle) {
      continue;
    }

    // Outside quotes: block chaining, piping, redirection, and subshells
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "`" ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      (ch === "$" && (next === "(" || next === "{"))
    ) {
      throw new Error(`Command injection rejected: shell metacharacter '${ch}' is not allowed outside quotes`);
    }
  }

  if (inSingle || inDouble) {
    throw new Error("Invalid command: unclosed quote");
  }
}
