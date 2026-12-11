# Token Diet MCP

**Token Diet MCP** é um servidor **Model Context Protocol (MCP)** universal e CLI de otimização de contexto projetado para reduzir entre **60% e 90%** do consumo de tokens de entrada em agentes de codificação por IA — compatível com **Antigravity Pro** (Argon, Carbon, Hydrogen e 3.8 Flash), **Cursor**, **Claude Code** e **GitHub Copilot**.

Em vez de enviar arquivos inteiros repetidamente, despejar logs quilométricos de compilação ou varrer pastas do zero a cada prompt, o `token-diet-mcp` intercepta leituras e execuções com ferramentas cirúrgicas, cache por hash SHA-256 e telemetria local de economia.

---

## Como cada módulo economiza de 60% a 90% de tokens

| Módulo | Estratégia de Otimização | Economia Típica |
| :--- | :--- | :--- |
| **AST & Structural Pruner** (`astPruner.ts`, `treeSitterAst.ts`) | Analisa AST real via `web-tree-sitter` + `tree-sitter-wasms` (100% WASM, sem C++ nativo) para **C#, TypeScript/TSX, JavaScript, Go e Python** (com fallback para outras extensões), preservando tuplas nomeadas, genéricos aninhados, attributes/decorators, records e arrow functions exportadas, com degradação progressiva por `max_tokens`. | **60% – 85%** |
| **Session Semantic Diff Cache** (`sessionCache.ts`) | Armazena hashes SHA-256 e snapshots com limite de tamanho e limpeza LRU em `~/.token-diet/session-cache.json`. Retorna `[CACHE HIT - UNCHANGED]` quando inalterado ou `[UPDATED - SEMANTIC DIFF]` com hunk unificado (`@@ ... @@`) e símbolo afetado quando `< 35%` mudou. | **90% – 98%** |
| **Terminal Smart Filter** (`terminalFilter.ts`) | Executa builds, testes e linters (`timeout` 120s, buffer 10MB). Em **Exit 0**, suprime logs verbosos em 1 linha; em **Exit != 0**, remove warnings repetitivos e preserva somente erros reais e até 5 linhas de stack trace (máximo de 60 linhas). | **75% – 99%** |
| **Semantic Compressor** (`semanticCompressor.ts`) | Comprime JSONs grandes mantendo o esquema estrutural e apenas o primeiro item de arrays (`[0]` + contagem de itens omitidos). Para Markdown, SQL e logs de texto, extrai cabeçalhos, blocos `CREATE TABLE` e trechos alinhados a `queryFocus` (com aceleração opcional via Groq `llama-3.1-8b-instant` quando `GROQ_API_KEY` está configurada). | **80% – 95%** |
| **Project Memory Manager** (`memoryManager.ts`) | Mantém `.agent-memory.json` na raiz do projeto com stack detectada, arquivos-chave e até 12 decisões arquiteturais deduplicadas (<150 tokens no bootstrap inicial), evitando varreduras caras de diretórios. | **70% – 90%** |
| **Telemetry Engine** (`telemetry.ts`) | Registra métricas em `~/.token-diet/telemetry.json` (global, por projeto e por ferramenta), anexa o rodapé `[TokenDiet]` em cada resposta e alimenta o painel `token-diet stats`. | **Auditoria contínua** |

---

## Tools MCP Disponíveis (9 ferramentas)

1. **`diet_project_memory`**
   - **Parâmetros:** `projectRoot` (string), `action` (`"read" | "upsert"`), `stack?` (string), `keyFiles?` (`Record<string, string>`), `decision?` (string).
   - **Uso:** Carrega ou atualiza o mapa persistente `.agent-memory.json` do projeto em menos de 150 tokens (com detecção automática inicial de `package.json`, `*.csproj`, `*.sln`, `docker-compose.yml`, `tsconfig.json`, `pyproject.toml` e `requirements.txt`).

