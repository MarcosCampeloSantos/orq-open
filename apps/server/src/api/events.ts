import type { SseEvent } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import { buildStateSnapshot } from "../db/state.js";
import type { Scheduler } from "../scheduler/Scheduler.js";
import type { EventBus } from "../services/EventBus.js";

const HEARTBEAT_MS = 15_000;

// SSE unificado: GET /api/events.
// - Escreve direto em reply.raw (hijack): Fastify não tenta gerenciar a resposta.
// - state.snapshot inicial + fan-out do EventBus + heartbeat ":" a cada 15s.
// - Cleanup no close do request (unsubscribe + clearInterval + end).
export function registerEventRoutes(
  app: FastifyInstance,
  bus: EventBus,
  scheduler: Scheduler,
): void {
  app.get("/api/events", async (request, reply) => {
    reply.hijack();
    const raw = reply.raw;

    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // Tempo de reconexão sugerido ao browser (EventSource).
    raw.write("retry: 3000\n\n");

    const send = (event: SseEvent) => {
      if (raw.writableEnded) return;
      raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    // Snapshot inicial: cliente hidrata sem second round-trip (inclui
    // pendingPermissions/pendingForms ao vivo do scheduler).
    send({
      type: "state.snapshot",
      payload: await buildStateSnapshot(() => scheduler.listAllPendingInteractions()),
    });

    const unsubscribe = bus.addClient(send);
    const heartbeat = setInterval(() => {
      if (!raw.writableEnded) raw.write(": heartbeat\n\n");
    }, HEARTBEAT_MS);

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      if (!raw.writableEnded) raw.end();
    };
    request.raw.on("close", cleanup);
  });
}
