import { create } from "zustand";
import type { AppStateSnapshot, ChatActivityItem, SseEvent } from "@orq-open/shared";
import { getJson } from "../api";

// Store único do frontend:
// - hidrata com GET /api/state;
// - sincroniza ao vivo via GET /api/events (SSE único, EventSource com
//   reconexão automática — o servidor manda "retry: 3000");
// - indicator de conexão ("connecting" | "connected" | "disconnected").
// task.updated/handoff disparam refetch debounced do snapshot (o evento leva
// só o delta; o registro completo vem do /api/state).

export type ConnectionState = "connecting" | "connected" | "disconnected";

// Ciclo de vida do motor de execução (espelha o enum do evento SSE "engine.status").
export type EngineLifeState = "offline" | "starting" | "ready" | "error";

export type ChatStream = {
  text: string; // buffer de streaming (chat.delta)
  reasoning: string; // buffer de reasoning ao vivo (chat.reasoning)
  running: boolean;
  // Atividades detalhadas do turno atual (chat.activity, upsert por id).
  // A versão persistida do turno vem no histórico (chat_messages.activities_json).
  activities: ChatActivityItem[];
};

export type HandoffItem = {
  fromAgentId: string;
  toAgentId: string;
  taskId: string;
  summary: string;
  at: number;
};

type OrqStore = {
  snapshot: AppStateSnapshot | null;
  hydrating: boolean;
  hydrateError: string | null;
  connection: ConnectionState;
  // Estado de vida do motor de execução (seed via GET /api/status + evento SSE).
  engineStatus: EngineLifeState | null;
  chatStreams: Record<string, ChatStream>;
  // contador por agente: incrementa a cada chat.done (o drawer usa como
  // gatilho para recarregar o histórico persistido).
  chatDoneSeq: Record<string, number>;
  lastHandoffs: HandoffItem[];

  hydrate: () => Promise<void>;
  applyEvent: (event: SseEvent) => void;
  startEvents: () => void;
  resetChatStream: (agentId: string) => void;
  clearChatStream: (agentId: string) => void;
  setEngineStatus: (status: EngineLifeState | null) => void;
  // Remove handoffs com mais de maxAgeMs (usado pelas linhas de handoff 3D).
  pruneHandoffs: (maxAgeMs: number) => void;
};

const EMPTY_STREAM: ChatStream = { text: "", reasoning: "", running: false, activities: [] };

// EventSource singleton: startEvents é idempotente (StrictMode-safe).
let eventSource: EventSource | null = null;
let refetchTimer: ReturnType<typeof setTimeout> | null = null;

