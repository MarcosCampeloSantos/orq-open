// Mensagens humanas de espera do agente (stateMessage do evento agent.state).
// Lógica pura + testável: o scheduler/reconciliação apenas formata e publica.
// Regra de ouro da UI: nenhum termo interno (motor, side-car, provider id
// cru) — sempre nome de agente ou linguagem neutra.

// Fila: o agente tem trabalho pendente mas o semáforo do provider está cheio.
// `holderName` = agente que está segurando a vaga (quando identificável).
export function formatQueueMessage(holderName: string | null): string {
  return holderName
    ? `na fila — aguardando ${holderName} liberar o provider`
    : "na fila — aguardando vaga no provider";
}

// Dependência: a etapa do agente espera uma etapa upstream concluir.
export function formatDependencyMessage(upstreamName: string): string {
  return `aguardando ${upstreamName} concluir`;
}

// Delegação: a origem delegou (tool `delegar`) e encerrou o turno — espera o
// alvo processar a mensagem e devolver o resultado. `holderName` = nome do
// agente alvo (quando identificável); `count` = nº de agentes alvo distintos
// (>1 usa texto plural, sem nome).
export function formatDelegationMessage(holderName: string | null, count: number = 1): string {
  if (count > 1) return `aguardando ${count} agentes responderem`;
  return holderName ? `aguardando ${holderName} responder` : "aguardando outro agente responder";
}

// Gate de aprovação humana.
export function formatApprovalMessage(): string {
  return "aguardando sua aprovação";
}

// Subagentes em execução (sessões filhas da sessão do agente).
// count <= 0 -> null (sem espera: o chamador limpa a mensagem).
export function formatSubagentMessage(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? "aguardando 1 subagente" : `aguardando ${count} subagente(s)`;
}

// Permissão pendente: action do motor (ex.: "edit", "read") + resumo curto do
// primeiro recurso (alvo da permissão — ex.: caminho de arquivo). action
// vazia (frame malformado) cai no texto simples.
export function formatPermissionMessage(action: string, resource: string | null): string {
  if (!action) return "aguardando sua permissão";
  const target = resource ? ` (${action} ${resource})` : ` (${action})`;
  return `aguardando sua permissão${target}`;
}

// Pergunta pendente (formulário): título curto do formulário quando existir.
export function formatQuestionMessage(title: string | null): string {
  return title ? `aguardando sua resposta — ${title}` : "aguardando sua resposta";
}

// Resposta humana de aprovação inline (approval.resolved — tool
// `pedir_aprovacao` do MCP office): mensagem que acorda o agente que pediu.
// Pergunta truncada (texto livre do agente pode ser longo) + decisão +
// feedback opcional (vira contexto do novo turno).
export function formatApprovalReplyMessage(
  pergunta: string,
  decisao: "aprovada" | "rejeitada",
  feedback?: string,
): string {
  const quoted = pergunta.length > 200 ? `${pergunta.slice(0, 200)}…` : pergunta;
  const base = `resposta à sua aprovação ("${quoted}"): ${decisao}`;
  const extra = feedback?.trim();
  return extra ? `${base} — feedback: ${extra}` : base;
}

// Desfecho de uma delegação (turno do alvo terminou — ou a mensagem morreu):
// concluído (texto), falha (erro) ou interrompido pelo usuário.
export type DelegationOutcome =
  | { kind: "done"; text: string | null }
  | { kind: "error"; error: string }
  | { kind: "interrupted" };

// Truncamento do resultado devolvido à origem (mesma família do prompt de
// task: o texto é livre do alvo e pode ser longo — a origem só precisa de
// contexto suficiente para decidir o próximo passo).
const DELEGATION_RESULT_MAX = 2_000;

// Retorno de delegação (tool `delegar` do MCP office): mensagem que acorda a
// ORIGEM com o desfecho do trabalho do alvo. Falha/interrupção também voltam
// — a origem nunca fica esperando para sempre.
export function formatDelegationReplyMessage(targetName: string, outcome: DelegationOutcome): string {
  const head = `retorno da delegação feita a ${targetName}:`;
  if (outcome.kind === "interrupted") return `${head} a tarefa foi interrompida pelo usuário.`;
  if (outcome.kind === "error") return `${head} falhou — ${outcome.error}`;
  const text = outcome.text?.trim();
  if (!text) return `${head} o agente não devolveu texto.`;
  const truncated =
    text.length > DELEGATION_RESULT_MAX
      ? `${text.slice(0, DELEGATION_RESULT_MAX)}…`
      : text;
  return `${head}\n\n${truncated}`;
}
