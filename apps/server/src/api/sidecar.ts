import type { FastifyInstance } from "fastify";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import { syncProvidersFromSidecar } from "../sidecar/syncProviders.js";

export function registerSidecarRoutes(app: FastifyInstance, manager: SidecarManager): void {
  // Status nunca expõe a senha do side-car (apenas estado/paths).
  app.get("/api/sidecar/status", async () => manager.status());

  app.post("/api/sidecar/restart", async (_request, reply) => {
    const status = await manager.restart();
    if (!status.ready) {
      return reply
        .code(502)
        .send({ error: status.lastError ?? "side-car não ficou pronto", status });
    }
    return status;
  });

  app.post("/api/sidecar/sync-providers", async (_request, reply) => {
    const adapter = manager.getAdapter();
    if (!adapter) {
      return reply
        .code(409)
        .send({ error: "side-car não está pronto; inicie ou reinicie antes de sincronizar" });
    }
    try {
      return await syncProvidersFromSidecar(adapter);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(502).send({ error: `falha ao sincronizar provedores: ${message}` });
    }
  });
}
