import {
  connectIntegrationInputSchema,
  createCustomModelInputSchema,
  testModelInputSchema,
  updateModelLimitsInputSchema,
  updateModelProviderInputSchema,
  type CreateCustomModelInput,
  type UpdateModelLimitsInput,
  type UpdateModelProviderInput,
} from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  clearAgentsReferencingProvider,
  deleteProviderMeta,
  ensureProviderMeta,
  getProviderMeta,
} from "../db/providers.js";
import { deleteModelLimits, upsertModelLimit } from "../db/modelLimits.js";
import { deleteModelAccess } from "../db/modelAccess.js";
import {
  catalogQuery,
  cancelOauthAttempt,
  connectIntegration,
  disconnectIntegration,
  engineAdapter,
  getOauthAttemptStatus,
  isolatedHome,
  listModelCards,
  refreshLocalCustomProviders,
  resolveProviderTarget,
  resyncAgentsGuardrails,
  startIntegrationOauth,
  testConnectivity,
} from "../services/modelCatalog.js";
import { getAccessProgress, startModelAccessCheck } from "../services/modelAccess.js";
import {
  discoveredModelEntry,
  protocolToPackage,
  readIsolatedConfig,
  removeProviderEntry,
  upsertProviderEntry,
  writeIsolatedConfig,
  type EncodedProvider,
} from "../sidecar/configGenerator.js";

// Rotas da aba Providers: fonte única = config isolada do motor + catálogo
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
// 100% automático: teste de connectivity (timeout 5s) -> descobre os modelos
// em <baseUrl>/models -> registra TODOS com os detalhes reais do endpoint
// (nome/saída/imagem/reasoning via discoveredModelEntry). Falha ou nada
// descoberto -> 422. Sem seleção/detalhes manuais.
export async function createCustomProvider(
  input: CreateCustomModelInput,
): Promise<Outcome<{ id: string; models: string[] }>> {
  const home = isolatedHome();
  const id = input.id ? input.id : uniqueCustomId(slugify(input.name ?? "custom-model"));
  // Higiene: bordas de baseUrl aparadas antes de gravar (cadastros futuros;
  // dados existentes não são tocados).
  const baseUrl = input.baseUrl.trim();

  const doc = readIsolatedConfig(home);
  if (doc?.providers?.[id]) {
    return { status: 409, error: `provider '${id}' já existe` };
  }

  const probe = await testConnectivity({
    baseUrl,
    apiKey: input.apiKey,
    protocol: input.protocol,
  });
  if (!probe.ok) {
    return { status: 422, error: `não foi possível descobrir modelos: ${probe.error ?? "erro desconhecido"}` };
  }
  if (probe.discoveredModels.length === 0) {
    return { status: 422, error: "conectividade OK, mas nenhum modelo descoberto em <baseUrl>/models" };
  }

  const settings: Record<string, string> = { baseURL: baseUrl };
  if (input.apiKey) settings.apiKey = input.apiKey;
  const entry: EncodedProvider = {
    package: protocolToPackage(input.protocol ?? "openai-compatible"),
    name: input.name ?? id,
    settings,
    models: Object.fromEntries(
      probe.discoveredModels.map((modelId) => [
        modelId,
        discoveredModelEntry(
          modelId,
          probe.discoveredModelDetails?.find((detail) => detail.id === modelId),
        ),
      ]),
    ),
  };
  upsertProviderEntry(home, id, entry);
  ensureProviderMeta(id, { baseUrl });
  // O provider novo pode trazer porta local nova: re-sincroniza o system dos
  // agentes (guardrails de portas derivados da config isolada).
  resyncAgentsGuardrails();

  return { ok: true, value: { id, models: probe.discoveredModels } };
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
  // Higiene: bordas de baseUrl aparadas antes de gravar (mesma regra da criação).
  const baseUrl = input.baseUrl !== undefined ? input.baseUrl.trim() : undefined;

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
  if (baseUrl !== undefined && baseUrl === "") {
    return { status: 400, error: "baseUrl não pode ser vazia" };
  }

  if (hasMetaFields) {
    ensureProviderMeta(providerId, {
      maxConcurrency: input.maxConcurrency,
      enabled: input.enabled,
      baseUrl: baseUrl ?? entry?.settings?.baseURL ?? null,
    });
  }

  if (entry && doc) {
    const settings = { ...entry.settings };
    if (baseUrl !== undefined) settings.baseURL = baseUrl;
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
    // baseUrl pode ter mudado a porta local do provider: re-sincroniza os
    // guardrails injetados (name/apiKey/protocol não afetam portas).
    if (baseUrl !== undefined) resyncAgentsGuardrails();
  }

  return { ok: true };
}

// DELETE /api/models/:providerId — remove o provider custom inteiro.
// (Não há remoção por modelo: os modelos são gerenciados pelo endpoint —
// o refresh os traz de volta; a exclusão estável é a do provider.)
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
  deleteModelLimits(providerId);
  deleteModelAccess(providerId);
  // Provider removido: a porta local dele pode ter saído da lista protegida —
  // re-sincroniza os guardrails injetados no system dos agentes.
  resyncAgentsGuardrails();
  return { ok: true, value: { affectedAgents } };
}

