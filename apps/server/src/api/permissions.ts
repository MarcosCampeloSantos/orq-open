import type { SavedPermission } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import { listDemands } from "../db/demands.js";
import type { SidecarHttpError, SidecarSavedPermission } from "../opencode/OpencodeAdapter.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

// Permissões salvas ("always") do motor v2.6.7 — GET /api/permission/saved e
// DELETE /api/permission/saved/{id}. Sem SQLite próprio: o motor é a fonte.
//
// GET /api/permissions/saved:
// - ?directory=<caminho>: consulta SOMENTE esse location.
// - Sem query: workspace isolado padrão (sidecar.status().workspaceDir) + os
//   repoPath DISTINTOS das demandas. Erro isolado de um location (repoPath
//   morto, permissão negada...) não derruba a listagem: aquele location fica
//   de fora. Dedup por id (a mesma permissão pode aparecer em mais de um
//   location) e `directory` preenchido em cada item (a UI agrupa por projeto
//   e o DELETE sabe onde buscar).
// - Motor offline (sem adapter) -> 503.
//
// DELETE /api/permissions/saved/:savedId:
// - ?directory=<caminho> opcional; sem ele, tenta os mesmos locations do GET
//   (workspace + repoPaths) e apaga do primeiro que aceitar.
// - Motor sem a permissão (404) -> 404 limpo (nunca 500); offline -> 503;
//   sucesso -> { ok: true }.

function toSavedPermission(item: SidecarSavedPermission, directory: string): SavedPermission {
  return {
    id: item.id,
    projectId: item.projectID ?? "",
    action: item.action ?? "",
    resource: item.resource ?? "",
    directory,
    createdAt: item.time?.created ?? 0,
    updatedAt: item.time?.updated ?? 0,
  };
}

// Locations a consultar: workspace isolado + repoPath distintos das demandas.
function candidateDirectories(manager: SidecarManager): string[] {
  const dirs = [manager.status().workspaceDir];
  for (const demand of listDemands()) {
    const repo = demand.repoPath;
    if (repo && !dirs.includes(repo)) dirs.push(repo);
  }
  return dirs;
}

function isHttpError(error: unknown, status: number): boolean {
  return (error as SidecarHttpError)?.status === status;
}

export function registerPermissionRoutes(app: FastifyInstance, manager: SidecarManager): void {
  app.get<{ Querystring: { directory?: string } }>("/api/permissions/saved", async (request, reply) => {
    const adapter = manager.getAdapter();
    if (!adapter) {
      return reply.code(503).send({ error: "motor indisponível — permissões salvas inacessíveis" });
    }

    const queryDirectory = typeof request.query.directory === "string" ? request.query.directory.trim() : "";
    const directories = queryDirectory ? [queryDirectory] : candidateDirectories(manager);

    const byId = new Map<string, SavedPermission>();
    for (const directory of directories) {
      try {
        const items = await adapter.listSavedPermissions(directory);
        for (const item of items) {
          // Dedup por id: primeiro location vence (workspace antes dos repoPaths).
          if (!byId.has(item.id)) byId.set(item.id, toSavedPermission(item, directory));
        }
      } catch {
        // Erro isolado de um location não derruba a listagem dos demais.
        // Com ?directory explícito a falha também é suprimida (lista vazia) —
        // a UI trata "nenhuma permissão" como estado normal.
      }
    }

    return { permissions: [...byId.values()] };
  });

  app.delete<{ Params: { savedId: string }; Querystring: { directory?: string } }>(
    "/api/permissions/saved/:savedId",
    async (request, reply) => {
      const adapter = manager.getAdapter();
      if (!adapter) {
        return reply.code(503).send({ error: "motor indisponível — permissão salva não removida" });
      }

      const savedId = request.params.savedId;
      const queryDirectory = typeof request.query.directory === "string" ? request.query.directory.trim() : "";
      const directories = queryDirectory ? [queryDirectory] : candidateDirectories(manager);

      let lastError: unknown = null;
      for (const directory of directories) {
        try {
          await adapter.deleteSavedPermission(savedId, directory);
          return { ok: true };
        } catch (error) {
          lastError = error;
          // 404 = este location não conhece a permissão: tenta o próximo.
          // Outros erros (400/5xx/transporte) também seguem adiante — o alvo
          // pode estar em outro repoPath; se TODOS falharem, decidimos abaixo.
        }
      }

      // Todos os locations falharam: 404 limpo se o motor disse "não existe";
      // caso contrário 502 (o app é intermediário, não a origem do erro).
      if (isHttpError(lastError, 404)) {
        return reply.code(404).send({ error: `permissão salva '${savedId}' não encontrada no motor` });
      }
      return reply.code(502).send({
        error: `falha ao remover permissão salva '${savedId}': ${String(lastError)}`,
      });
    },
  );
}
