import type { AgentConfig, WaitingReason } from "@orq-open/shared";
import { stateVisual, type StateVisual } from "./stateColors";

// Visual de ESPERA AO VIVO do agente no escritório (balão 3D do AgentDesk +
// card 2D do OfficeTab): quando o scheduler publica o motivo da espera
// (waitingReason via agent.state), o badge passa a mostrar a mensagem humana
// (stateMessage, ex.: "aguardando devops responder") na cor do motivo, em vez
// do rótulo do estado ("ocioso" etc.). Sem waitingReason, vale o stateVisual
// atual — a espera é um OVERLAY sobre o estado, não um estado novo.
//
// Família de cores = a mesma do WAITING_META do AgentStatusBanner (chat):
// delegação esmeralda, aprovação/permissão âmbar, fila céu, dependência
// violeta, subagentes ciano, pergunta índigo. Lá os tons são classes Tailwind
// (*-400); aqui são hex (compatíveis com THREE.Color e com style inline) —
// duplicação proposital: o banner do chat já funciona com as classes dele e
// não foi tocado (auditoria da demanda: o caminho SSE -> store -> banner está
// correto; o gap de visibilidade era o escritório).

export type WaitingVisual = {
  /** Rótulo PT-BR curto do motivo (fallback quando não há stateMessage). */
  label: string;
  /** Cor base (badge, anel do piso, tinta da estação). */
  color: string;
  /** Cor emissiva (tela do monitor, brilho). */
  emissive: string;
  /** Prioridade visual: espera > idle, sem ultrapassar o trabalho ativo. */
  priority: number;
};

export const WAITING_VISUAL: Record<WaitingReason, WaitingVisual> = {
  queue: { label: "fila", color: "#38bdf8", emissive: "#0369a1", priority: 1 },
  dependency: { label: "dependência", color: "#a78bfa", emissive: "#6d28d9", priority: 1 },
  approval: { label: "aprovação", color: "#fbbf24", emissive: "#b45309", priority: 1 },
  // Delegação pendente: a origem encerrou o turno esperando o alvo responder
  // (tool `delegar`). Esmeralda = colaboração em andamento (mesma família do
  // banner do chat).
  delegation: { label: "delegação", color: "#34d399", emissive: "#047857", priority: 1 },
  subagent: { label: "subagentes", color: "#22d3ee", emissive: "#0e7490", priority: 1 },
  permission: { label: "permissão", color: "#fbbf24", emissive: "#b45309", priority: 1 },
  question: { label: "pergunta", color: "#818cf8", emissive: "#4338ca", priority: 1 },
};

/** Visual de espera do agente: null quando waitingReason não está preenchido. */
export function agentWaitingVisual(agent: AgentConfig): WaitingVisual | null {
  const reason = agent.waitingReason;
  return reason ? (WAITING_VISUAL[reason] ?? null) : null;
}

/**
 * Visual do badge/estação do agente: estado base + overlay de espera.
 * Com waitingReason preenchido: label = mensagem humana (stateMessage;
 * fallback = rótulo do motivo), cores da família do motivo e prioridade >=
 * idle (chama atenção sem gritar mais que o trabalho ativo). Sem
 * waitingReason: devolve o stateVisual do estado, inalterado.
 */
export function deskVisual(agent: AgentConfig): StateVisual {
  const base = stateVisual(agent.state);
  const waiting = agentWaitingVisual(agent);
  if (!waiting) return base;
  return {
    ...base,
    color: waiting.color,
    emissive: waiting.emissive,
    label: agent.stateMessage || waiting.label,
    priority: Math.max(base.priority, waiting.priority),
  };
}