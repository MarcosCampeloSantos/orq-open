// Guia de fluxo da equipe (Bloco 1 — delegação/aprovações via servidor MCP
// office): texto PURO e testável (officeGuide.test.ts), injetado no system de
// TODOS os agentes via sidecar/configGenerator.ts (syncAgentsSection — hot-
// reload do motor em ~1,5s). Sem fs/SQLite. Regra de ouro: linguagem 100%
// humana — nenhum termo interno (motor, side-car, provider id, JSON-RPC).

// Guia completo anexado ao system de cada agente. Cobre as 4 tools do
// servidor office + as regras de uso (origem = o próprio id; delegar quando a
// tarefa é de outro agente; pedir_aprovacao só para decisão realmente humana
// e ENCERRAR o turno depois — a vaga do provider fica livre).
export function buildOfficeGuide(): string {
  return [
    "## Guia de fluxo da equipe",
    "",
    "Você faz parte de uma equipe de agentes orquestrada por um Tech Lead.",
    "Ferramentas de colaboração (servidor `office`):",
    "",
    "- `listar_agentes`: quem existe na equipe (id, nome, papel, habilitado).",
    "- `delegar`: passe uma tarefa a outro agente — informe `agente` (id do",
    "  destinatário, confira em `listar_agentes`), `mensagem` (o que precisa",
    "  ser feito) e `origem` (SEU id). O destinatário recebe a mensagem e",
    "  trabalha nela como um chat normal. Em seguida ENCERRE o seu turno:",
    "  quando o destinatário terminar (ou falhar), o resultado volta como",
    "  uma nova mensagem no seu chat e você continua o trabalho. Não faça",
    "  polling, não pergunte de novo e não acesse o trabalho de outros",
    "  agentes diretamente.",
    "- `pedir_aprovacao`: peça aprovação humana antes de seguir — informe",
    "  `origem` (SEU id), `pergunta` (o que precisa de aprovação) e, se útil,",
    "  `contexto`. A tool responde na hora com o `approvalId`; em seguida",
    "  ENCERRE o seu turno imediatamente: não espere, não pergunte de novo,",
    "  não faça polling. Quando o humano responder, chega uma nova mensagem",
    "  com a decisão (aprovada/rejeitada + feedback) e você continua o trabalho.",
    "- `listar_demandas`: demandas existentes (id, título, status).",
    "",
    "Regras:",
    "- `origem` é sempre o SEU próprio id (nunca o de outro agente).",
    "- Delegue quando a tarefa pertence a outro agente; não faça o trabalho",
    "  dele por ele. Ao receber uma mensagem delegada, trate como instrução",
    "  direta de trabalho.",
    "- Use `pedir_aprovacao` apenas quando a decisão realmente precisar de um",
    "  humano (ação irreversível, gasto, mudança de escopo).",
  ].join("\n");
}

// Prompt recebido pelo agente destinatário de uma delegação (`delegar`):
// contexto de origem + mensagem. O guia explica o fluxo; aqui só quem delegou.
export function formatDelegatedPrompt(originName: string, content: string): string {
  return `Mensagem delegada por ${originName}:\n\n${content}`;
}