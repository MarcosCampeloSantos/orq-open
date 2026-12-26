import type { WaitingReason } from "@orq-open/shared";

// Registro EM MEMÓRIA da espera de cada agente (queue/dependency/approval/
// subagent). Não há coluna SQLite de propósito: a espera é estado vivo do
// scheduler, derivada a cada tick (fila, gates, semáforo do provider,
// subagentes) — após restart é re-derivada em <1s. O scheduler escreve aqui;
// db/mappers.ts lê para os snapshots (GET /api/state, /api/agents, chat).
export type AgentWaitingState = {
  reason: WaitingReason;
  // Agente de quem se espera (provider da fila / etapa upstream). Null em
  // approval/subagent (não depende de outro agente do app).
  forAgentId: string | null;
  // Fase 3: task em gate quando reason === 'approval' (o banner do chat usa
  // para expor Aprovar/Rejeitar via POST /api/tasks/:id/*). Null nos demais.
  taskId: string | null;
  // Mensagem humana exibida (stateMessage do evento agent.state).
  message: string;
};

const waitingByAgent = new Map<string, AgentWaitingState>();

export function setAgentWaiting(agentId: string, waiting: AgentWaitingState | null): void {
  if (waiting === null) waitingByAgent.delete(agentId);
  else waitingByAgent.set(agentId, waiting);
}

export function getAgentWaiting(agentId: string): AgentWaitingState | null {
  return waitingByAgent.get(agentId) ?? null;
}
