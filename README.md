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

## Tools MCP Disponíveis (7 ferramentas)

1. **`diet_project_memory`**
   - **Parâmetros:** `projectRoot` (string), `action` (`"read" | "upsert"`), `stack?` (string), `keyFiles?` (`Record<string, string>`), `decision?` (string).
   - **Uso:** Carrega ou atualiza o mapa persistente `.agent-memory.json` do projeto em menos de 150 tokens (com detecção automática inicial de `package.json`, `*.csproj`, `*.sln`, `docker-compose.yml`, `tsconfig.json`, `pyproject.toml` e `requirements.txt`).

2. **`diet_read_skeleton`**
   - **Parâmetros:** `filePath` (string), `forceRefresh?` (boolean), `max_tokens?` (number).
   - **Uso:** Extrai skeleton por AST real (`web-tree-sitter` WASM) com assinaturas, atributos/decorators e intervalos `[Lstart-Lend]`. Quando `max_tokens` é informado, aplica degradação progressiva (remove comentários/XML docs → oculta `private`/`internal` → assinaturas públicas compactas). Integrado ao cache semântico SHA-256.

3. **`diet_batch_skeleton`**
   - **Parâmetros:** `paths` (`string[]`), `max_tokens?` (number, padrão `3000`), `forceRefresh?` (boolean).
   - **Uso:** Retorna skeletons de múltiplos arquivos em uma única chamada (reduzindo turnos ao explorar múltiplas camadas de uma feature), respeitando o orçamento `max_tokens` via cache hit/diff semântico e degradação progressiva automática.

4. **`diet_read_symbol`**
   - **Parâmetros:** `filePath` (string), `symbolName` (string), `forceRefresh?` (boolean).
   - **Uso:** Extrai com precisão apenas a classe, método, função ou componente solicitado, incluindo attributes/decorators, até 3 linhas de contexto acima e numeração real de linhas (`123: código`). Em leituras subsequentes sem alteração, retorna `[CACHE HIT - UNCHANGED]`.

5. **`diet_smart_exec`**
   - **Parâmetros:** `command` (string), `cwd` (string).
   - **Uso:** Executa comandos de terminal (`dotnet build`, `npm run build`, `npx tsc`, `pytest`, etc.) filtrando saídas verbosas. Sucesso (Exit 0) retorna confirmação enxuta; falhas retornam exclusivamente mensagens de erro deduplicadas e stack trace resumido.

6. **`diet_compress_file`**
   - **Parâmetros:** `filePath` (string), `queryFocus?` (string).
   - **Uso:** Comprime arquivos JSON extensos, dumps SQL ou documentações longas. Informe `queryFocus` para priorizar tabelas, endpoints ou seções específicas do arquivo.

7. **`diet_token_report`**
   - **Parâmetros:** `projectRoot?` (string).
   - **Uso:** Exibe o relatório consolidado de economia de tokens (chamadas interceptadas, cache hits, tokens brutos vs. enviados, economia por ferramenta e por projeto).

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

## Executando a Suíte de Testes End-to-End

```bash
npm run build
npm test
```

O script `test-runner.ts` cria uma pasta temporária isolada, gera fixtures realistas (`.cs`, `.tsx` e `.json` com 50 objetos), valida economia **>60%** no `extractSkeleton`, **>90%** em cache hits no `extractSymbol`, filtragem de terminal no `smartExec`, **>80%** de compressão no `compressFile`, limites do `.agent-memory.json` e economia combinada **>70%** exibindo o dashboard final de estatísticas.
