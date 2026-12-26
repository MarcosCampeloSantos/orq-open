import type { SseEvent } from "@orq-open/shared";
import { queryRun } from "./index.js";

// Persistência dos eventos SSE (auditoria/replay futuro). O events table já
// existe desde a v1; aqui só gravamos e podamos.
const MAX_EVENTS = 5_000;

export function persistEvent(event: SseEvent): void {
  queryRun(
    "INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)",
    event.type,
    JSON.stringify(event.payload),
    new Date().toISOString(),
  );
  // Poda simples: mantém os mais recentes (evita crescimento sem limite).
  queryRun(
    `DELETE FROM events WHERE id NOT IN (
       SELECT id FROM events ORDER BY id DESC LIMIT ?
     )`,
    MAX_EVENTS,
  );
}
