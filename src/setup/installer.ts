import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_IDE_TARGETS,
  detectIdes,
  extractTomlServerBlock,
  readJsonConfig,
  removeTomlServer,
  renderTomlServerBlock,
  serializeJson,
  upsertTomlServer,
  writeConfigAtomic,
  type DetectedIde,
  type IdeTarget,
} from "./ideConfigs.js";

export const SERVER_NAME = "token-diet-mcp";

export const READ_ONLY_TOOLS = [
  "diet_project_memory",
  "diet_read_skeleton",
  "diet_batch_skeleton",
  "diet_read_symbol",
  "diet_compress_file",
  "diet_token_report",
  "diet_workspace_map",
] as const;

export const NEVER_AUTO_APPROVE = [
  "diet_smart_exec",
  "diet_batch_exec",
  "diet_web_fetch",
] as const;

const NEVER_AUTO_APPROVE_SET = new Set<string>(NEVER_AUTO_APPROVE);

export interface SetupOptions {
  homeDir?: string;
  targets?: IdeTarget[] | "all";
  dryRun?: boolean;
  distIndexPath?: string;
}

export type SetupStatus =
  | "configured"
  | "already up-to-date"
  | "not detected"
  | "removed"
  | "not configured"
  | "would configure"
  | "would remove"
  | "error";

export interface SetupResult {
  target: IdeTarget;
  label: string;
  configPath: string;
  status: SetupStatus;
  backupPath?: string;
  diff?: string;
  error?: string;
}

/**
 * Resolve the absolute filesystem path to Token Diet's built MCP entrypoint (`dist/index.js`).
 */
export function resolveDistIndexPath(): string {
  const selfPath = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(selfPath);
  const candidate = selfPath.endsWith(".ts")
    ? path.resolve(selfDir, "..", "..", "dist", "index.js")
    : path.resolve(selfDir, "..", "index.js");
  if (fs.existsSync(candidate)) {
    try {
      return fs.realpathSync(candidate);
    } catch {
      return candidate;
    }
  }
  return candidate;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function computeAutoApprove(existingValue: unknown): string[] {
  const existingList = Array.isArray(existingValue)
    ? existingValue.filter((v): v is string => typeof v === "string")
    : [];
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const tool of existingList) {
    if (NEVER_AUTO_APPROVE_SET.has(tool) || seen.has(tool)) {
      continue;
    }
    seen.add(tool);
    merged.push(tool);
  }

  for (const tool of READ_ONLY_TOOLS) {
    if (!seen.has(tool)) {
      seen.add(tool);
      merged.push(tool);
    }
  }

  return merged;
}

function formatEntryDiff(
  configPath: string,
  beforeBlock: string | null,
  afterBlock: string | null,
): string {
  const lines: string[] = [`--- ${configPath}`, `+++ ${configPath}`];
  if (beforeBlock === null) {
    lines.push("- (not configured)");
  } else {
    for (const line of beforeBlock.split(/\r?\n/)) {
      lines.push(`- ${line}`);
    }
  }
  if (afterBlock === null) {
    lines.push("+ (removed)");
  } else {
    for (const line of afterBlock.split(/\r?\n/)) {
      lines.push(`+ ${line}`);
    }
  }
  return lines.join("\n");
}

function formatJsonEntryBlock(entry: Record<string, unknown>): string {
  return `${JSON.stringify(SERVER_NAME)}: ${JSON.stringify(entry, null, 2)}`;
}

function selectTargets(
  detectedList: DetectedIde[],
  requested?: IdeTarget[] | "all",
): DetectedIde[] {
  if (!requested || requested === "all") {
    return detectedList;
  }
  const wanted = new Set<IdeTarget>(requested);
  for (const t of wanted) {
    if (!ALL_IDE_TARGETS.includes(t)) {
      throw new Error(`Unsupported IDE target: ${String(t)}`);
    }
  }
  return detectedList.filter((item) => wanted.has(item.descriptor.id));
}

