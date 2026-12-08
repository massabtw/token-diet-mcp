import { createRequire } from "node:module";
import * as path from "node:path";
import { Language, Parser, type Node } from "web-tree-sitter";

export type TreeSitterLanguageId =
  | "c_sharp"
  | "typescript"
  | "tsx"
  | "javascript"
  | "go"
  | "python";

const EXT_TO_LANGUAGE: Record<string, TreeSitterLanguageId> = {
  ".cs": "c_sharp",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".go": "go",
  ".py": "python",
};

const WASM_FILENAMES: Record<TreeSitterLanguageId, string> = {
  c_sharp: "tree-sitter-c_sharp.wasm",
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  go: "tree-sitter-go.wasm",
  python: "tree-sitter-python.wasm",
};

const require = createRequire(import.meta.url);

let initPromise: Promise<void> | null = null;
let wasmInitFailed = false;
const languageCache = new Map<TreeSitterLanguageId, Language>();
const warnedFailures = new Set<string>();

function warnOnce(key: string, err: unknown): void {
  if (warnedFailures.has(key)) {
    return;
  }
  warnedFailures.add(key);
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[token-diet-mcp] Tree-sitter WASM warning (${key}): ${msg}\n`);
}

function resolveWebTreeSitterDir(): string {
  const pkgEntry = require.resolve("web-tree-sitter");
  return path.dirname(pkgEntry);
}

function resolveGrammarWasmPath(langId: TreeSitterLanguageId): string {
  const wasmsPkgJson = require.resolve("tree-sitter-wasms/package.json");
  const wasmsDir = path.dirname(wasmsPkgJson);
  return path.join(wasmsDir, "out", WASM_FILENAMES[langId]);
}

async function ensureParserInitialized(): Promise<boolean> {
  if (wasmInitFailed) {
    return false;
  }
  if (!initPromise) {
    initPromise = (async () => {
      const wtDir = resolveWebTreeSitterDir();
      await Parser.init({
        locateFile(scriptName: string): string {
          return path.join(wtDir, scriptName);
        },
      });
    })();
  }

  try {
    await initPromise;
    return true;
  } catch (err) {
    wasmInitFailed = true;
    initPromise = null;
    warnOnce("init", err);
    return false;
  }
}

async function getLanguage(langId: TreeSitterLanguageId): Promise<Language | null> {
  const cached = languageCache.get(langId);
  if (cached) {
    return cached;
  }

  const ready = await ensureParserInitialized();
  if (!ready) {
    return null;
  }

  try {
    const wasmPath = resolveGrammarWasmPath(langId);
    const language = await Language.load(wasmPath);
    languageCache.set(langId, language);
    return language;
  } catch (err) {
    warnOnce(`load:${langId}`, err);
    return null;
  }
}

/**
 * Detect whether a file extension has a supported Tree-sitter WASM grammar.
 */
export function detectTreeSitterLanguage(filePath: string): TreeSitterLanguageId | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_LANGUAGE[ext] ?? null;
}

/**
 * Parse source code using web-tree-sitter WASM and invoke `fn` with the root AST node.
 * Guarantees deterministic WASM memory cleanup (`tree.delete()`, `parser.delete()`).
 * Returns `null` if the extension is unsupported or if WASM initialization/loading fails.
 */
export async function withTreeSitterAst<T>(
  filePath: string,
  source: string,
  fn: (langId: TreeSitterLanguageId, rootNode: Node) => T,
): Promise<T | null> {
  const langId = detectTreeSitterLanguage(filePath);
  if (!langId) {
    return null;
  }

  const language = await getLanguage(langId);
  if (!language) {
    return null;
  }

  const parser = new Parser();
  try {
    parser.setLanguage(language);
    const tree = parser.parse(source);
    if (!tree) {
      return null;
    }
    try {
      return fn(langId, tree.rootNode);
    } finally {
      tree.delete();
    }
  } catch (err) {
    warnOnce(`parse:${langId}`, err);
    return null;
  } finally {
    parser.delete();
  }
}