2. **`diet_workspace_map`**
   - **Parâmetros:** `rootPath?` (string), `maxDepth?` (number, padrão `4`), `maxTokens?` (number, padrão `1500`), `forceRefresh?` (boolean).
   - **Uso:** Gera uma árvore compacta do projeto filtrando automaticamente diretórios de ruído (`.git`, `node_modules`, `bin`, `obj`, `dist`, `build`, `.next`, `coverage`, `.vs`, `target`, `__pycache__`, `.venv`), regras básicas do `.gitignore` raiz e arquivos sensíveis (`.env`, chaves/credenciais). Anota linhas ou KB por arquivo, resume pastas densas (`... +N files`), respeita `maxTokens` com degradação progressiva e usa cache por `mtime` dos diretórios inspecionados com telemetria integrada.

3. **`diet_read_skeleton`**
   - **Parâmetros:** `filePath` (string), `forceRefresh?` (boolean), `max_tokens?` (number).
   - **Uso:** Extrai skeleton por AST real (`web-tree-sitter` WASM) com assinaturas, atributos/decorators e intervalos `[Lstart-Lend]`. Quando `max_tokens` é informado, aplica degradação progressiva (remove comentários/XML docs → oculta `private`/`internal` → assinaturas públicas compactas). Integrado ao cache semântico SHA-256.

4. **`diet_batch_skeleton`**
   - **Parâmetros:** `paths` (`string[]`), `max_tokens?` (number, padrão `3000`), `forceRefresh?` (boolean).
   - **Uso:** Retorna skeletons de múltiplos arquivos em uma única chamada (reduzindo turnos ao explorar múltiplas camadas de uma feature), respeitando o orçamento `max_tokens` via cache hit/diff semântico e degradação progressiva automática.

5. **`diet_read_symbol`**
   - **Parâmetros:** `filePath` (string), `symbolName` (string), `forceRefresh?` (boolean).
   - **Uso:** Extrai com precisão apenas a classe, método, função ou componente solicitado, incluindo attributes/decorators, até 3 linhas de contexto acima e numeração real de linhas (`123: código`). Em leituras subsequentes sem alteração, retorna `[CACHE HIT - UNCHANGED]`.

6. **`diet_smart_exec`**
   - **Parâmetros:** `command` (string), `cwd` (string), `timeoutMs?` (number, padrão `120000`).
   - **Uso:** Executa comandos de terminal (`dotnet build`, `npm run build`, `npx tsc`, `pytest`, etc.) filtrando saídas verbosas com proteção anti-zumbi. Sucesso (Exit 0) retorna confirmação enxuta (preservando resumos de testes PT-BR/EN); falhas retornam exclusivamente mensagens de erro deduplicadas e stack trace resumido.

7. **`diet_batch_exec`**
   - **Parâmetros:** `commands` (`Array<{ id?, command, cwd?, timeoutMs? }>`), `maxConcurrency?` (number, padrão `4`, máx `8`), `cwd?` (string).
   - **Uso:** Executa até 20 comandos independentes em paralelo, aplicando em cada item os guardrails contra injeção de shell, proteção anti-zumbi, filtro inteligente de terminal e teto de `4000` raw tokens por comando, consolidando a saída em um único bloco compacto (`[id] exit=0 | ...`).

8. **`diet_compress_file`**
   - **Parâmetros:** `filePath` (string), `queryFocus?` (string).
   - **Uso:** Comprime arquivos JSON extensos, dumps SQL ou documentações longas. Informe `queryFocus` para priorizar tabelas, endpoints ou seções específicas do arquivo.

9. **`diet_token_report`**
   - **Parâmetros:** `projectRoot?` (string).
   - **Uso:** Exibe o relatório consolidado de economia de tokens (chamadas interceptadas, cache hits, tokens brutos vs. enviados, economia por ferramenta e por projeto).

### Proteção Anti-Zumbi (`diet_smart_exec` e `diet_batch_exec`)

