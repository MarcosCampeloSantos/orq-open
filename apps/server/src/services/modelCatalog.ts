import type {
  ModelProviderCard,
  ModelsListResult,
  ProviderModel,
  ProviderPublic,
  ProviderTestResult,
} from "@orq-open/shared";
import { getProviderMeta } from "../db/providers.js";
import type { SidecarCredentialEntry, SidecarModelInfo, SidecarProviderInfo } from "../opencode/OpencodeAdapter.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";
import {
  packageToProtocol,
  readIsolatedConfig,
  type EncodedModel,
  type IsolatedConfigDoc,
} from "../sidecar/configGenerator.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import { defaultMaxConcurrency, inferProviderKind } from "./providerKind.js";

// Fonte única de provedores/modelos: config isolada do motor (providers
// custom) + catálogo carregado pelo motor (builtin/integrações) + metadados
// próprios do SQLite (max_concurrency/enabled). Mutações gravam no arquivo e
// o motor faz hot-reload em ~1,5s sem restart — nada aqui reinicia o motor.

let managerRef: SidecarManager | null = null;
let lastGoodCards: ModelProviderCard[] | null = null;

export function initModelCatalog(manager: SidecarManager): void {
  managerRef = manager;
}

// homeDir da config isolada (sempre disponível após initModelCatalog).
export function isolatedHome(): string {
  if (!managerRef) throw new Error("modelCatalog não inicializado");
  return managerRef.status().homeDir;
}

export function engineAdapter(): OpencodeAdapter | null {
  return managerRef?.getAdapter() ?? null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// O registro de integrações pode levar alguns segundos para carregar após o
// motor ficar pronto (404 transitório): repete apenas em 404.
export async function retryOn404<T>(fn: () => Promise<T>, attempts = 3, delayMs = 1_500): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = error instanceof Error ? (error as { status?: number }).status : undefined;
      if (status !== 404) throw error;
      if (attempt < attempts - 1) await sleep(delayMs);
    }
  }
  throw lastError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ------------------------------------------------------------------ engine --

type EngineView = {
  providers: SidecarProviderInfo[];
  models: SidecarModelInfo[];
  credentials: SidecarCredentialEntry[];
};

