import { APP_NAME, SCHEMA_VERSION, type ServerStatus } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import { countTable } from "../db/index.js";
import { buildStateSnapshot } from "../db/state.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

export function registerStateRoutes(app: FastifyInstance, manager: SidecarManager): void {
  // Providers sempre como ProviderPublic (nunca inclui apiKey).
  app.get("/api/state", async () => buildStateSnapshot());

  // Resumo de saúde para a aba Status: Fastify + side-car (sem paths internos
  // nem senha) + contagens. Detalhes do side-car ficam em /api/sidecar/status.
  app.get("/api/status", async (): Promise<ServerStatus> => {
    const sidecar = manager.status();
    return {
      app: { name: APP_NAME, schemaVersion: SCHEMA_VERSION },
      server: { ok: true, uptimeSec: Math.round(process.uptime()) },
      sidecar: {
        running: sidecar.running,
        ready: sidecar.ready,
        version: sidecar.version,
        pid: sidecar.pid,
        lastError: sidecar.lastError,
      },
      counts: {
        providers: countTable("providers"),
        agents: countTable("agents"),
        demands: countTable("demands"),
        tasks: countTable("tasks"),
      },
    };
  });
}
