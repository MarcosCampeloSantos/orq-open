import {
  createProviderInputSchema,
  updateProviderInputSchema,
  type ProviderTestResult,
} from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  deleteProviderRow,
  getProviderRow,
  insertCustomProvider,
  listProviderRows,
  updateCustomProviderRow,
} from "../db/providers.js";
import { toProviderPublic, type ProviderRow } from "../db/mappers.js";
import type { SidecarHttpError, SidecarIntegrationInfo } from "../opencode/OpencodeAdapter.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import { validateSidecarConfig } from "../sidecar/validateConfig.js";

type ZodIssuesShape = {
  issues: { path: (string | number | symbol)[]; message: string }[];
};

function invalidPayload(reply: FastifyReply, error: ZodIssuesShape) {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// O registro de integrações pode levar alguns segundos para carregar após o
// side-car ficar pronto (404 transitório): repete apenas em 404.
async function retryOn404<T>(fn: () => Promise<T>, attempts = 3, delayMs = 1_500): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = error instanceof Error ? (error as SidecarHttpError).status : undefined;
      if (status !== 404) throw error;
      if (attempt < attempts - 1) await sleep(delayMs);
    }
  }
  throw lastError;
}

// Integration.Info -> entrada pública do catálogo (sem segredos; labels/ids
// de conexão apenas, nunca o valor da credencial).
function toCatalogEntry(integration: SidecarIntegrationInfo) {
  const methods = integration.methods.map((method) =>
    typeof method.type === "string" ? method.type : "unknown",
  );
  return {
    id: integration.id,
    name: integration.name,
    connected: integration.connections.length > 0,
    supportsKey: methods.includes("key"),
    methods,
    connections: integration.connections.map((connection) => ({
      id: typeof connection.id === "string" ? connection.id : null,
      label: connection.label ?? connection.name ?? "",
      method: connection.method ?? connection.type ?? null,
      status: connection.status ?? null,
    })),
  };
}

type ApplyOutcome = { ok: true; restarted: boolean } | { ok: false; status: number; error: string };

// Toda mudança de provider custom passa por aqui: regenera a config isolada,
// reinicia o side-car de forma controlada e valida a config gerada contra o
// schema REAL carregado pelo binário (GET /api/config -> Config.ProviderEncoded).
// Side-car desligado (ex.: binário ausente): só regenera a config — ela será
// carregada na próxima subida — e devolve restarted=false.
async function applyCustomChange(manager: SidecarManager): Promise<ApplyOutcome> {
  const state = manager.status();
  if (!state.running && !state.ready) {
    try {
      manager.writeConfigOnly();
    } catch (error) {
      return { ok: false, status: 500, error: `falha ao regenerar config isolada: ${errorMessage(error)}` };
    }
    return { ok: true, restarted: false };
  }

  let status;
  try {
    status = await manager.restartWithConfig();
  } catch (error) {
    return { ok: false, status: 502, error: `falha no reinício controlado do side-car: ${errorMessage(error)}` };
  }
  if (!status.ready) {
    return { ok: false, status: 502, error: status.lastError ?? "side-car não ficou pronto após a mudança" };
  }

  const adapter = manager.getAdapter();
  if (!adapter) {
    return { ok: false, status: 502, error: "adapter do side-car indisponível após o reinício" };
  }
  try {
    const validation = await validateSidecarConfig(adapter);
    if (!validation.ok) {
      return {
        ok: false,
        status: 502,
        error: `config isolada inválida: ${validation.problems.join("; ")}`,
      };
    }
    return { ok: true, restarted: true };
  } catch (error) {
    return { ok: false, status: 502, error: `falha ao validar config isolada: ${errorMessage(error)}` };
  }
}

