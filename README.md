[English](./README.md) | [Português (BR)](./README.pt-BR.md)

# Token Diet MCP

**Surgical context engineering for AI coding agents — cut 60–90% of input tokens without losing precision.**

[![License: MIT](https://img.shields.io/badge/License-MIT-a3e635.svg?style=flat-square)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178c6.svg?style=flat-square)](./tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg?style=flat-square)](./package.json)
[![MCP Tools](https://img.shields.io/badge/MCP%20Tools-10-fafafa.svg?style=flat-square)](#the-10-mcp-tools)

`token-diet-mcp` is a universal **Model Context Protocol (MCP)** server and CLI that intercepts the three biggest sources of context bloat in AI coding workflows: repeated full-file reads, noisy terminal logs, and raw HTML web pages.

Instead of dumping entire files or raw build output into the context window, agents inspect AST skeletons, read single symbols, receive unified semantic diffs on small edits, compress large documents, fetch clean Markdown from web docs, and audit real savings in a local zero-dependency dashboard.

![Token Diet Local Telemetry Dashboard](./docs/dashboard-desktop.png)

---

## Quickstart

### 1. Build and link globally

```bash
git clone https://github.com/massabtw/token-diet-mcp.git
cd token-diet-mcp
npm install
npm run build
npm link
```

### 2. Register across your IDEs and CLIs

Preview detected configurations without touching any files first:

```bash
token-diet setup --dry-run
```

Apply the configuration atomically (creates a `.bak` backup before the first edit):

```bash
token-diet setup
```

### 3. Launch the local telemetry dashboard

```bash
token-diet ui
```

Opens `http://127.0.0.1:4747` in your default browser with live Server-Sent Events (SSE) updates, pure SVG charts, per-project filtering, USD savings estimates, and one-click Markdown report export.

---

## The 10 MCP Tools

| Tool | Role | Approval Policy | Savings Strategy |
| :--- | :--- | :--- | :--- |
| `diet_project_memory` | Read/upsert `.agent-memory.json` | `autoApprove` (read-only) | Loads stack, key files & decisions in <150 tokens |
| `diet_workspace_map` | Compact repository tree scanner | `autoApprove` (read-only) | Filters noise/secrets/gitignore, mtime cache & `maxTokens` |
| `diet_read_skeleton` | AST structural outline of a file | `autoApprove` (read-only) | Strips function bodies via WASM Tree-sitter (`60–85%`) |
| `diet_batch_skeleton` | Multi-file AST outlines in 1 call | `autoApprove` (read-only) | Progressive `max_tokens` degradation across files |
| `diet_read_symbol` | Line-numbered target symbol read | `autoApprove` (read-only) | Reads only the exact class/method needed (`75–92%`) |
| `diet_compress_file` | Smart JSON / SQL / Markdown / log reader | `autoApprove` (read-only) | Schema + array sampling + `queryFocus` extraction |
| `diet_token_report` | Session & project savings report | `autoApprove` (read-only) | Real-time telemetry breakdown by tool & project |
| `diet_smart_exec` | Filtered build, test & lint runner | Manual confirmation | Suppresses Exit-0 noise, keeps real errors + anti-zombie cleanup |
| `diet_batch_exec` | Parallel command runner (1 call) | Manual confirmation | Concurrent execution with filtered per-command summaries |
| `diet_web_fetch` | SSRF-safe web doc & issue fetcher | Manual confirmation | Strips HTML boilerplate to Markdown + `focusQuery` + 30m TTL cache |

> **Security by default:** `token-diet setup` only adds the 7 read-only tools to `autoApprove` (for Antigravity, Cursor, and Windsurf). Execution and external-network tools (`diet_smart_exec`, `diet_batch_exec`, `diet_web_fetch`) are **never** auto-approved and are actively stripped from older `autoApprove` arrays.

---

## Architecture Highlights

- **WASM Tree-sitter AST (`web-tree-sitter` + `tree-sitter-wasms`):** Real syntax-tree parsing for TypeScript/TSX, JavaScript, C#, Go, and Python (100% WASM, zero native C++ build toolchains), preserving generics, decorators/attributes, named tuples, and exported arrow functions with graceful regex fallback.
- **SHA-256 Cache & Semantic Diffs (`sessionCache.ts`):** Persists content hashes and snapshots in `~/.token-diet/session-cache.json`. Unchanged reads return `[CACHE HIT - UNCHANGED]`; small edits (`< 35%` change) return `[UPDATED - SEMANTIC DIFF]` with unified `@@ ... @@` hunks and affected symbol names.
- **Anti-Zombie Process Tree Cleanup (`terminalFilter.ts`, `batchExec.ts`):** Enforces a `4,000`-token raw baseline cap, blocks shell injection patterns, and terminates orphaned background descendant trees holding `stdout`/`stderr` open on exit or timeout.
- **SSRF-Safe Web Fetch (`src/web/`):** Uses native `node:http`/`node:https` with pre-flight DNS validation and a custom socket `lookup` hook to prevent DNS rebinding against loopback, RFC1918, CGNAT, link-local (`169.254.0.0/16`), and IPv6 ULA/mapped ranges. Enforces a 2 MiB decompressed body limit, MIME allowlist, HTML-to-Markdown extraction, `focusQuery` section scoring, `[Omitted sections: ...]` indexing on budget truncation, and a 30-minute disk TTL cache.
- **Local SSE Dashboard (`src/ui/`):** Binds strictly to `127.0.0.1` with DNS-rebinding `Host` header validation, Content-Security-Policy headers, pure inline SVG charts, zero external CDN dependencies, and live `fs.watch` SSE updates.
- **Idempotent Multi-IDE Setup (`src/setup/`):** Automatically detects **Antigravity** (`~/.gemini/config/mcp_config.json`), **Claude Code** (`~/.claude.json`), **Cursor** (`~/.cursor/mcp.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`), and **Codex** (`~/.codex/config.toml`), writing atomically with one-time `.bak` backups and preserving all sibling MCP servers and user settings.

<details>
<summary>Compact / Tablet Responsive Dashboard Preview (900x800)</summary>

![Token Diet Dashboard Compact Layout](./docs/dashboard-compact.png)

</details>

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `token-diet setup [--dry-run] [--target <list>]` | Register `token-diet-mcp` across detected IDEs (`antigravity,claude,cursor,windsurf,codex,all`) |
| `token-diet uninstall [--dry-run] [--target <list>]` | Remove only `token-diet-mcp` while preserving other MCP servers and settings |
| `token-diet ui [--port <num>] [--no-open]` | Start the local `127.0.0.1` telemetry web UI (default port `4747` with auto-fallback) |
| `token-diet stats [targetDir]` | Print the terminal token-savings table globally or scoped to a project |
| `token-diet init [targetDir]` | Generate project `.vscode/mcp.json`, `.agent-memory.json`, and agent rules |
| `token-diet clear-cache` | Clear the persisted SHA-256 session cache (`~/.token-diet/session-cache.json`) |

### Custom USD Pricing (`~/.token-diet/pricing.json`)

The web UI includes built-in input token tariffs (`gemini-pro`, `gemini-flash`, `claude-sonnet`, `claude-opus`, `gpt`). Override or add profiles by creating `~/.token-diet/pricing.json`:

```json
{
  "claude-sonnet": {
    "label": "Claude Sonnet ($3.00 / 1M)",
    "usdPerMTok": 3.0
  },
  "local-llm": {
    "label": "Local Inference ($0.00 / 1M)",
    "usdPerMTok": 0
  }
}
```

---

## Running the End-to-End Test Suite

```bash
npm run build
npm test
```

`test-runner.ts` executes **21 end-to-end test suites** in isolated temporary directories (`os.tmpdir()`), covering WASM AST extraction, SHA-256 cache & semantic diffs, `diet_workspace_map`, `diet_batch_exec`, anti-zombie process cleanup, local UI HTTP/SSE endpoints, multi-IDE `setup`/`uninstall`, and `diet_web_fetch` SSRF blocking + HTML extraction.

---

## License

Released under the [MIT License](./LICENSE) — © 2026 Gabriel Massa.