- Quando o processo principal emite `exit`, o executor aguarda um *grace period* de `200ms` para drenar `stdout`/`stderr`. Se processos filhos em background continuarem segurando os streams abertos, o servidor encerra a árvore de processos (`process.kill(-pid, 'SIGKILL')` com `detached: true` em Linux/WSL, ou `taskkill /PID <pid> /T /F` no Windows), fecha os streams e retorna imediatamente sem travar o MCP.
- O mesmo cleanup de árvore é aplicado ao atingir `timeoutMs` (retornando `exitCode=124` com `[TIMEOUT after Xms]`).
- **Nota sobre Windows:** caso o shell raiz já tenha encerrado antes do timeout de grace, `taskkill /T` pode não alcançar filhos órfãos já desanexados; ainda assim, os streams são destruídos após `200ms` para garantir que o servidor MCP nunca trave.

---

## Instalação e Build Local

Pré-requisitos: **Node.js 18+** e **npm**.

```bash
git clone https://github.com/massabtw/token-diet-mcp.git token-diet-mcp
cd token-diet-mcp
npm install
npm run build
```

O comando `npm run build` compila os arquivos TypeScript de `src/` para `dist/`.

### Opcional: Link Global (`npm link`)

Para disponibilizar o comando `token-diet` globalmente no sistema:

```bash
npm link
```

#### Se `npm link` falhar por falta de permissão global

Caso seu ambiente não permita links globais no diretório do Node/npm, crie um alias permanente apontando para `dist/cli.js`:

**PowerShell (Windows)** — adicione ao arquivo `$PROFILE`:
```powershell
function token-diet {
  node "C:\caminho\absoluto\para\token-diet-mcp\dist\cli.js" @args
}
```

**Bash / Zsh (Linux / macOS)** — adicione ao `~/.bashrc` ou `~/.zshrc`:
```bash
alias token-diet="node /caminho/absoluto/para/token-diet-mcp/dist/cli.js"
```

---

## Integrando em Qualquer Projeto com 1 Comando

Dentro da raiz do projeto que você deseja otimizar (ou passando o caminho como argumento):

- **Se você executou `npm link`:**
  ```bash
  npx token-diet init
  ```
  *(ou `token-diet init C:\caminho\do\meu-projeto`)*

- **Sem link global (via caminho absoluto do build):**
  ```bash
  node <caminho-absoluto>/token-diet-mcp/dist/cli.js init
  ```

### O que o comando `init` cria automaticamente no projeto alvo

1. **`.antigravityrules`** — Protocolo obrigatório com as 6 regras para Antigravity Pro (Argon, Carbon, Hydrogen e 3.8 Flash).
2. **`.cursorrules`** — Regras equivalentes para Cursor Composer/Agent e GitHub Copilot.
3. **`CLAUDE.md`** — Regras equivalentes para Claude Code e Copilot.
4. **`.vscode/mcp.json`** — Registra o servidor MCP `token-diet` apontando para o `dist/index.js` absoluto (preservando servidores já configurados via merge seguro).
5. **`.agent-memory.json`** — Memória arquitetural inicial gerada automaticamente a partir dos manifests do projeto.

> **Dica opcional:** Para habilitar compressão semântica acelerada por LLM em `diet_compress_file`, defina a variável de ambiente `GROQ_API_KEY` (usa `llama-3.1-8b-instant` com fallback local automático em caso de erro ou ausência de chave).

---

## Dashboard de Economia e Gerenciamento de Cache

### Ver o Dashboard de Economia de Tokens

Exibe chamadas interceptadas, cache hits, tokens originais vs. enviados, percentual de economia total e detalhamento por projeto/ferramenta:

```bash
# Com link global / alias:
token-diet stats
token-diet stats C:\caminho\do\meu-projeto

# Ou diretamente via Node:
node <caminho-absoluto>/token-diet-mcp/dist/cli.js stats
```

### Limpar o Cache de Sessão