// Teste de connectivity (timeout 5s):
// - openai-compatible: GET <baseUrl>/models com Authorization: Bearer <apiKey>.
// - anthropic-compatible: GET <baseUrl>/v1/models com x-api-key + anthropic-version.
async function testProviderConnectivity(row: ProviderRow): Promise<ProviderTestResult> {
  const baseUrl = (row.base_url ?? "").replace(/\/+$/, "");
  if (!baseUrl) {
    return { ok: false, latencyMs: 0, discoveredModels: [], error: "baseUrl ausente no provider" };
  }

  const url = row.protocol === "anthropic-compatible" ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (row.protocol === "anthropic-compatible") {
    headers["anthropic-version"] = "2023-06-01";
    if (row.api_key) headers["x-api-key"] = row.api_key;
  } else if (row.api_key) {
    headers.Authorization = `Bearer ${row.api_key}`;
  }

  const started = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, latencyMs, discoveredModels: [], error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    return { ok: true, latencyMs, discoveredModels: extractModelIds(text) };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      discoveredModels: [],
      error: errorMessage(error),
    };
  }
}

// Extrai ids de modelos de um corpo JSON no formato { data: [{ id }] | [string] }.
function extractModelIds(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { data?: unknown };
    if (!parsed || !Array.isArray(parsed.data)) return [];
    return parsed.data
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          return (item as { id: string }).id;
        }
        return "";
      })
      .filter((id) => id.length > 0);
  } catch {
    return [];
  }
}

