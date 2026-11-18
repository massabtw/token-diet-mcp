import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync } from "./fileStore.js";
import { isFilesystemRoot, isSafePropertyKey } from "./security.js";

export interface AgentMemory {
  stack: string;
  keyFiles: Record<string, string>;
  decisions: string[];
  updatedAt: string;
}

export interface MemoryUpsertInput {
  stack?: string;
  keyFiles?: Record<string, string>;
  decision?: string;
  decisions?: string[];
}

const MAX_DECISIONS = 12;
const INITIAL_TOKEN_BUDGET = 145;

function getMemoryPath(projectRoot: string): string {
  return path.join(path.resolve(projectRoot || process.cwd()), ".agent-memory.json");
}

function estimateJsonTokens(memory: AgentMemory): number {
  return Math.ceil(JSON.stringify(memory, null, 2).length / 4);
}

function readTextSafe(filePath: string, maxBytes = 16384): string {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return "";
    }
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  } catch {
    return "";
  }
}

function detectPackageJson(
  pkgPath: string,
  stackTags: Set<string>,
  keyFiles: Record<string, string>,
): void {
  const raw = readTextSafe(pkgPath);
  if (!raw) {
    keyFiles["package.json"] = "Node.js manifest";
    stackTags.add("Node.js");
    return;
  }

  try {
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    const deps = {
      ...(pkg.dependencies && typeof pkg.dependencies === "object"
        ? (pkg.dependencies as Record<string, unknown>)
        : {}),
      ...(pkg.devDependencies && typeof pkg.devDependencies === "object"
        ? (pkg.devDependencies as Record<string, unknown>)
        : {}),
    };

    stackTags.add("Node.js");
    const knownFrameworks: Array<[string, string]> = [
      ["typescript", "TypeScript"],
      ["next", "Next.js"],
      ["react", "React"],
      ["vue", "Vue"],
      ["@nestjs/core", "NestJS"],
      ["express", "Express"],
      ["fastify", "Fastify"],
      ["@modelcontextprotocol/sdk", "MCP SDK"],
      ["prisma", "Prisma"],
      ["tailwindcss", "Tailwind CSS"],
    ];

    for (const [dep, label] of knownFrameworks) {
      if (dep in deps) {
        stackTags.add(label);
      }
    }

    const name = typeof pkg.name === "string" && pkg.name ? pkg.name : "Node.js";
    keyFiles["package.json"] = `${name} manifest`;
  } catch {
    stackTags.add("Node.js");
    keyFiles["package.json"] = "Node.js manifest";
  }
}

function detectDotNetProject(
  fileName: string,
  filePath: string,
  stackTags: Set<string>,
  keyFiles: Record<string, string>,
): void {
  stackTags.add("C# / .NET");
  const content = readTextSafe(filePath);
  const tfmMatch = content.match(/<TargetFramework(?:s)?>([^<]+)<\/TargetFramework/i);
  if (/Microsoft\.NET\.Sdk\.Web/i.test(content)) {
    stackTags.add("ASP.NET Core");
  }
  if (/Dapper/i.test(content)) {
    stackTags.add("Dapper");
  }
  if (/EntityFrameworkCore/i.test(content)) {
    stackTags.add("EF Core");
  }
  keyFiles[fileName] = tfmMatch
    ? `.NET project (${tfmMatch[1].trim()})`
    : ".NET project";
}

function detectPythonProject(
  fileName: string,
  filePath: string,
  stackTags: Set<string>,
  keyFiles: Record<string, string>,
): void {
  stackTags.add("Python");
  const lower = readTextSafe(filePath).toLowerCase();
  if (lower.includes("fastapi")) stackTags.add("FastAPI");
  if (lower.includes("django")) stackTags.add("Django");
  if (lower.includes("flask")) stackTags.add("Flask");
  keyFiles[fileName] =
    fileName === "pyproject.toml" ? "Python config" : "Python deps";
}

function enforceInitialTokenBudget(memory: AgentMemory): AgentMemory {
  const keys = Object.keys(memory.keyFiles);
  while (estimateJsonTokens(memory) > INITIAL_TOKEN_BUDGET && keys.length > 0) {
    const dropped = keys.pop();
    if (dropped) {
      delete memory.keyFiles[dropped];
    }
  }

  while (
    estimateJsonTokens(memory) > INITIAL_TOKEN_BUDGET &&
    memory.stack.length > 24
  ) {
    memory.stack = `${memory.stack.slice(0, memory.stack.length - 10).trimEnd()}...`;
  }

  return memory;
}

