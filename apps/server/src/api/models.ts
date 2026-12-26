import {
  connectIntegrationInputSchema,
  createCustomModelInputSchema,
  testModelInputSchema,
  updateModelInputSchema,
  updateModelProviderInputSchema,
  type CreateCustomModelInput,
  type UpdateModelInput,
  type UpdateModelProviderInput,
} from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  clearAgentsReferencingProvider,
  clearAgentsUsingModel,
  deleteProviderMeta,
  ensureProviderMeta,
  getProviderMeta,
} from "../db/providers.js";
import {
  catalogQuery,
  connectIntegration,
  disconnectIntegration,
  engineAdapter,
  isolatedHome,
  listModelCards,
  resolveProviderTarget,
  testConnectivity,
} from "../services/modelCatalog.js";
import {
  discoveredModelEntry,
  protocolToPackage,
  readIsolatedConfig,
  removeModelEntry,
  removeProviderEntry,
  upsertProviderEntry,
  writeIsolatedConfig,
  type EncodedProvider,
} from "../sidecar/configGenerator.js";

// Rotas da aba Modelos: fonte única = config isolada do motor + catálogo
// carregado pelo motor + metadados próprios no SQLite (max_concurrency/enabled).
// Mutações apenas escrevem no arquivo isolado — o motor faz hot-reload em
// ~1,5s (verificado empiricamente); NENHUMA rota reinicia o motor.

type ZodIssuesShape = {
  issues: { path: (string | number | symbol)[]; message: string }[];
};