Remove os hashes e snapshots armazenados em `~/.token-diet/session-cache.json`:

```bash
# Com link global / alias:
token-diet clear-cache

# Ou diretamente via Node:
node <caminho-absoluto>/token-diet-mcp/dist/cli.js clear-cache
```

---

## Instalador Universal Multi-IDE (`setup` / `uninstall`)

Registre o servidor `token-diet-mcp` globalmente nas principais IDEs e CLIs detectadas na sua máquina com escrita atômica e backup automático `.bak` antes da primeira modificação:

```bash
# Inspecionar IDEs detectadas e diff planejado sem alterar arquivos
token-diet setup --dry-run

# Instalar em todas as IDEs detectadas
token-diet setup

# Instalar apenas em alvos específicos (separados por vírgula)
token-diet setup --target cursor,claude

# Remover apenas a entrada token-diet-mcp preservando outros servidores MCP
token-diet uninstall --dry-run
token-diet uninstall
```

### IDEs Suportadas e Política de `autoApprove`

| Target (`--target`) | Arquivo de Configuração | `autoApprove` |
| :--- | :--- | :--- |
| `antigravity` | `~/.gemini/config/mcp_config.json` | Sim (apenas 7 tools de leitura) |
| `claude` | `~/.claude.json` | Não (gerenciado por permissões próprias) |
| `cursor` | `~/.cursor/mcp.json` | Sim (apenas 7 tools de leitura) |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` | Sim (apenas 7 tools de leitura) |
| `codex` | `~/.codex/config.toml` *(se já existir)* | Não |

- **Segurança de `autoApprove`:** Somente tools de leitura/análise (`diet_project_memory`, `diet_read_skeleton`, `diet_batch_skeleton`, `diet_read_symbol`, `diet_compress_file`, `diet_token_report`, `diet_workspace_map`) são adicionadas; **`diet_smart_exec` e `diet_batch_exec` nunca entram** no `autoApprove` (e são removidas caso existam).
- **Idempotência:** Rodar `setup` novamente retorna `already up-to-date` sem duplicar entradas; `uninstall` remove exclusivamente `token-diet-mcp` preservando outros MCPs e chaves do usuário.

---

## Dashboard Web Local (`token-diet ui`)

Inicie um painel editorial dark-mode 100% offline com gráficos em SVG puro, estimativa de economia em USD, filtro por projeto e atualização em tempo real via Server-Sent Events (SSE):

```bash
# Inicia em http://127.0.0.1:4747 e abre o navegador padrão
token-diet ui

# Usar porta preferencial (com fallback automático se ocupada) sem abrir o navegador
token-diet ui --port 4848 --no-open
```

- **Segurança local:** O servidor faz bind estrito em `127.0.0.1` (nunca `0.0.0.0`), valida o header `Host` contra DNS rebinding e não utiliza CDNs externos.
- **Endpoints:** `GET /` (dashboard HTML), `GET /api/stats?project=...&model=...`, `GET /api/stream` (SSE observando `~/.token-diet/telemetry.json`) e `GET /api/health`.
- **Tarifas customizadas:** Crie `~/.token-diet/pricing.json` (`{ "<id>": { "label": "Meu Modelo", "usdPerMTok": 2.5 } }`) para adicionar ou sobrescrever tarifas por 1M de tokens de entrada.

---

## Executando a Suíte de Testes End-to-End

```bash
npm run build
npm test
```

O script `test-runner.ts` executa **19 baterias end-to-end** em uma pasta temporária isolada, cobrindo AST (`web-tree-sitter` WASM), cache semântico SHA-256, `diet_workspace_map` (filtros, `maxTokens` e cache por `mtime`), `diet_batch_exec` paralelo, proteção anti-zumbi, compressão semântica, memória persistente, telemetria, endpoints do servidor UI (`/api/health`, `/api/stats`, `/api/stream`, fallback de porta) e `setup`/`uninstall` multi-IDE.
