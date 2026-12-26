import type { AgentState } from "@orq-open/shared";

// Mapa único de cor/label/prioridade por estado do agente — usado pela cena 3D
// (anel do piso, tela do monitor, badge do rótulo) e pela legenda da HUD.
// Cores em hex (compatíveis com THREE.Color e com Tailwind via arbitrary values).

export type StateVisual = {
  /** Cor base (anel de seleção, badge, partícula de handoff). */
  color: string;
  /** Cor emissiva (tela do monitor, alertas). */
  emissive: string;
  /** Rótulo PT-BR curto. */
  label: string;
  /** Prioridade visual: maior = mais atenção (brilho/escala da estação). */
  priority: number;
};

export const STATE_COLORS: Record<AgentState, StateVisual> = {
  idle: { color: "#64748b", emissive: "#334155", label: "ocioso", priority: 0 },
  queued: { color: "#94a3b8", emissive: "#475569", label: "na fila", priority: 1 },
  thinking: { color: "#22d3ee", emissive: "#0e7490", label: "pensando", priority: 2 },
  coding: { color: "#a78bfa", emissive: "#6d28d9", label: "codando", priority: 2 },
  waiting_approval: { color: "#fbbf24", emissive: "#b45309", label: "aguardando aprovação", priority: 3 },
  blocked: { color: "#fb923c", emissive: "#c2410c", label: "bloqueado", priority: 3 },
  error: { color: "#f87171", emissive: "#b91c1c", label: "erro", priority: 4 },
  handoff: { color: "#818cf8", emissive: "#4338ca", label: "handoff", priority: 2 },
};

const FALLBACK: StateVisual = STATE_COLORS.idle;

export function stateVisual(state: string): StateVisual {
  return STATE_COLORS[state as AgentState] ?? FALLBACK;
}

/** Estados que contam como "agente em atividade" na HUD. */
export function isActiveState(state: string): boolean {
  return state !== "idle";
}
