import { createProviderInputSchema, updateProviderInputSchema } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import {
  catalogQuery,
  connectIntegration,
  disconnectIntegration,
  listProviderPublic,
  resolveProviderTarget,
  testConnectivity,
} from "../services/modelCatalog.js";
import {
  createCustomProvider,
  deleteCustomProvider,
  invalidPayload,
  updateProviderConfig,
} from "./models.js";

// Rotas legadas /api/providers: aliases finos sobre os serviços de /api/models
// (fonte única: config isolada do motor + metadados SQLite). Mantidas para
// compatibilidade de clientes antigos — a UI não as consome mais (a aba
// Modelos usa /api/models).

export function registerProviderRoutes(app: FastifyInstance): void {
  // Lista pública ProviderPublic[] — nunca inclui apiKey (só hasApiKey).
  app.get("/api/providers", async () => listProviderPublic());

  // Catálogo de integrações com busca (q) e limite (máx. 500).
  app.get<{ Querystring: { q?: string; limit?: string } }>(
    "/api/providers/catalog",
    async (request, reply) => {
      const result = await catalogQuery(request.query.q ?? "", Number(request.query.limit));
      if ("status" in result) return reply.code(result.status).send({ error: result.error });
      return result;
    },
  );

  // Conecta chave de API de uma integração builtin no motor.
  app.post<{ Params: { id: string }; Body: { key?: string; label?: string } }>(
    "/api/providers/builtin/:id/connect",
    async (request, reply) => {
      const key = typeof request.body?.key === "string" ? request.body.key : "";
      if (!key) {
        return reply.code(400).send({ error: "body.key é obrigatório (string não vazia)" });
      }
      const label =
        typeof request.body?.label === "string" && request.body.label.trim() !== ""
          ? request.body.label.trim()
          : undefined;
      const outcome = await connectIntegration(request.params.id, key, label);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const };
    },
  );

  // Desconecta integração builtin removendo as credenciais armazenadas.
  app.delete<{ Params: { id: string } }>(
    "/api/providers/builtin/:id/disconnect",
    async (request, reply) => {
      const outcome = await disconnectIntegration(request.params.id);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const, removed: outcome.removed };
    },
  );

  // Cria provider custom. Schema legado mapeado para o fluxo novo
  // (models -> modelIds; kind é inferido do id; source precisa ser 'custom').
  app.post("/api/providers", async (request, reply) => {
    const parsed = createProviderInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const input = parsed.data;
    if (input.source !== "custom") {
      return reply.code(400).send({
        error: "POST /api/providers aceita apenas source='custom'; builtin chega via motor/integrações",
      });
    }
    const outcome = await createCustomProvider({
      id: input.id,
      name: input.name,
      baseUrl: input.baseUrl ?? "",
      apiKey: input.apiKey,
      protocol:
        input.protocol === "anthropic-compatible" ? "anthropic-compatible" : "openai-compatible",
      modelIds: input.models?.map((model) => model.id),
    });
    if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
    return reply.code(201).send({ ok: true as const, ...outcome.value });
  });

  // Atualização parcial. Campos legados 'models'/'kind'/'source' são ignorados
  // (edição de modelos agora é por modelo: PATCH /api/models/:providerId/:modelId).
  app.patch<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
    const parsed = updateProviderInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const input = parsed.data;
    const outcome = await updateProviderConfig(request.params.id, {
      name: input.name,
      baseUrl: input.baseUrl ?? undefined,
      apiKey: input.apiKey,
      protocol:
        input.protocol === "openai-compatible" || input.protocol === "anthropic-compatible"
          ? input.protocol
          : undefined,
      maxConcurrency: input.maxConcurrency,
      enabled: input.enabled,
    });
    if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
    return { ok: true as const };
  });

  // Remove provider custom e limpa providerId/modelId/reasoningEffort dos agentes.
  app.delete<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
    const outcome = await deleteCustomProvider(request.params.id);
    if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
    return { deleted: true as const, affectedAgents: outcome.value.affectedAgents };
  });

  // Teste de connectivity + descoberta de modelos (timeout interno 5s).
  app.post<{ Params: { id: string } }>("/api/providers/:id/test", async (request, reply) => {
    const target = resolveProviderTarget(request.params.id);
    if (!target) {
      return reply.code(404).send({
        error: `provider '${request.params.id}' não encontrado para teste (providers de integração não expõem baseUrl)`,
      });
    }
    return await testConnectivity(target);
  });
}