function buildInitialMemory(projectRoot: string): AgentMemory {
  const stackTags = new Set<string>();
  const keyFiles: Record<string, string> = {};

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const fileNames = new Set(
    entries.filter((e) => e.isFile()).map((e) => e.name),
  );

  if (fileNames.has("package.json")) {
    detectPackageJson(
      path.join(projectRoot, "package.json"),
      stackTags,
      keyFiles,
    );
  }

  if (fileNames.has("tsconfig.json")) {
    stackTags.add("TypeScript");
    keyFiles["tsconfig.json"] = "TS config";
  }

  for (const name of fileNames) {
    const lower = name.toLowerCase();
    if (lower.endsWith(".sln")) {
      stackTags.add("C# / .NET");
      keyFiles[name] = ".NET solution";
    } else if (lower.endsWith(".csproj")) {
      detectDotNetProject(
        name,
        path.join(projectRoot, name),
        stackTags,
        keyFiles,
      );
    }
  }

  if (fileNames.has("docker-compose.yml")) {
    stackTags.add("Docker");
    keyFiles["docker-compose.yml"] = "Docker Compose";
  } else if (fileNames.has("docker-compose.yaml")) {
    stackTags.add("Docker");
    keyFiles["docker-compose.yaml"] = "Docker Compose";
  }

  if (fileNames.has("pyproject.toml")) {
    detectPythonProject(
      "pyproject.toml",
      path.join(projectRoot, "pyproject.toml"),
      stackTags,
      keyFiles,
    );
  }

  if (fileNames.has("requirements.txt")) {
    detectPythonProject(
      "requirements.txt",
      path.join(projectRoot, "requirements.txt"),
      stackTags,
      keyFiles,
    );
  }

  if (stackTags.size === 0) {
    for (const name of fileNames) {
      const ext = path.extname(name).toLowerCase();
      if (ext === ".cs") stackTags.add("C#");
      else if (ext === ".ts" || ext === ".tsx") stackTags.add("TypeScript");
      else if (ext === ".js" || ext === ".jsx") stackTags.add("JavaScript");
      else if (ext === ".py") stackTags.add("Python");
    }
  }

  const stack =
    stackTags.size > 0
      ? Array.from(stackTags).slice(0, 6).join(", ")
      : "Unknown";

  const initial: AgentMemory = {
    stack,
    keyFiles,
    decisions: [],
    updatedAt: new Date().toISOString(),
  };

  return enforceInitialTokenBudget(initial);
}

function writeMemory(projectRoot: string, memory: AgentMemory): void {
  const memoryPath = getMemoryPath(projectRoot);
  atomicWriteFileSync(memoryPath, JSON.stringify(memory, null, 2));
}

/**
 * Read .agent-memory.json from projectRoot, or scan root config files to create
 * a concise (<150 tokens) initial memory file when missing or unreadable.
 */
export function readMemory(projectRoot: string): AgentMemory {
  const normRoot = path.resolve(projectRoot || process.cwd());
  if (isFilesystemRoot(normRoot)) {
    throw new Error(`Refusing to read or initialize project memory at filesystem root: ${normRoot}`);
  }
  const memoryPath = getMemoryPath(normRoot);

  if (fs.existsSync(memoryPath)) {
    try {
      const raw = fs.readFileSync(memoryPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const keyFiles: Record<string, string> = {};
        if (
          obj.keyFiles &&
          typeof obj.keyFiles === "object" &&
          !Array.isArray(obj.keyFiles)
        ) {
          for (const [k, v] of Object.entries(
            obj.keyFiles as Record<string, unknown>,
          )) {
            if (isSafePropertyKey(k) && typeof v === "string") {
              keyFiles[k] = v;
            }
          }
        }
        const decisions = Array.isArray(obj.decisions)
          ? obj.decisions
              .filter((d): d is string => typeof d === "string")
              .slice(-MAX_DECISIONS)
          : [];

        return {
          stack: typeof obj.stack === "string" ? obj.stack : "Unknown",
          keyFiles,
          decisions,
          updatedAt:
            typeof obj.updatedAt === "string"
              ? obj.updatedAt
              : new Date().toISOString(),
        };
      }
    } catch {
      // Fall through to rebuild corrupt .agent-memory.json
    }
  }

  const initial = buildInitialMemory(normRoot);
  writeMemory(normRoot, initial);
  return initial;
}

/**
 * Merge stack, keyFiles, and deduplicated architectural decisions (capped at the last 12)
 * into .agent-memory.json and return the updated record.
 */
export function upsertMemory(
  projectRoot: string,
  data: MemoryUpsertInput,
): AgentMemory {
  const normRoot = path.resolve(projectRoot || process.cwd());
  const current = readMemory(normRoot);

  const mergedKeyFiles: Record<string, string> = { ...current.keyFiles };
  if (data.keyFiles) {
    for (const [k, v] of Object.entries(data.keyFiles)) {
      if (isSafePropertyKey(k) && typeof v === "string") {
        mergedKeyFiles[k] = v;
      }
    }
  }

  const nextStack =
    typeof data.stack === "string" && data.stack.trim().length > 0
      ? data.stack.trim()
      : current.stack;

  const incoming: string[] = [
    ...(typeof data.decision === "string" ? [data.decision] : []),
    ...(Array.isArray(data.decisions) ? data.decisions : []),
  ];

  const nextDecisions = [...current.decisions];
  for (const item of incoming) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && !nextDecisions.includes(trimmed)) {
      nextDecisions.push(trimmed);
    }
  }

  const updated: AgentMemory = {
    stack: nextStack,
    keyFiles: mergedKeyFiles,
    decisions: nextDecisions.slice(-MAX_DECISIONS),
    updatedAt: new Date().toISOString(),
  };

  writeMemory(normRoot, updated);
  return updated;
}