async function collectEngineView(): Promise<EngineView | null> {
  const adapter = engineAdapter();
  if (!adapter) return null;
  try {
    const [providers, models, credentials] = await Promise.all([
      retryOn404(() => adapter.listProviders()),
      retryOn404(() => adapter.listModels()),
      retryOn404(() => adapter.listCredentials()),
    ]);
    return { providers, models, credentials };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- transformações --

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

// Model.Info do motor -> ProviderModel do projeto.
export function toProviderModel(model: SidecarModelInfo): ProviderModel {
  const id = model.modelID ?? model.id;
  return {
    id,
    name: model.name || id,
    contextLimit: positiveOr(model.limit?.context, 128_000),
    outputLimit: positiveOr(model.limit?.output, 8_192),
    supportsImages: model.capabilities?.input?.includes("image") ?? false,
    reasoningEfforts: (model.variants ?? []).map((variant) => variant.id),
  };
}

// Modelo codificado da config isolada -> ProviderModel (o arquivo é a fonte
// para providers custom; o motor enriquece limites/variants depois).
export function toFileModel(modelID: string, encoded: EncodedModel): ProviderModel {
  return {
    id: modelID,
    name: encoded.name || modelID,
    contextLimit: positiveOr(encoded.limit?.context, 128_000),
    outputLimit: positiveOr(encoded.limit?.output, 8_192),
    supportsImages: encoded.capabilities?.input?.includes("image") ?? false,
    reasoningEfforts: [],
  };
}

// Provider custom: o arquivo manda no conjunto de modelos; o motor enriquece
// com limites reais/variants quando já os carrega (hot-reload ~1,5s).
function mergeCustomModels(
  fileModels: ProviderModel[],
  engineModels: ProviderModel[],
): ProviderModel[] {
  const byId = new Map(engineModels.map((model) => [model.id, model]));
  return fileModels.map((fileModel) => {
    const engineModel = byId.get(fileModel.id);
    if (!engineModel) return fileModel;
    return {
      ...fileModel,
      contextLimit: engineModel.contextLimit,
      outputLimit: engineModel.outputLimit,
      supportsImages: engineModel.supportsImages,
      reasoningEfforts:
        engineModel.reasoningEfforts.length > 0 ? engineModel.reasoningEfforts : fileModel.reasoningEfforts,
    };
  });
}

// -------------------------------------------------------------------- cards --

function readConfigSafe(): IsolatedConfigDoc | null {
  try {
    return readIsolatedConfig(isolatedHome());
  } catch {
    return null;
  }
}

function buildCards(engine: EngineView): ModelProviderCard[] {
  const doc = readConfigSafe();
  const fileProviders = doc?.providers ?? {};
  const customIds = new Set(Object.keys(fileProviders));

  const cards: ModelProviderCard[] = [];
  const seen = new Set<string>();

  for (const provider of engine.providers) {
    seen.add(provider.id);
    const isCustom = customIds.has(provider.id);
    const kind = inferProviderKind(provider.id);
    const fileEntry = fileProviders[provider.id];
    const integrationId = provider.integrationID ?? provider.id;
    const hasCredential = engine.credentials.some(
      (credential) => credential.active && credential.integrationID === integrationId,
    );

    // Visibilidade: custom sempre; builtin local sempre; builtin de nuvem só
    // com credencial conectada (ex.: nuvem "opencode" sem chave fica oculta).
    if (!isCustom && kind === "cloud" && !hasCredential) continue;

    const baseUrl = provider.settings?.baseURL ?? fileEntry?.settings?.baseURL ?? null;
    const meta = getProviderMeta(provider.id);
    const engineModels = engine.models
      .filter((model) => model.providerID === provider.id)
      .map(toProviderModel);
    const models = isCustom
      ? mergeCustomModels(
          Object.entries(fileEntry?.models ?? {}).map(([modelID, encoded]) =>
            toFileModel(modelID, encoded),
          ),
          engineModels,
        )
      : engineModels;

    cards.push({
      id: provider.id,
      name: provider.name || fileEntry?.name || provider.id,
      source: isCustom ? "custom" : "opencode-builtin",
      kind,
      baseUrl,
      group: isCustom ? baseUrl : null,
      hasApiKey: isCustom ? Boolean(fileEntry?.settings?.apiKey) : hasCredential,
      configured: isCustom ? true : hasCredential || kind === "local",
      enabled: meta ? Boolean(meta.enabled) : true,
      maxConcurrency: meta ? Number(meta.max_concurrency) : defaultMaxConcurrency(kind),
      editable: isCustom,
      removable: isCustom,
      integrationId: isCustom ? null : (provider.integrationID ?? provider.id),
      models,
    });
  }

  // Provider custom gravado agora e ainda não refletido pelo motor
  // (hot-reload leva ~1,5s): entra pelo arquivo para a UI não piscar vazio.
  for (const [id, entry] of Object.entries(fileProviders)) {
    if (seen.has(id)) continue;
    const kind = inferProviderKind(id);
    const meta = getProviderMeta(id);
    cards.push({
      id,
      name: entry.name || id,
      source: "custom",
      kind,
      baseUrl: entry.settings?.baseURL ?? null,
      group: entry.settings?.baseURL ?? null,
      hasApiKey: Boolean(entry.settings?.apiKey),
      configured: true,
      enabled: meta ? Boolean(meta.enabled) : true,
      maxConcurrency: meta ? Number(meta.max_concurrency) : defaultMaxConcurrency(kind),
      editable: true,
      removable: true,
      integrationId: null,
      models: Object.entries(entry.models ?? {}).map(([modelID, encoded]) =>
        toFileModel(modelID, encoded),
      ),
    });
  }

  return cards;
}

// ------------------------------------------------------------------ pública --

// Cards da aba Modelos. Motor offline -> último snapshot bom (ou vazio).
export async function listModelCards(): Promise<ModelsListResult> {
  const engine = await collectEngineView();
  if (!engine) {
    return { engineOnline: false, providers: lastGoodCards ?? [] };
  }
  try {
    const providers = buildCards(engine);
    lastGoodCards = providers;
    return { engineOnline: true, providers };
  } catch {
    return { engineOnline: false, providers: lastGoodCards ?? [] };
  }
}

// Shape antigo do snapshot (ProviderPublic[]): construído de engine + config
// + metadados. Nunca inclui segredos (apenas hasApiKey).
export async function listProviderPublic(): Promise<ProviderPublic[]> {
  const result = await listModelCards();
  let doc: IsolatedConfigDoc | null = null;
  try {
    doc = readIsolatedConfig(isolatedHome());
  } catch {
    doc = null;
  }
  return result.providers.map((card) => {
    const fileEntry = doc?.providers?.[card.id];
    return {
      id: card.id,
      name: card.name,
      source: card.source,
      protocol:
        card.source === "custom" ? packageToProtocol(fileEntry?.package) : "builtin",
      kind: card.kind,
      baseUrl: card.baseUrl,
      hasApiKey: card.hasApiKey,
      configured: card.configured,
      models: card.models,
      maxConcurrency: card.maxConcurrency,
      enabled: card.enabled,
    };
  });
}

// ------------------------------------------------------------- connectivity --

// Extrai ids de modelos de um corpo JSON no formato { data: [{ id }] | [string] }.
export function extractModelIds(text: string): string[] {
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

// Teste de connectivity (timeout 5s):
// - openai-compatible: GET <baseUrl>/models com Authorization: Bearer <apiKey>.
// - anthropic-compatible: GET <baseUrl>/v1/models com x-api-key + anthropic-version.
export async function testConnectivity(target: {
  baseUrl: string | null;
  apiKey?: string | null;
  protocol?: string;
}): Promise<ProviderTestResult> {
  const baseUrl = (target.baseUrl ?? "").replace(/\/+$/, "");
  if (!baseUrl) {
    return { ok: false, latencyMs: 0, discoveredModels: [], error: "baseUrl ausente" };
  }

  const anthropic = target.protocol === "anthropic-compatible";
  const url = anthropic ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (anthropic) {
    headers["anthropic-version"] = "2023-06-01";
    if (target.apiKey) headers["x-api-key"] = target.apiKey;
  } else if (target.apiKey) {
    headers.Authorization = `Bearer ${target.apiKey}`;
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
    return { ok: false, latencyMs: Date.now() - started, discoveredModels: [], error: errorMessage(error) };
  }
}

export type ProviderTarget = {
  id: string;
  source: "custom" | "opencode-builtin";
  baseUrl: string | null;
  apiKey: string | null;
  protocol: string;
};

// Resolve um provider (config isolada primeiro; motor como fallback de URL)
// para teste de connectivity. null = não existe.
export function resolveProviderTarget(providerId: string): ProviderTarget | null {
  const doc = readConfigSafe();
  const entry = doc?.providers?.[providerId];
  if (entry) {
    return {
      id: providerId,
      source: "custom",
      baseUrl: entry.settings?.baseURL ?? null,
      apiKey: entry.settings?.apiKey ?? null,
      protocol: packageToProtocol(entry.package),
    };
  }
  // builtin: URL só existe se o provider a expuser (raro); sem config, sem alvo.
  return null;
}

// ---------------------------------------------------------------- catálogo --

// Integration.Info -> entrada pública do catálogo (sem segredos; labels/ids
// de conexão apenas, nunca o valor da credencial).
export function toCatalogEntry(integration: {
  id: string;
  name: string;
  methods: { type?: string }[];
  connections: { id?: string; label?: string; name?: string; method?: string; type?: string; status?: string }[];
}) {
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

export type CatalogQueryResult =
  | { total: number; data: ReturnType<typeof toCatalogEntry>[] }
  | { status: number; error: string };

// Catálogo de integrações com busca (q) e limite. O registro real tem ~341
// integrações: limite máximo precisa cobri-las.
export async function catalogQuery(q: string, limitRaw: number | undefined): Promise<CatalogQueryResult> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    const integrations = await retryOn404(() => adapter.listIntegrations());
    const query = q.trim().toLowerCase();
    const limit =
      limitRaw !== undefined && Number.isInteger(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, 500)
        : 50;

    let entries = integrations.map(toCatalogEntry);
    if (query) {
      entries = entries.filter(
        (entry) => entry.id.toLowerCase().includes(query) || entry.name.toLowerCase().includes(query),
      );
    }
    return { total: entries.length, data: entries.slice(0, limit) };
  } catch (error) {
    return { status: 502, error: `falha ao consultar o catálogo: ${errorMessage(error)}` };
  }
}

export type ConnectOutcome = { ok: true } | { status: number; error: string };

// Conecta chave de API de uma integração no motor
// (POST /api/integration/{id}/connect/key -> 204).
export async function connectIntegration(
  integrationId: string,
  key: string,
  label?: string,
): Promise<ConnectOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    await retryOn404(() => adapter.connectIntegrationKey(integrationId, key, label));
    return { ok: true };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
    }
    if (status === 400) {
      return { status: 400, error: `chave rejeitada pelo motor: ${errorMessage(error)}` };
    }
    return { status: 502, error: `falha ao conectar a integração '${integrationId}': ${errorMessage(error)}` };
  }
}

export type DisconnectOutcome =
  | { ok: true; removed: number }
  | { status: number; error: string };

// Desconecta integração removendo as credenciais armazenadas. O motor 2.6.7
// não expõe disconnect de integração; remoção da credencial é o caminho real.
export async function disconnectIntegration(integrationId: string): Promise<DisconnectOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    const integrations = await retryOn404(() => adapter.listIntegrations());
    const integration = integrations.find((candidate) => candidate.id === integrationId);
    if (!integration) {
      return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
    }
    const credentials = (await adapter.listCredentials()).filter(
      (credential) => credential.integrationID === integrationId,
    );
    for (const credential of credentials) {
      await adapter.deleteCredential(credential.id);
    }
    return { ok: true, removed: credentials.length };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração ou credencial '${integrationId}' não encontrada no motor` };
    }
    return { status: 502, error: `falha ao desconectar a integração '${integrationId}': ${errorMessage(error)}` };
  }
}