export function registerProviderRoutes(app: FastifyInstance, manager: SidecarManager): void {
  // Lista pública — toProviderPublic nunca inclui apiKey (só hasApiKey).
  app.get("/api/providers", async () => listProviderRows().map(toProviderPublic));

  // Catálogo OpenCode: GET /api/integration do side-car, com busca (q) e limite.
  app.get<{ Querystring: { q?: string; limit?: string } }>(
    "/api/providers/catalog",
    async (request, reply) => {
      const adapter = manager.getAdapter();
      if (!adapter) {
        return reply
          .code(409)
          .send({ error: "side-car não está pronto; reinicie antes de consultar o catálogo" });
      }
      try {
        const integrations = await retryOn404(() => adapter.listIntegrations());
        const q = (request.query.q ?? "").trim().toLowerCase();
        const limitRaw = Number(request.query.limit);
        // Registro real tem ~341 integrações: limite máximo precisa cobri-las.
        const limit =
          Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 50;

        let entries = integrations.map(toCatalogEntry);
        if (q) {
          entries = entries.filter(
            (entry) => entry.id.toLowerCase().includes(q) || entry.name.toLowerCase().includes(q),
          );
        }
        return { total: entries.length, data: entries.slice(0, limit) };
      } catch (error) {
        return reply.code(502).send({ error: `falha ao consultar o catálogo: ${errorMessage(error)}` });
      }
    },
  );

  // Conecta chave de API de uma integração builtin no side-car
  // (POST /api/integration/{id}/connect/key -> 204).
  app.post<{ Params: { id: string }; Body: { key?: string; label?: string } }>(
    "/api/providers/builtin/:id/connect",
    async (request, reply) => {
      const adapter = manager.getAdapter();
      if (!adapter) {
        return reply.code(409).send({ error: "side-car não está pronto; reinicie antes de conectar" });
      }
      const id = request.params.id;
      const key = typeof request.body?.key === "string" ? request.body.key : "";
      if (!key) {
        return reply.code(400).send({ error: "body.key é obrigatório (string não vazia)" });
      }
      const label =
        typeof request.body?.label === "string" && request.body.label.trim() !== ""
          ? request.body.label.trim()
          : undefined;
      try {
        await retryOn404(() => adapter.connectIntegrationKey(id, key, label));
        return { ok: true as const };
      } catch (error) {
        const status = error instanceof Error ? (error as SidecarHttpError).status : 0;
        if (status === 404) {
          return reply.code(404).send({ error: `integração '${id}' não encontrada no side-car` });
        }
        if (status === 400) {
          return reply.code(400).send({ error: `chave rejeitada pelo side-car: ${errorMessage(error)}` });
        }
        return reply
          .code(502)
          .send({ error: `falha ao conectar a integração '${id}': ${errorMessage(error)}` });
      }
    },
  );

  // Desconecta integração builtin removendo as credenciais armazenadas
  // (DELETE /api/credential/{id}). O OpenCode 2.6.7 não expõe disconnect de
  // integração; remoção da credencial é o caminho real.
  app.delete<{ Params: { id: string } }>(
    "/api/providers/builtin/:id/disconnect",
    async (request, reply) => {
      const adapter = manager.getAdapter();
      if (!adapter) {
        return reply.code(409).send({ error: "side-car não está pronto; reinicie antes de desconectar" });
      }
      const id = request.params.id;
      try {
        const integrations = await retryOn404(() => adapter.listIntegrations());
        const integration = integrations.find((candidate) => candidate.id === id);
        if (!integration) {
          return reply.code(404).send({ error: `integração '${id}' não encontrada no side-car` });
        }
        const credentials = (await adapter.listCredentials()).filter(
          (credential) => credential.integrationID === id,
        );
        for (const credential of credentials) {
          await adapter.deleteCredential(credential.id);
        }
        return { ok: true as const, removed: credentials.length };
      } catch (error) {
        const status = error instanceof Error ? (error as SidecarHttpError).status : 0;
        if (status === 404) {
          return reply.code(404).send({ error: `integração ou credencial '${id}' não encontrada no side-car` });
        }
        return reply
          .code(502)
          .send({ error: `falha ao desconectar a integração '${id}': ${errorMessage(error)}` });
      }
    },
  );

  // Cria provider custom. builtin chega via sync do side-car (não por aqui).
  app.post("/api/providers", async (request, reply) => {
    const parsed = createProviderInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const input = parsed.data;

    if (input.source !== "custom") {
      return reply.code(400).send({
        error: "POST /api/providers aceita apenas source='custom'; builtin chega via sync do side-car",
      });
    }
    if (getProviderRow(input.id)) {
      return reply.code(409).send({ error: `provider '${input.id}' já existe` });
    }

    const provider = insertCustomProvider(input);
    const applied = await applyCustomChange(manager);
    if (!applied.ok) {
      return reply.code(applied.status).send({ error: applied.error });
    }
    return reply.code(201).send(provider);
  });

  // Atualização parcial de provider custom (builtin é gerenciado pelo sync).
  app.patch<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
    const parsed = updateProviderInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    const input = parsed.data;

    const row = getProviderRow(request.params.id);
    if (!row) {
      return reply.code(404).send({ error: `provider '${request.params.id}' não encontrado` });
    }
    if (row.source !== "custom") {
      return reply.code(409).send({
        error: `provider '${request.params.id}' é builtin e é gerenciado pelo sync do side-car`,
      });
    }
    if (input.source !== undefined && input.source !== "custom") {
      return reply.code(400).send({ error: "source não pode mudar de 'custom' para 'opencode-builtin'" });
    }
    const effectiveBaseUrl = input.baseUrl !== undefined ? input.baseUrl : row.base_url;
    if (effectiveBaseUrl == null || effectiveBaseUrl === "") {
      return reply.code(400).send({ error: "baseUrl é obrigatório para provider custom" });
    }

    const provider = updateCustomProviderRow(request.params.id, input);
    if (!provider) {
      return reply.code(404).send({ error: `provider '${request.params.id}' não encontrado` });
    }
    const applied = await applyCustomChange(manager);
    if (!applied.ok) {
      return reply.code(applied.status).send({ error: applied.error });
    }
    return provider;
  });

  // Remove provider e limpa providerId/modelId/reasoningEffort dos agentes.
  app.delete<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
    const row = getProviderRow(request.params.id);
    if (!row) {
      return reply.code(404).send({ error: `provider '${request.params.id}' não encontrado` });
    }
    const wasCustom = row.source === "custom";
    const result = deleteProviderRow(request.params.id);
    if (!result) {
      return reply.code(404).send({ error: `provider '${request.params.id}' não encontrado` });
    }
    if (wasCustom) {
      const applied = await applyCustomChange(manager);
      if (!applied.ok) {
        return reply.code(applied.status).send({ error: applied.error });
      }
    }
    return { deleted: true as const, affectedAgents: result.affectedAgents };
  });

  // Teste de connectivity + descoberta de modelos (timeout interno 5s).
  app.post<{ Params: { id: string } }>("/api/providers/:id/test", async (request, reply) => {
    const row = getProviderRow(request.params.id);
    if (!row) {
      return reply.code(404).send({ error: `provider '${request.params.id}' não encontrado` });
    }
    if (row.protocol === "builtin") {
      return reply.code(409).send({
        error: "teste de connectivity indisponível para protocolo builtin (use o sync do side-car)",
      });
    }
    return await testProviderConnectivity(row);
  });
}
