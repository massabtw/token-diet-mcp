/**
 * Supported IDE / agent target formats for generated Token Diet rules files.
 */
export type AgentRulesTarget = "antigravity" | "cursor" | "claude";

interface TargetProfile {
  readonly title: string;
  readonly filename: string;
  readonly audienceNote: string;
  readonly extraDirective: string;
}

const TARGET_PROFILES: Record<AgentRulesTarget, TargetProfile> = {
  antigravity: {
    title: "# Token Diet MCP — Regras Obrigatórias para Antigravity Pro",
    filename: ".antigravityrules",
    audienceNote:
      "Configurado para Antigravity Pro (modelos Argon, Carbon, Hydrogen e 3.8 Flash) e agentes compatíveis via MCP.",
    extraDirective:
      "Em fluxos multi-step do Antigravity (planejamento, edição e verificação), priorize chamadas cirúrgicas de MCP antes de usar ferramentas nativas de leitura completa ou terminal sem filtro.",
  },
  cursor: {
    title: "# Token Diet MCP — Regras Obrigatórias para Cursor & GitHub Copilot",
    filename: ".cursorrules",
    audienceNote:
      "Configurado para Cursor Composer/Agent, GitHub Copilot Workspace e fluxos assistidos por MCP.",
    extraDirective:
      "Antes de anexar arquivos inteiros ao contexto do chat (@file), utilize as tools do servidor MCP `token-diet` para obter apenas assinaturas, símbolos ou resumos comprimidos.",
  },
  claude: {
    title: "# Token Diet MCP — Regras Obrigatórias para Claude Code & Copilot",
    filename: "CLAUDE.md",
    audienceNote:
      "Configurado para Claude Code, Antigravity Pro (Argon, Carbon, Hydrogen, 3.8 Flash), Cursor e GitHub Copilot via MCP (`token-diet`).",
    extraDirective:
      "Evite comandos shell diretos para leitura (`cat`, `Get-Content`) ou builds não filtrados sempre que uma tool `diet_*` equivalente estiver disponível no servidor MCP `token-diet`.",
  },
};

/**
 * Generates strict Token Diet MCP rules tailored for Antigravity, Cursor, or Claude Code / Copilot.
 */
