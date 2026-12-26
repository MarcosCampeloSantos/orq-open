import { APP_NAME, SCHEMA_VERSION, type ServerStatus } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import { countTable } from "../db/index.js";
import { buildStateSnapshot } from "../db/state.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

export function registerStateRoutes(app: FastifyInstance, manager: SidecarManager): void {
  // Providers sempre como ProviderPublic (nunca inclui apiKey); v3: construídos
  // de motor + config isolada + metadados (db/state.ts -> services/modelCatalog.ts).
  app.get("/api/state", async () => buildStateSnapshot());

  // Resumo de saúde para a UI: Fastify + motor de execução (sem paths internos
  // nem senha) + contagens. Detalhes do motor ficam em /api/sidecar/status.
  app.get("/api/status", async (): Promise<ServerStatus> => {
    const engine = manager.status();
    const snapshot = await buildStateSnapshot();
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
