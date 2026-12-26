import type { BadgeTone } from "./ui";

// Estado do agente -> tom do Badge e rótulo curto (compartilhado pelo card em
// Agentes e pelo header do AgentChatDrawer — mesma cor/mesma palavra em todo
// o site; a cena 3D tem os próprios rótulos em scene/stateColors.ts).
export const AGENT_STATE_TONES: Record<string, BadgeTone> = {
  idle: "neutral",
  queued: "neutral",
  thinking: "cyan",
  coding: "violet",
  waiting_approval: "warning",
  blocked: "orange",
  error: "danger",
  handoff: "accent",
};

export const AGENT_STATE_LABELS: Record<string, string> = {
  idle: "ocioso",
  queued: "na fila",
  thinking: "pensando",
  coding: "codando",
  waiting_approval: "aprovação",
  blocked: "bloqueado",
  error: "erro",
  handoff: "handoff",
};