export function generateAgentRules(target: AgentRulesTarget): string {
  const profile = TARGET_PROFILES[target];
  if (!profile) {
    throw new Error(`Unsupported agent rules target: ${String(target)}`);
  }

  return `${profile.title}

> ${profile.audienceNote}
> Compatibilidade universal: Antigravity Pro (Argon, Carbon, Hydrogen, 3.8 Flash), Cursor, Claude Code e GitHub Copilot.

## Protocolo Obrigatório de Economia de Tokens

Este projeto utiliza o servidor MCP **token-diet** (\`.vscode/mcp.json\`). Você DEVE seguir rigorosamente as 7 regras abaixo em TODAS as tarefas para reduzir entre 60% e 90% do consumo de tokens de entrada e evitar poluição da janela de contexto:

### REGRA 1 — Memória Persistente do Projeto e Mapa do Workspace (Início Obrigatório)
- **REGRA 1:** Sempre inicie qualquer tarefa chamando a tool MCP \`diet_project_memory\` com \`action="read"\` antes de listar pastas ou buscar arquivos.
- Passe o caminho raiz absoluto do projeto em \`projectRoot\`. Isso carrega a stack, arquivos-chave e decisões arquiteturais em menos de 150 tokens, evitando scans exploratórios caros.
- **Projeto novo/desconhecido:** Logo após \`diet_project_memory\`, chame **\`diet_workspace_map\`** (padrão \`maxDepth=4\`, \`maxTokens=1500\`) para obter a árvore compacta do repositório (já filtrando \`node_modules\`, \`bin\`, \`obj\`, \`dist\`, \`.gitignore\` e segredos), em vez de listar pastas recursivamente (\`ls -R\`, \`tree\`, \`Get-ChildItem -Recurse\`).

### REGRA 2 — Leitura Cirúrgica por AST e Batch Skeleton (Proibida Leitura Integral)
- **REGRA 2:** É estritamente proibido ler arquivos de código inteiros (>80 linhas) diretamente.
- **Exploração multi-camada:** Ao explorar múltiplas camadas de uma feature (ex.: Controller + Service + Repository + DTO + Component), prefira **\`diet_batch_skeleton\`** passando todos os caminhos em \`paths\` (com \`max_tokens\` opcional, padrão \`3000\`) para obter todos os skeletons em uma única chamada e evitar turnos extras.
- **Arquivo único e método alvo:** Para um único arquivo use \`diet_read_skeleton\` (com \`max_tokens\` opcional quando houver restrição de orçamento) e depois chame \`diet_read_symbol\` apenas no método/classe que precisa alterar.
- Use o intervalo de linhas (\`[Lstart-Lend]\`) e as linhas numeradas retornadas por \`diet_read_symbol\` para aplicar edições precisas sem carregar código morto ou irrelevante.

### REGRA 3 — Cache de Sessão, Diff Semântico e Prevenção de Releitura
- **REGRA 3:** Nunca releia um arquivo que já foi lido na mesma sessão.
- As tools \`diet_read_skeleton\`, \`diet_batch_skeleton\` e \`diet_read_symbol\` mantêm cache persistente por hash SHA-256 e retornam \`[CACHE HIT - UNCHANGED]\` ou diffs unificados \`[UPDATED - SEMANTIC DIFF]\` (mostrando apenas o bloco alterado e o símbolo afetado) quando o arquivo muda pouco. Confie no conteúdo já carregado e use \`forceRefresh: true\` apenas quando estritamente necessário.

### REGRA 4 — Filtragem Inteligente de Terminal, Builds, Testes e Batch Exec
- **REGRA 4:** Para executar builds, testes ou linters (\`dotnet build\`, \`npm run build\`, \`npx tsc\`, \`pytest\`), use obrigatoriamente a tool \`diet_smart_exec\` para filtrar logs verbosos (com proteção anti-zumbi contra processos órfãos e \`timeoutMs\` configurável).
- **Múltiplos comandos independentes:** Ao rodar várias inspeções ou checagens independentes (ex.: \`git status\`, \`git log -n 5\`, \`npx tsc --noEmit\`, \`npm test\`), prefira **\`diet_batch_exec\`** em uma única chamada (\`commands[]\`, \`maxConcurrency\` padrão \`4\`) em vez de várias chamadas sequenciais, reduzindo turnos.
- Em execuções bem-sucedidas (Exit 0), o log verboso é suprimido automaticamente; em falhas (Exit != 0), apenas erros reais e até 5 linhas de stack trace são enviados ao modelo.

### REGRA 5 — Compressão Semântica de Dados e Documentos
- **REGRA 5:** Para ler JSONs grandes, dumps SQL ou documentações longas, use \`diet_compress_file\`.
- Informe \`queryFocus\` sempre que estiver procurando uma tabela, endpoint, configuração ou regra específica para extrair somente os trechos relevantes e o schema estrutural.

### REGRA 6 — Atualização Contínua do Mapa Arquitetural
- **REGRA 6:** Ao concluir alterações arquiteturais ou criar arquivos importantes, atualize o mapa chamando \`diet_project_memory\` com \`action="upsert"\`.
- Registre novos \`keyFiles\`, atualize \`stack\` se houver mudança relevante e adicione \`decision\` concisas para preservar o contexto entre sessões.

### REGRA 7 — Consulta Web Enxuta e Segura
- **REGRA 7:** Ao consultar documentações online, issues ou páginas técnicas via URL, use \`diet_web_fetch\` em vez de puxar HTML bruto ou respostas não filtradas.
- Informe \`focusQuery\` sempre que buscar um tópico, API ou seção específica, mantendo \`maxTokens\` enxuto (padrão \`2000\`).

---

## Diretriz Operacional (${profile.filename})
- ${profile.extraDirective}
- Para auditar o total de tokens economizados na sessão ou no projeto, utilize \`diet_token_report\` ou execute \`token-diet stats\` no terminal.
`;
}
