[English](./README.md) | [Português (BR)](./README.pt-BR.md)

# Token Diet MCP

**Engenharia cirúrgica de contexto para agentes de codificação por IA — economize de 60% a 90% dos tokens de entrada sem perder precisão.**

[![License: MIT](https://img.shields.io/badge/License-MIT-a3e635.svg?style=flat-square)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178c6.svg?style=flat-square)](./tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg?style=flat-square)](./package.json)
[![MCP Tools](https://img.shields.io/badge/MCP%20Tools-10-fafafa.svg?style=flat-square)](#as-10-tools-mcp)

O `token-diet-mcp` é um servidor **Model Context Protocol (MCP)** universal e CLI projetado para atacar as três maiores fontes de desperdício de contexto em fluxos com agentes de IA: leituras integrais repetidas de arquivos, logs quilométricos de terminal e páginas HTML brutas da web.

Em vez de despejar arquivos inteiros ou saídas verbosas de compilação na janela de contexto, o agente inspeciona skeletons por AST, lê apenas o símbolo desejado, recebe diffs semânticos incrementais em edições pequenas, comprime documentos extensos, extrai Markdown limpo de documentações web e acompanha a economia real em um painel local sem dependências externas.

![Dashboard Web Local de Telemetria do Token Diet](./docs/dashboard-desktop.png)

---

## Quickstart

### 1. Build e link global

```bash
git clone https://github.com/massabtw/token-diet-mcp.git
cd token-diet-mcp
npm install
npm run build
npm link
```

### 2. Registrar nas suas IDEs e CLIs

Visualize primeiro os arquivos detectados e o diff planejado sem alterar nada:

```bash
token-diet setup --dry-run
```

Aplique a configuração atomicamente (criando backup `.bak` antes da primeira modificação):

```bash
token-diet setup
```

### 3. Abrir o dashboard web local

```bash
token-diet ui
```

Inicia o painel em `http://127.0.0.1:4747` no navegador padrão com atualização em tempo real via Server-Sent Events (SSE), gráficos em SVG puro, filtro por projeto, estimativa de economia em USD e exportação de relatório em Markdown com 1 clique.

---

## As 10 Tools MCP

| Tool | Papel | Política de Aprovação | Estratégia de Economia |
| :--- | :--- | :--- | :--- |
| `diet_project_memory` | Lê/atualiza `.agent-memory.json` | `autoApprove` (leitura) | Carrega stack, arquivos-chave e decisões em <150 tokens |
| `diet_workspace_map` | Mapa compacto do repositório | `autoApprove` (leitura) | Filtra ruído/segredos/`.gitignore`, cache por `mtime` e `maxTokens` |
| `diet_read_skeleton` | Contorno estrutural por AST | `autoApprove` (leitura) | Remove corpos de funções via WASM Tree-sitter (`60–85%`) |
| `diet_batch_skeleton` | Outlines de vários arquivos em 1 chamada | `autoApprove` (leitura) | Degradação progressiva por orçamento `max_tokens` |
| `diet_read_symbol` | Leitura numerada de símbolo alvo | `autoApprove` (leitura) | Lê apenas a classe/método necessário (`75–92%`) |
| `diet_compress_file` | Leitor inteligente JSON / SQL / Markdown / log | `autoApprove` (leitura) | Esquema + amostragem de arrays + extração por `queryFocus` |
| `diet_token_report` | Relatório de economia da sessão/projeto | `autoApprove` (leitura) | Telemetria em tempo real por tool e por projeto |
| `diet_smart_exec` | Executor filtrado de build, teste e lint | Confirmação manual | Suprime ruído no Exit 0, preserva erros reais + anti-zumbi |
| `diet_batch_exec` | Executor paralelo de comandos (1 chamada) | Confirmação manual | Execução concorrente com resumo filtrado por comando |
| `diet_web_fetch` | Leitor web anti-SSRF para docs e issues | Confirmação manual | Remove boilerplate HTML para Markdown + `focusQuery` + cache TTL 30m |

> **Segurança por padrão:** O comando `token-diet setup` inclui apenas as 7 tools somente-leitura no `autoApprove` (para Antigravity, Cursor e Windsurf). As tools de execução de terminal e requisições externas (`diet_smart_exec`, `diet_batch_exec` e `diet_web_fetch`) **nunca** entram no `autoApprove` e são removidas automaticamente caso existam em configurações antigas.

---

## Destaques da Arquitetura

- **AST real em WASM (`web-tree-sitter` + `tree-sitter-wasms`):** Análise sintática para TypeScript/TSX, JavaScript, C#, Go e Python (100% WASM, sem compiladores C++ nativos), preservando genéricos, decorators/attributes, tuplas nomeadas e arrow functions exportadas, com fallback seguro por regex.
- **Cache SHA-256 & Diffs Semânticos (`sessionCache.ts`):** Persiste hashes e snapshots em `~/.token-diet/session-cache.json`. Leituras idênticas retornam `[CACHE HIT - UNCHANGED]`; pequenas alterações (`< 35%` de mudança) retornam `[UPDATED - SEMANTIC DIFF]` com hunks unificados (`@@ ... @@`) e o símbolo afetado.
- **Proteção Anti-Zumbi em Árvores de Processos (`terminalFilter.ts`, `batchExec.ts`):** Aplica teto de `4.000` tokens no raw baseline, bloqueia padrões de shell injection e encerra árvores de processos órfãos que seguram `stdout`/`stderr` abertos no exit ou timeout.
- **Consulta Web Anti-SSRF (`src/web/`):** Utiliza `node:http`/`node:https` nativos com validação prévia de DNS e hook customizado de `lookup` no socket para bloquear DNS rebinding contra endereços loopback, RFC1918, CGNAT, link-local (`169.254.0.0/16`) e faixas IPv6 privadas/mapeadas. Impõe teto de 2 MiB descomprimidos, allowlist de MIME, conversão de HTML para Markdown compacto, ranqueamento de seções por `focusQuery`, índice `[Omitted sections: ...]` quando truncado e cache em disco com TTL de 30 minutos.
- **Dashboard Local com SSE (`src/ui/`):** Faz bind estrito em `127.0.0.1` com validação de header `Host` contra DNS rebinding, cabeçalhos CSP, gráficos interativos em SVG puro, zero CDNs externas e atualização ao vivo via `fs.watch` + SSE.
- **Instalador Multi-IDE Idempotente (`src/setup/`):** Detecta automaticamente **Antigravity** (`~/.gemini/config/mcp_config.json`), **Claude Code** (`~/.claude.json`), **Cursor** (`~/.cursor/mcp.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`) e **Codex** (`~/.codex/config.toml`), gravando atomicamente com backup `.bak` único e preservando intactos todos os demais servidores MCP do usuário.

<details>
<summary>Prévia Responsiva do Dashboard em Viewport Compacto (900x800)</summary>

![Dashboard Compacto do Token Diet](./docs/dashboard-compact.png)

</details>

---

## Referência da CLI

| Comando | Descrição |
| :--- | :--- |
| `token-diet setup [--dry-run] [--target <lista>]` | Registra `token-diet-mcp` nas IDEs detectadas (`antigravity,claude,cursor,windsurf,codex,all`) |
| `token-diet uninstall [--dry-run] [--target <lista>]` | Remove apenas `token-diet-mcp` preservando outros servidores MCP e chaves |
| `token-diet ui [--port <num>] [--no-open]` | Sobe o dashboard web local em `127.0.0.1` (porta padrão `4747` com fallback automático) |
| `token-diet stats [targetDir]` | Exibe o painel de economia no terminal (global ou filtrado por projeto) |
| `token-diet init [targetDir]` | Gera `.vscode/mcp.json`, `.agent-memory.json` e regras do agente em um projeto |
| `token-diet clear-cache` | Limpa o cache SHA-256 persistido em `~/.token-diet/session-cache.json` |

### Tarifas Customizadas em USD (`~/.token-diet/pricing.json`)

O dashboard web traz perfis padrão de tarifa por 1M de tokens de input (`gemini-pro`, `gemini-flash`, `claude-sonnet`, `claude-opus`, `gpt`). Para adicionar ou sobrescrever tarifas, crie `~/.token-diet/pricing.json`:

```json
{
  "claude-sonnet": {
    "label": "Claude Sonnet ($3.00 / 1M)",
    "usdPerMTok": 3.0
  },
  "local-llm": {
    "label": "Inferência Local ($0.00 / 1M)",
    "usdPerMTok": 0
  }
}
```

---

## Executando a Suíte de Testes End-to-End

```bash
npm run build
npm test
```

O script `test-runner.ts` executa **21 baterias end-to-end** em pastas temporárias isoladas (`os.tmpdir()`), cobrindo AST em WASM, cache SHA-256 e diffs semânticos, `diet_workspace_map`, `diet_batch_exec`, limpeza anti-zumbi, endpoints HTTP/SSE do dashboard, `setup`/`uninstall` multi-IDE e `diet_web_fetch` (bloqueio SSRF + extração HTML).

---

## Licença

Distribuído sob a [Licença MIT](./LICENSE) — © 2026 Gabriel Massa.
