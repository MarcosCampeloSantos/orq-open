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