// PATCH /api/models/:providerId/:modelId — configuração manual do tamanho do
// contexto e da saída. Grava os limites na config isolada (o arquivo é a fonte
// efetiva; hot-reload ~1,5s) e registra o override no SQLite para o refresh
// não sobrescrever o contexto ("manual vence"). Modelos novos continuam
// sendo registrados com os defaults do endpoint.
export function updateModelLimits(
  providerId: string,
  modelId: string,
  input: UpdateModelLimitsInput,
): SimpleOutcome {
  const home = isolatedHome();
  const doc = readIsolatedConfig(home);
  const entry = doc?.providers?.[providerId];
  const encoded = entry?.models?.[modelId];
  if (!entry || !doc || !encoded) {
    return {
      status: 404,
      error: `modelo '${modelId}' do provider '${providerId}' não encontrado`,
    };
  }
  const updated = {
    ...encoded,
    limit: { ...encoded.limit, context: input.contextLimit, output: input.outputLimit },
  };
  doc.providers = {
    ...doc.providers,
    [providerId]: { ...entry, models: { ...entry.models, [modelId]: updated } },
  };
  writeIsolatedConfig(home, doc);
  upsertModelLimit(providerId, modelId, input);
  return { ok: true };
}

export function registerModelRoutes(app: FastifyInstance): void {
  // Cards da aba Providers (fonte única: motor + config isolada + metadados).
  // Antes de montar os cards, refresh best-effort dos providers locais
  // (cooldown 20s por provider; erros não afetam a resposta).
  app.get("/api/models", async () => {
    await refreshLocalCustomProviders().catch(() => undefined);
    return listModelCards();
  });

  // Refresh manual dos providers locais (botão "Atualizar" da UI): ignora o
  // cooldown. Nunca reinicia o motor — o hot-reload do arquivo cuida disso.
  app.post("/api/models/refresh", async () => refreshLocalCustomProviders({ bypassCooldown: true }));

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

  // Configuração manual do contexto/saída de um modelo (custom). Manual vence:
  // o refresh não sobrescreve o contexto de modelos configurados.
  app.patch<{ Params: { providerId: string; modelId: string } }>(
    "/api/models/:providerId/:modelId",
    async (request, reply) => {
      const parsed = updateModelLimitsInputSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalidPayload(reply, parsed.error);
      const outcome = updateModelLimits(
        request.params.providerId,
        request.params.modelId,
        parsed.data,
      );
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const };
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

  // Login por conta (device flow) de integração: inicia a tentativa — o motor
  // devolve url + instruções para o usuário autorizar no navegador (o motor
  // consulta o provedor sozinho, mode "auto"). A UI acompanha o status por
  // polling e pode cancelar a tentativa. Nenhum segredo passa por aqui.
  app.post<{ Params: { integrationId: string } }>(
    "/api/models/oauth/:integrationId/start",
    async (request, reply) => {
      const outcome = await startIntegrationOauth(request.params.integrationId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return outcome.attempt;
    },
  );

  app.get<{ Params: { integrationId: string; attemptId: string } }>(
    "/api/models/oauth/:integrationId/:attemptId",
    async (request, reply) => {
      const outcome = await getOauthAttemptStatus(request.params.integrationId, request.params.attemptId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return outcome.attemptStatus;
    },
  );

  app.delete<{ Params: { integrationId: string; attemptId: string } }>(
    "/api/models/oauth/:integrationId/:attemptId",
    async (request, reply) => {
      const outcome = await cancelOauthAttempt(request.params.integrationId, request.params.attemptId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { ok: true as const };
    },
  );

  // Verificação de acesso (provider custom): sonda cada modelo com uma
  // requisição mínima e marca (SQLite) os que a conta atual não pode usar —
  // a UI exibe informativo em vermelho. POST inicia (assíncrono); GET acompanha
  // o progresso. Builtins ficam de fora (motor curva os modelos por credencial).
  app.post<{ Params: { providerId: string } }>(
    "/api/models/:providerId/check-access",
    async (request, reply) => {
      const outcome = await startModelAccessCheck(request.params.providerId);
      if ("status" in outcome) return reply.code(outcome.status).send({ error: outcome.error });
      return { started: true as const, total: outcome.total };
    },
  );

  app.get<{ Params: { providerId: string } }>(
    "/api/models/:providerId/check-access",
    async (request) => getAccessProgress(request.params.providerId),
  );

  // Teste de connectivity (timeout 5s): {} -> saúde do motor; { providerId } ->
  // resolve baseUrl na config isolada (custom) ou no motor (integração/builtin);
  // { baseUrl, apiKey? } -> URL crua (form custom).
  app.post("/api/models/test", async (request, reply) => {
    const parsed = testModelInputSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const input = parsed.data;

    if (input.providerId) {
      const target = await resolveProviderTarget(input.providerId);
      if (!target) {
        return reply.code(404).send({
          error: `provider '${input.providerId}' não encontrado para teste`,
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