export const useOrqStore = create<OrqStore>()((set, get) => ({
  snapshot: null,
  hydrating: false,
  hydrateError: null,
  connection: "connecting",
  engineStatus: null,
  chatStreams: {},
  chatDoneSeq: {},
  lastHandoffs: [],

  hydrate: async () => {
    set({ hydrating: true });
    try {
      const snapshot = await getJson<AppStateSnapshot>("/api/state");
      set({ snapshot, hydrateError: null });
    } catch (err) {
      set({ hydrateError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ hydrating: false });
    }
  },

  applyEvent: (event) => {
    switch (event.type) {
      case "state.snapshot":
        set({ snapshot: event.payload });
        return;

      case "agent.state": {
        const snapshot = get().snapshot;
        if (!snapshot) return;
        const {
          agentId,
          state,
          stateMessage,
          waitingForAgentId,
          waitingReason,
          waitingTaskId,
        } = event.payload;
        set({
          snapshot: {
            ...snapshot,
            agents: snapshot.agents.map((agent) => {
              if (agent.id !== agentId) return agent;
              const next = { ...agent, state };
              // Os 3 campos de exibição viajam juntos no evento (o servidor os
              // publica sempre); aplica IMEDIATAMENTE — o banner de espera e o
              // card de subagentes do drawer reagem no mesmo frame, sem refetch.
              if (stateMessage !== undefined) next.stateMessage = stateMessage ?? null;
              if (waitingForAgentId !== undefined) next.waitingForAgentId = waitingForAgentId ?? null;
              if (waitingReason !== undefined) next.waitingReason = waitingReason ?? null;
              // Fase 3: task em gate (espera 'approval') — o banner oferece
              // Aprovar/Rejeitar direto no chat.
              if (waitingTaskId !== undefined) next.waitingTaskId = waitingTaskId ?? null;
              return next;
            }),
          },
        });
        return;
      }

      case "task.updated": {
        const snapshot = get().snapshot;
        if (snapshot) {
          const { taskId, status, message } = event.payload;
          set({
            snapshot: {
              ...snapshot,
              tasks: snapshot.tasks.map((task) =>
                task.id === taskId
                  ? {
                      ...task,
                      status,
                      errorMessage:
                        status === "blocked" || status === "error" ? message : task.errorMessage,
                    }
                  : task,
              ),
            },
          });
        }
        scheduleRefetch(get);
        return;
      }

      case "handoff":
        set({
          lastHandoffs: [
            { ...event.payload, at: Date.now() },
            ...get().lastHandoffs,
          ].slice(0, 50),
        });
        scheduleRefetch(get);
        return;

      case "chat.delta": {
        const { agentId, delta } = event.payload;
        const streams = get().chatStreams;
        const current = streams[agentId] ?? EMPTY_STREAM;
        set({
          chatStreams: {
            ...streams,
            [agentId]: { ...current, text: current.text + delta, running: true },
          },
        });
        return;
      }

      // Reasoning ao vivo: buffer fica no store (indexado por agente) para
      // sobreviver a fechar/reabrir o drawer no meio do turno. O chat.done
      // (via recarga do histórico + clearChatStream) limpa o buffer.
      case "chat.reasoning": {
        const { agentId, delta } = event.payload;
        const streams = get().chatStreams;
        const current = streams[agentId] ?? EMPTY_STREAM;
        set({
          chatStreams: {
            ...streams,
            [agentId]: { ...current, reasoning: current.reasoning + delta, running: true },
          },
        });
        return;
      }

      // Atividade ao vivo: upsert por id (ciclo input.started -> called ->
      // success/failed). Nova atividade entra no fim; existente é substituída
      // no lugar (ordem cronológica preservada). running=true: atividade só
      // acontece em turno ativo (o scheduler emite por run).
      case "chat.activity": {
        const { agentId, activity } = event.payload;
        const streams = get().chatStreams;
        const current = streams[agentId] ?? EMPTY_STREAM;
        const index = current.activities.findIndex((item) => item.id === activity.id);
        const activities =
          index >= 0
            ? current.activities.map((item, i) => (i === index ? activity : item))
            : [...current.activities, activity];
        set({
          chatStreams: {
            ...streams,
            [agentId]: { ...current, activities, running: true },
          },
        });
        return;
      }

      case "chat.done": {
        const { agentId } = event.payload;
        const streams = get().chatStreams;
        const current = streams[agentId] ?? EMPTY_STREAM;
        set({
          chatStreams: { ...streams, [agentId]: { ...current, running: false } },
          chatDoneSeq: { ...get().chatDoneSeq, [agentId]: (get().chatDoneSeq[agentId] ?? 0) + 1 },
        });
        return;
      }

      case "engine.status":
        set({ engineStatus: event.payload.status });
        return;

      case "log":
        // Logs ficam no servidor (a UI não mantém polling próprio).
        return;
    }
  },

  startEvents: () => {
    if (eventSource) return;
    const source = new EventSource("/api/events");
    eventSource = source;

    source.onopen = () => set({ connection: "connected" });
    source.onerror = () => set({ connection: "disconnected" }); // ES reconecta sozinho
    source.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data) as SseEvent;
        get().applyEvent(event);
      } catch {
        // frame inválido: ignora (heartbeat é comentário, nem chega aqui).
      }
    };
  },

  resetChatStream: (agentId) =>
    set({ chatStreams: { ...get().chatStreams, [agentId]: { ...EMPTY_STREAM } } }),

  clearChatStream: (agentId) =>
    set({ chatStreams: { ...get().chatStreams, [agentId]: { ...EMPTY_STREAM, running: false } } }),

  setEngineStatus: (status) => set({ engineStatus: status }),

  pruneHandoffs: (maxAgeMs) => {
    const cutoff = Date.now() - maxAgeMs;
    const current = get().lastHandoffs;
    const kept = current.filter((item) => item.at >= cutoff);
    // Só re-renderiza se algo realmente expirou.
    if (kept.length !== current.length) set({ lastHandoffs: kept });
  },
}));

// Refetch debounced do snapshot completo (task.updated/handoff são deltas).
function scheduleRefetch(get: () => OrqStore): void {
  if (refetchTimer) clearTimeout(refetchTimer);
  refetchTimer = setTimeout(() => {
    refetchTimer = null;
    void get().hydrate(); // hydrate já trata erro internamente
  }, 400);
}
