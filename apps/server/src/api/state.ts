import { APP_NAME, SCHEMA_VERSION, type ServerStatus } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import { countTable } from "../db/index.js";
import { buildStateSnapshot } from "../db/state.js";
import type { Scheduler } from "../scheduler/Scheduler.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

export function registerStateRoutes(
  app: FastifyInstance,
  manager: SidecarManager,
  scheduler: Scheduler,
): void {
  // Interações ao vivo no snapshot (permissões + perguntas pendentes por
  // agente — memória do scheduler via interactionTracker.ts).
  const liveInteractions = () => scheduler.listAllPendingInteractions();

  // Providers sempre como ProviderPublic (nunca inclui apiKey); v3: construídos
  // de motor + config isolada + metadados (db/state.ts -> services/modelCatalog.ts).
  app.get("/api/state", async () => buildStateSnapshot(liveInteractions));

  // Resumo de saúde para a UI: Fastify + motor de execução (sem paths internos
  // nem senha) + contagens. Detalhes do motor ficam em /api/sidecar/status.
  app.get("/api/status", async (): Promise<ServerStatus> => {
    const engine = manager.status();
    const snapshot = await buildStateSnapshot(liveInteractions);
    return {
      app: { name: APP_NAME, schemaVersion: SCHEMA_VERSION },
      server: { ok: true, uptimeSec: Math.round(process.uptime()) },
      engine: {
        running: engine.running,
        ready: engine.ready,
        version: engine.version,
        pid: engine.pid,
        lastError: engine.lastError,
      },
      counts: {
        providers: snapshot.providers.length,
        agents: countTable("agents"),
        demands: countTable("demands"),
        tasks: countTable("tasks"),
      },
    };
  });
}
