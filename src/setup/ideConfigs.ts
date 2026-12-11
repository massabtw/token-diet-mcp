import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { atomicWriteFileSync } from "../core/fileStore.js";

export type IdeTarget =
  | "antigravity"
  | "claude"
  | "cursor"
  | "windsurf"
  | "codex";

export const ALL_IDE_TARGETS: readonly IdeTarget[] = [
  "antigravity",
  "claude",
  "cursor",
  "windsurf",
  "codex",
] as const;

export interface IdeDescriptor {
  id: IdeTarget;
  label: string;
  format: "json" | "toml";
  supportsAutoApprove: boolean;
  configPath(homeDir: string): string;
  detectPaths(homeDir: string): string[];
}

export interface DetectedIde {
  descriptor: IdeDescriptor;
  detected: boolean;
  configPath: string;
  configExists: boolean;
}

export interface TomlServerEntry {
  command: string;
  args: string[];
}

const DESCRIPTORS: readonly IdeDescriptor[] = [
  {
    id: "antigravity",
    label: "Antigravity",
    format: "json",
    supportsAutoApprove: true,
    configPath: (home) => path.join(home, ".gemini", "config", "mcp_config.json"),
    detectPaths: (home) => [
      path.join(home, ".gemini", "config", "mcp_config.json"),
      path.join(home, ".gemini"),
    ],
  },
  {
    id: "claude",
    label: "Claude Code",
    format: "json",
    supportsAutoApprove: false,
    configPath: (home) => path.join(home, ".claude.json"),
    detectPaths: (home) => [
      path.join(home, ".claude.json"),
      path.join(home, ".claude"),
    ],
  },
  {
    id: "cursor",
    label: "Cursor",
    format: "json",
    supportsAutoApprove: true,
    configPath: (home) => path.join(home, ".cursor", "mcp.json"),
    detectPaths: (home) => [
      path.join(home, ".cursor", "mcp.json"),
      path.join(home, ".cursor"),
    ],
  },
  {
    id: "windsurf",
    label: "Windsurf",
    format: "json",
    supportsAutoApprove: true,
    configPath: (home) =>
      path.join(home, ".codeium", "windsurf", "mcp_config.json"),
    detectPaths: (home) => [
      path.join(home, ".codeium", "windsurf", "mcp_config.json"),
      path.join(home, ".codeium", "windsurf"),
    ],
  },
  {
    id: "codex",
    label: "Codex",
    format: "toml",
    supportsAutoApprove: false,
    configPath: (home) => path.join(home, ".codex", "config.toml"),
    detectPaths: (home) => [path.join(home, ".codex", "config.toml")],
  },
];

export function getIdeDescriptors(): readonly IdeDescriptor[] {
  return DESCRIPTORS;
}

export function detectIdes(homeDir = os.homedir()): DetectedIde[] {
  return DESCRIPTORS.map((descriptor) => {
    const configPath = descriptor.configPath(homeDir);
    const configExists = fs.existsSync(configPath);
    const detected =
      configExists ||
      descriptor.detectPaths(homeDir).some((candidate) => fs.existsSync(candidate));
    return {
      descriptor,
      detected,
      configPath,
      configExists,
    };
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Safely parse an existing JSON config file. Throws on malformed JSON or non-object root
 * so caller never overwrites corrupted user configuration.
 */
export function readJsonConfig(configPath: string): Record<string, unknown> {
  if (!fs.existsSync(configPath)) {
    return {};
  }
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (raw.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${configPath}: ${msg}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected top-level JSON object in ${configPath}`);
  }
  return { ...parsed };
}

export function serializeJson(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function tomlEscapeString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function parseTomlHeader(line: string): string | null {
  const match = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
  if (!match) {
    return null;
  }
  return match[1].trim();
}

function isTargetTomlSection(header: string, serverName: string): boolean {
  const normalized = header.replace(/["']/g, "").trim();
  const prefix = `mcp_servers.${serverName}`;
  return normalized === prefix || normalized.startsWith(`${prefix}.`);
}

function formatTomlServerBlock(
  serverName: string,
  entry: TomlServerEntry,
  eol: string,
): string[] {
  const argsLiteral = entry.args
    .map((arg) => `"${tomlEscapeString(arg)}"`)
    .join(", ");
  return [
    `[mcp_servers.${serverName}]`,
    `command = "${tomlEscapeString(entry.command)}"`,
    `args = [${argsLiteral}]`,
  ];
}

function splitTomlBlocks(
  text: string,
  serverName: string,
): { keptLines: string[]; removedLines: string[]; eol: string } {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);

  const keptLines: string[] = [];
  const removedLines: string[] = [];
  let skippingTarget = false;

  for (const line of lines) {
    const header = parseTomlHeader(line);
    if (header !== null) {
      skippingTarget = isTargetTomlSection(header, serverName);
    }
    if (skippingTarget) {
      removedLines.push(line);
    } else {
      keptLines.push(line);
    }
  }

  return { keptLines, removedLines, eol };
}

export function extractTomlServerBlock(
  text: string,
  serverName: string,
): string | null {
  const { removedLines, eol } = splitTomlBlocks(text, serverName);
  const trimmed = removedLines.join(eol).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function renderTomlServerBlock(
  serverName: string,
  entry: TomlServerEntry,
  eol = "\n",
): string {
  return formatTomlServerBlock(serverName, entry, eol).join(eol);
}

/**
 * Remove only `[mcp_servers.<serverName>]` (and subtables) from a TOML file,
 * leaving all other keys and tables untouched.
 */
export function removeTomlServer(text: string, serverName: string): string {
  const { keptLines, removedLines, eol } = splitTomlBlocks(text, serverName);
  if (removedLines.length === 0) {
    return text;
  }

  while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === "") {
    keptLines.pop();
  }
  if (keptLines.length === 0) {
    return "";
  }
  return `${keptLines.join(eol)}${eol}`;
}

/**
 * Upsert `[mcp_servers.<serverName>]` in a TOML file without touching other tables.
 */
export function upsertTomlServer(
  text: string,
  serverName: string,
  entry: TomlServerEntry,
): string {
  const { keptLines, removedLines, eol } = splitTomlBlocks(text, serverName);
  const targetLines = formatTomlServerBlock(serverName, entry, eol);

  // If existing section already matches byte-for-byte, preserve exact file layout
  const existingTrimmed = removedLines.join(eol).trim();
  const targetTrimmed = targetLines.join(eol).trim();
  if (existingTrimmed === targetTrimmed) {
    return text;
  }

  while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === "") {
    keptLines.pop();
  }

  const outLines =
    keptLines.length > 0 ? [...keptLines, "", ...targetLines] : [...targetLines];
  return `${outLines.join(eol)}${eol}`;
}

/**
 * Write config file atomically (temp file + rename), creating a one-time `.bak`
 * backup of the original file before its first modification.
 */
export function writeConfigAtomic(
  configPath: string,
  content: string,
): { backupPath?: string } {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let backupPath: string | undefined;
  if (fs.existsSync(configPath)) {
    const candidateBak = `${configPath}.bak`;
    if (!fs.existsSync(candidateBak)) {
      fs.copyFileSync(configPath, candidateBak);
      backupPath = candidateBak;
    }
  }

  atomicWriteFileSync(configPath, content);
  return { backupPath };
}
