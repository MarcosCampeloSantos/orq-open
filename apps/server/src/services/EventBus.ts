import type { SseEvent } from "@orq-open/shared";
import { persistEvent } from "../db/events.js";

export type SseClient = (event: SseEvent) => void;
export type InternalListener = (event: SseEvent) => void;

// Hub único de eventos: persiste em `events` (auditoria) e faz fan-out para
// clientes SSE (GET /api/events) e ouvintes internos (scheduler/orchestrator).
// Falha em um cliente/ouvinte nunca derruba os demais.
export class EventBus {
  private readonly clients = new Set<SseClient>();
  private readonly listeners = new Set<InternalListener>();

  // Streams de alta frequência / dados voláteis: fan-out sim, persistência não
  // (as respostas finais e as atividades do turno vão para chat_messages —
  // gravar cada frame aqui só inflaria a tabela de eventos sem auditoria nova).
  private static readonly NON_PERSISTED = new Set<string>([
    "chat.delta",
    "chat.reasoning",
    "chat.activity",
    // Interações ao vivo (permissões + perguntas): estado volátil re-derivável
    // dos frames + GETs de listagem (hidratação via GET /api/state).
    "interaction.permission.asked",
    "interaction.permission.resolved",
    "interaction.form.created",
    "interaction.form.resolved",
    // Aprovações inline (MCP office `pedir_aprovacao`): estado volátil do
    // approvalTracker (sobrevive ao turno, some no restart) — snapshot +
    // fan-out bastam; gravar cada pedido/resposta inflaria a auditoria sem
    // valor (a decisão em si vira mensagem de chat persistida no reply).
    "approval.requested",
    "approval.resolved",
  ]);

  publish(event: SseEvent): void {
    if (!EventBus.NON_PERSISTED.has(event.type)) {
      try {
        persistEvent(event);
      } catch {
        // persistência é melhor esforço: nunca bloqueia o fan-out.
      }
    }
    for (const client of this.clients) {
      try {
        client(event);
      } catch {
        // cliente morto: cleanup acontece no close do request.
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ouvinte interno isolado.
      }
    }
  }

  addClient(client: SseClient): () => void {
    this.clients.add(client);
    return () => {
      this.clients.delete(client);
    };
  }

  onEvent(listener: InternalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