export function invalidPayload(reply: FastifyReply, error: ZodIssuesShape) {
  return reply.code(400).send({
    error: "Payload inválido",
    issues: error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Outcome<T> = { ok: true; value: T } | { status: number; error: string };
type SimpleOutcome = { ok: true } | { status: number; error: string };

function slugify(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "custom";
}

// Slug livre na config isolada (colisão ganha sufixo numérico).
function uniqueCustomId(base: string): string {
  const doc = readIsolatedConfig(isolatedHome());
  const existing = new Set(Object.keys(doc?.providers ?? {}));
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

// POST /api/models/custom — também reutilizado pelo alias POST /api/providers.
// Sem modelIds explícitos: descobre via teste de connectivity (timeout 5s);
// falha ou nada descoberto -> 422.
export async function createCustomProvider(
  input: CreateCustomModelInput,
): Promise<Outcome<{ id: string; models: string[] }>> {
  const home = isolatedHome();
  const id = input.id ? input.id : uniqueCustomId(slugify(input.name ?? "custom-model"));

  const doc = readIsolatedConfig(home);
  if (doc?.providers?.[id]) {
    return { status: 409, error: `provider '${id}' já existe` };
  }

  let modelIds = input.modelIds ?? [];
  if (modelIds.length === 0) {
    const probe = await testConnectivity({
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      protocol: input.protocol,
    });
    if (!probe.ok) {
      return { status: 422, error: `não foi possível descobrir modelos: ${probe.error ?? "erro desconhecido"}` };
    }
    if (probe.discoveredModels.length === 0) {
      return { status: 422, error: "conectividade OK, mas nenhum modelo descoberto em <baseUrl>/models" };
    }
    modelIds = probe.discoveredModels;
  }

  const settings: Record<string, string> = { baseURL: input.baseUrl };
  if (input.apiKey) settings.apiKey = input.apiKey;
  const entry: EncodedProvider = {
    package: protocolToPackage(input.protocol ?? "openai-compatible"),
    name: input.name ?? id,
    settings,
    models: Object.fromEntries(modelIds.map((modelId) => [modelId, discoveredModelEntry(modelId)])),
  };
  upsertProviderEntry(home, id, entry);
  ensureProviderMeta(id);

  return { ok: true, value: { id, models: modelIds } };
}

// PATCH /api/models/:providerId — metadados SQLite (qualquer provider) +
// campos de config (somente custom; builtin é gerenciado pelo motor/integrações).
export async function updateProviderConfig(
  providerId: string,
  input: UpdateModelProviderInput,
): Promise<SimpleOutcome> {
  const home = isolatedHome();
  const doc = readIsolatedConfig(home);
  const entry = doc?.providers?.[providerId];
  const meta = getProviderMeta(providerId);

  const hasConfigFields =
    input.name !== undefined ||
    input.baseUrl !== undefined ||
    input.apiKey !== undefined ||
    input.protocol !== undefined;
  const hasMetaFields = input.maxConcurrency !== undefined || input.enabled !== undefined;
  if (!hasConfigFields && !hasMetaFields) {
    return { status: 400, error: "nenhum campo para atualizar" };
  }

  if (hasConfigFields && !entry) {
    if (!meta) return { status: 404, error: `provider '${providerId}' não encontrado` };
    return {
      status: 409,
      error: `provider '${providerId}' é de integração — name/baseUrl/apiKey são gerenciados pelo motor`,
    };
  }
  if (input.baseUrl !== undefined && input.baseUrl === "") {
    return { status: 400, error: "baseUrl não pode ser vazia" };
  }

  if (hasMetaFields) {
    ensureProviderMeta(providerId, {
      maxConcurrency: input.maxConcurrency,
      enabled: input.enabled,
    });
  }

  if (entry && doc) {
    const settings = { ...entry.settings };
    if (input.baseUrl !== undefined) settings.baseURL = input.baseUrl;
    if (input.apiKey !== undefined) {
      // undefined preserva; null limpa; string substitui. Nunca volta à resposta.
      if (input.apiKey === null) delete settings.apiKey;
      else settings.apiKey = input.apiKey;
    }
    const updated = { ...entry, settings };
    if (input.name !== undefined) updated.name = input.name;
    if (input.protocol !== undefined) updated.package = protocolToPackage(input.protocol);
    doc.providers = { ...(doc.providers ?? {}), [providerId]: updated };
    writeIsolatedConfig(home, doc);
  }

  return { ok: true };
}

// PATCH /api/models/:providerId/:modelId — edição de um modelo custom.
export function updateCustomModel(
  providerId: string,
  modelId: string,
  input: UpdateModelInput,
): SimpleOutcome {
  const home = isolatedHome();
  const doc = readIsolatedConfig(home);
  const entry = doc?.providers?.[providerId];
  const model = entry?.models?.[modelId];
  if (!entry || !model) {
    return {
      status: 404,
      error: `modelo '${modelId}' do provider '${providerId}' não encontrado (apenas modelos custom são editáveis)`,
    };
  }

  if (input.name !== undefined) model.name = input.name;
  if (input.limit?.context !== undefined || input.limit?.output !== undefined) {
    model.limit = {
      context: input.limit?.context ?? model.limit.context,
      output: input.limit?.output ?? model.limit.output,
    };
  }
  if (input.capabilities?.input !== undefined) {
    model.capabilities = { ...model.capabilities, input: input.capabilities.input };
  }

  writeIsolatedConfig(home, doc!);
  return { ok: true };
}

// DELETE /api/models/:providerId/:modelId — remove o modelo do arquivo; se era
// o último, o provider sai junto. Agentes que usavam o modelo/provider são limpos.
export function deleteCustomModel(
  providerId: string,
  modelId: string,
): Outcome<{ providerRemoved: boolean; affectedAgents: number }> {
  const home = isolatedHome();
  const result = removeModelEntry(home, providerId, modelId);
  if (result === "not-found") {
    return {
      status: 404,
      error: `modelo '${modelId}' do provider '${providerId}' não encontrado (apenas modelos custom são removíveis)`,
    };
  }
  if (result === "provider-empty") {
    const affectedAgents = clearAgentsReferencingProvider(providerId);
    deleteProviderMeta(providerId);
    return { ok: true, value: { providerRemoved: true, affectedAgents } };
  }
  const affectedAgents = clearAgentsUsingModel(providerId, modelId);
  return { ok: true, value: { providerRemoved: false, affectedAgents } };
}

// DELETE /api/models/:providerId — remove o provider custom inteiro.
export function deleteCustomProvider(
  providerId: string,
): Outcome<{ affectedAgents: number }> {
  const home = isolatedHome();
  const doc = readIsolatedConfig(home);
  if (!doc?.providers?.[providerId]) {
    const meta = getProviderMeta(providerId);
    if (meta) {
      return {
        status: 409,
        error: `provider '${providerId}' é de integração — desconecte as credenciais pelo catálogo`,
      };
    }
    return { status: 404, error: `provider '${providerId}' não encontrado` };
  }
  removeProviderEntry(home, providerId);
  const affectedAgents = clearAgentsReferencingProvider(providerId);
  deleteProviderMeta(providerId);
  return { ok: true, value: { affectedAgents } };
}

export function registerModelRoutes(app: FastifyInstance): void {
  // Cards da aba Modelos (fonte única: motor + config isolada + metadados).
  app.get("/api/models", async () => listModelCards());

  // Catálogo de integrações com busca (q) e limite (máx. 500).
  app.get<{ Querystring: { q?: string; limit?: string } }>(
    "/api/models/catalog",
    async (request, reply) => {
      const result = await catalogQuery(request.query.q ?? "", Number(request.query.limit));
      if ("status" in result) return reply.code(result.status).send({ error: result.error });
      return result;
    },
  );

  // Cadastro de modelo custom (URL + chave opcional).
  app.post("/api/models/custom", async (request, reply) => {
    const parsed = createCustomModelInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const outcome = await createCustomProvider(parsed.data);
    if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
    return reply.code(201).send({ ok: true as const, ...outcome.value });
  });

  // Atualização de provider: metadados + campos de config (custom).
  app.patch<{ Params: { providerId: string } }>(
    "/api/models/:providerId",
    async (request, reply) => {
      const parsed = updateModelProviderInputSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalidPayload(reply, parsed.error);
      const outcome = await updateProviderConfig(request.params.providerId, parsed.data);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const };
    },
  );

  // Edição de um modelo custom (name/limit/capabilities).
  app.patch<{ Params: { providerId: string; modelId: string } }>(
    "/api/models/:providerId/:modelId",
    async (request, reply) => {
      const parsed = updateModelInputSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalidPayload(reply, parsed.error);
      const outcome = updateCustomModel(request.params.providerId, request.params.modelId, parsed.data);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const };
    },
  );

  // Remoção de modelo: limpa agentes que o usavam; último modelo remove o provider.
  app.delete<{ Params: { providerId: string; modelId: string } }>(
    "/api/models/:providerId/:modelId",
    async (request, reply) => {
      const outcome = deleteCustomModel(request.params.providerId, request.params.modelId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { removed: true as const, ...outcome.value };
    },
  );

  // Remoção do provider custom inteiro.
  app.delete<{ Params: { providerId: string } }>(
    "/api/models/:providerId",
    async (request, reply) => {
      const outcome = deleteCustomProvider(request.params.providerId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { deleted: true as const, ...outcome.value };
    },
  );

  // Conexão de chave de API de integração (armazenada pelo motor).
  app.post<{ Params: { integrationId: string } }>(
    "/api/models/connect/:integrationId",
    async (request, reply) => {
      const parsed = connectIntegrationInputSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalidPayload(reply, parsed.error);
      const key = parsed.data.key ?? parsed.data.apiKey;
      if (!key) {
        return reply.code(400).send({ error: "body.key (ou body.apiKey) é obrigatório (string não vazia)" });
      }
      const outcome = await connectIntegration(request.params.integrationId, key, parsed.data.label);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const };
    },
  );

  // Desconexão de integração (remove as credenciais armazenadas).
  app.delete<{ Params: { integrationId: string } }>(
    "/api/models/disconnect/:integrationId",
    async (request, reply) => {
      const outcome = await disconnectIntegration(request.params.integrationId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const, removed: outcome.removed };
    },
  );

  // Teste de connectivity (timeout 5s): {} -> saúde do motor; { providerId } ->
  // resolve baseUrl na config isolada; { baseUrl, apiKey? } -> URL crua (form custom).
  app.post("/api/models/test", async (request, reply) => {
    const parsed = testModelInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const input = parsed.data;

    if (input.providerId) {
      const target = resolveProviderTarget(input.providerId);
      if (!target) {
        return reply.code(404).send({
          error: `provider '${input.providerId}' não encontrado para teste (providers de integração não expõem baseUrl)`,
        });
      }
      return await testConnectivity(target);
    }
    if (input.baseUrl) {
      return await testConnectivity({
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        protocol: input.protocol,
      });
    }

    const adapter = engineAdapter();
    if (!adapter) {
      return {
        ok: false,
        latencyMs: 0,
        discoveredModels: [],
        error: "motor de execução indisponível no momento",
      };
    }
    const started = Date.now();
    try {
      await adapter.health();
      return { ok: true, latencyMs: Date.now() - started, discoveredModels: [] };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        discoveredModels: [],
        error: errorMessage(error),
      };
    }
  });
}