function installSingleIde(
  item: DetectedIde,
  distIndexPath: string,
  dryRun: boolean,
): SetupResult {
  const { descriptor, detected, configPath, configExists } = item;

  if (!detected) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "not detected",
    };
  }

  if (descriptor.format === "toml") {
    const original = configExists ? fs.readFileSync(configPath, "utf8") : "";
    const entry = { command: "node", args: [distIndexPath] };
    const updated = upsertTomlServer(original, SERVER_NAME, entry);

    if (updated === original) {
      return {
        target: descriptor.id,
        label: descriptor.label,
        configPath,
        status: "already up-to-date",
      };
    }

    const beforeBlock = extractTomlServerBlock(original, SERVER_NAME);
    const afterBlock = renderTomlServerBlock(SERVER_NAME, entry);
    const diff = formatEntryDiff(configPath, beforeBlock, afterBlock);

    if (dryRun) {
      return {
        target: descriptor.id,
        label: descriptor.label,
        configPath,
        status: "would configure",
        diff,
      };
    }

    const { backupPath } = writeConfigAtomic(configPath, updated);
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "configured",
      backupPath,
      diff,
    };
  }

  // JSON config
  const config = readJsonConfig(configPath);
  let serversMap: Record<string, unknown> = {};
  if (config.mcpServers !== undefined) {
    if (!isPlainObject(config.mcpServers)) {
      throw new Error(`Expected "mcpServers" to be an object in ${configPath}`);
    }
    serversMap = { ...config.mcpServers };
  }

  const rawExisting = serversMap[SERVER_NAME];
  const existingEntry = isPlainObject(rawExisting) ? { ...rawExisting } : null;

  const desiredEntry: Record<string, unknown> = {
    ...(existingEntry ?? {}),
    command: "node",
    args: [distIndexPath],
  };

  if (descriptor.supportsAutoApprove) {
    desiredEntry.autoApprove = computeAutoApprove(existingEntry?.autoApprove);
  }

  if (
    existingEntry &&
    canonicalStringify(existingEntry) === canonicalStringify(desiredEntry)
  ) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "already up-to-date",
    };
  }

  const beforeBlock = existingEntry ? formatJsonEntryBlock(existingEntry) : null;
  const afterBlock = formatJsonEntryBlock(desiredEntry);
  const diff = formatEntryDiff(configPath, beforeBlock, afterBlock);

  if (dryRun) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "would configure",
      diff,
    };
  }

  serversMap[SERVER_NAME] = desiredEntry;
  config.mcpServers = serversMap;

  const { backupPath } = writeConfigAtomic(configPath, serializeJson(config));
  return {
    target: descriptor.id,
    label: descriptor.label,
    configPath,
    status: "configured",
    backupPath,
    diff,
  };
}

function uninstallSingleIde(
  item: DetectedIde,
  dryRun: boolean,
): SetupResult {
  const { descriptor, detected, configPath, configExists } = item;

  if (!detected) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "not detected",
    };
  }

  if (!configExists) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "not configured",
    };
  }

  if (descriptor.format === "toml") {
    const original = fs.readFileSync(configPath, "utf8");
    const updated = removeTomlServer(original, SERVER_NAME);

    if (updated === original) {
      return {
        target: descriptor.id,
        label: descriptor.label,
        configPath,
        status: "not configured",
      };
    }

    const beforeBlock = extractTomlServerBlock(original, SERVER_NAME);
    const diff = formatEntryDiff(configPath, beforeBlock, null);

    if (dryRun) {
      return {
        target: descriptor.id,
        label: descriptor.label,
        configPath,
        status: "would remove",
        diff,
      };
    }

    const { backupPath } = writeConfigAtomic(configPath, updated);
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "removed",
      backupPath,
      diff,
    };
  }

  // JSON config
  const config = readJsonConfig(configPath);
  if (!isPlainObject(config.mcpServers)) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "not configured",
    };
  }

  const serversMap = { ...config.mcpServers };
  if (!Object.hasOwn(serversMap, SERVER_NAME)) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "not configured",
    };
  }

  const existingEntry = isPlainObject(serversMap[SERVER_NAME])
    ? serversMap[SERVER_NAME]
    : { value: serversMap[SERVER_NAME] };
  const diff = formatEntryDiff(
    configPath,
    formatJsonEntryBlock(existingEntry),
    null,
  );

  if (dryRun) {
    return {
      target: descriptor.id,
      label: descriptor.label,
      configPath,
      status: "would remove",
      diff,
    };
  }

  delete serversMap[SERVER_NAME];
  config.mcpServers = serversMap;

  const { backupPath } = writeConfigAtomic(configPath, serializeJson(config));
  return {
    target: descriptor.id,
    label: descriptor.label,
    configPath,
    status: "removed",
    backupPath,
    diff,
  };
}

/**
 * Idempotently register `token-diet-mcp` in detected (or targeted) IDE MCP configurations.
 */
export function installMcp(options: SetupOptions = {}): SetupResult[] {
  const homeDir = options.homeDir ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const distIndexPath = options.distIndexPath ?? resolveDistIndexPath();
  const selected = selectTargets(detectIdes(homeDir), options.targets);

  return selected.map((item) => {
    try {
      return installSingleIde(item, distIndexPath, dryRun);
    } catch (err) {
      return {
        target: item.descriptor.id,
        label: item.descriptor.label,
        configPath: item.configPath,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

/**
 * Idempotently remove only `token-diet-mcp` from detected (or targeted) IDE MCP configurations.
 */
export function uninstallMcp(options: SetupOptions = {}): SetupResult[] {
  const homeDir = options.homeDir ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const selected = selectTargets(detectIdes(homeDir), options.targets);

  return selected.map((item) => {
    try {
      return uninstallSingleIde(item, dryRun);
    } catch (err) {
      return {
        target: item.descriptor.id,
        label: item.descriptor.label,
        configPath: item.configPath,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}
