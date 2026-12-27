import { create } from "zustand";
import type {
  AppStateSnapshot,
  ApprovalRequest,
  ChatActivityItem,
  PermissionRequest,
  QuestionForm,
  SseEvent,
} from "@orq-open/shared";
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
  // Interações ao vivo aguardando resposta do usuário, por agentId
  // (deduplicadas por id). Fonte: hidratação do snapshot + fatia do chat +
  // eventos interaction.* — o badge do Escritório e o modal já refletem os
  // pedidos ativos logo após o F5, sem abrir nenhum chat.
  pendingPermissions: Record<string, PermissionRequest[]>;
  pendingForms: Record<string, QuestionForm[]>;
  // Aprovações inline pedidas pelos agentes ao humano (bucket volátil do
  // servidor): mesmo ciclo de vida das demais interações (asked -> card,
  // resolved -> remove). Somem no restart do servidor (o agente re-pede).
  pendingApprovals: Record<string, ApprovalRequest[]>;

  hydrate: () => Promise<void>;
  applyEvent: (event: SseEvent) => void;
  startEvents: () => void;
  resetChatStream: (agentId: string) => void;
  clearChatStream: (agentId: string) => void;
  setEngineStatus: (status: EngineLifeState | null) => void;
  // Sincroniza a fatia de interações de UM agente (chamado ao carregar
  // GET /api/agents/:id/chat — o drawer é a fonte mais fresca do agente
  // aberto; o snapshot global cobre os demais).
  syncAgentInteractions: (
    agentId: string,
    permissions: PermissionRequest[],
    forms: QuestionForm[],
    approvals: ApprovalRequest[],
  ) => void;
  // Remove handoffs com mais de maxAgeMs (usado pelas linhas de handoff 3D).
  pruneHandoffs: (maxAgeMs: number) => void;
};

const EMPTY_STREAM: ChatStream = { text: "", reasoning: "", running: false, activities: [] };

// Upsert por id: o mesmo item pode chegar repetido (reentrega de frame /
// refetch); substitui no lugar e preserva a ordem de chegada.
function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const index = list.findIndex((candidate) => candidate.id === item.id);
  if (index >= 0) return list.map((candidate, i) => (i === index ? item : candidate));
  return [...list, item];
}

// Remove por id (interaction.*.resolved): devolve a lista sem o item.
function removeById<T extends { id: string }>(list: T[], id: string): T[] {
  return list.filter((candidate) => candidate.id !== id);
}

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
  pendingPermissions: {},
  pendingForms: {},
  pendingApprovals: {},

  hydrate: async () => {
    set({ hydrating: true });
    try {
      const snapshot = await getJson<AppStateSnapshot>("/api/state");
      // As interações pendentes viajam DENTRO do snapshot: hidratar por aqui é
      // o que faz badge e modal já listarem pedidos ativos após o F5.
      set({
        snapshot,
        pendingPermissions: snapshot.pendingPermissions,
        pendingForms: snapshot.pendingForms,
        pendingApprovals: snapshot.pendingApprovals,
        hydrateError: null,
      });
    } catch (err) {
      set({ hydrateError: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ hydrating: false });
    }
  },

  applyEvent: (event) => {
    switch (event.type) {
      case "state.snapshot":
        set({
          snapshot: event.payload,
          pendingPermissions: event.payload.pendingPermissions,
          pendingForms: event.payload.pendingForms,
          pendingApprovals: event.payload.pendingApprovals,
        });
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

      // Interações ao vivo (permissões + perguntas): asked/created trazem o
      // item completo (upsert por id); resolved traz só o id (remove o card).
      case "interaction.permission.asked": {
        const { agentId, request } = event.payload;
        const current = get().pendingPermissions[agentId] ?? [];
        set({
          pendingPermissions: {
            ...get().pendingPermissions,
            [agentId]: upsertById(current, request),
          },
        });
        return;
      }

      case "interaction.permission.resolved": {
        const { agentId, requestId } = event.payload;
        const current = get().pendingPermissions[agentId];
        if (!current) return;
        set({
          pendingPermissions: {
            ...get().pendingPermissions,
            [agentId]: removeById(current, requestId),
          },
        });
        return;
      }

      case "interaction.form.created": {
        const { agentId, form } = event.payload;
        const current = get().pendingForms[agentId] ?? [];
        set({
          pendingForms: {
            ...get().pendingForms,
            [agentId]: upsertById(current, form),
          },
        });
        return;
      }

      case "interaction.form.resolved": {
        const { agentId, formId } = event.payload;
        const current = get().pendingForms[agentId];
        if (!current) return;
        set({
          pendingForms: {
            ...get().pendingForms,
            [agentId]: removeById(current, formId),
          },
        });
        return;
      }

      // Aprovações inline (pedido direto do agente ao humano): asked traz o
      // item completo (upsert por id); resolved traz só o id + decisão (remove
      // o card). Mesma vida das permissões/perguntas — sobrevive ao fim do
      // turno do agente (o turno já encerrou quando o pedido foi feito).
      case "approval.requested": {
        const { agentId, approval } = event.payload;
        const current = get().pendingApprovals[agentId] ?? [];
        set({
          pendingApprovals: {
            ...get().pendingApprovals,
            [agentId]: upsertById(current, approval),
          },
        });
        return;
      }

      case "approval.resolved": {
        const { agentId, approvalId } = event.payload;
        const current = get().pendingApprovals[agentId];
        if (!current) return;
        set({
          pendingApprovals: {
            ...get().pendingApprovals,
            [agentId]: removeById(current, approvalId),
          },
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

  syncAgentInteractions: (agentId, permissions, forms, approvals) =>
    set((state) => ({
      pendingPermissions: { ...state.pendingPermissions, [agentId]: permissions },
      pendingForms: { ...state.pendingForms, [agentId]: forms },
      pendingApprovals: { ...state.pendingApprovals, [agentId]: approvals },
    })),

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
