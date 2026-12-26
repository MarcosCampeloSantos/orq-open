import type {
  ModelProviderCard,
  ModelsListResult,
  ProviderModel,
  ProviderPublic,
  ProviderTestResult,
} from "@orq-open/shared";
import { getProviderMeta } from "../db/providers.js";
import { listModelAccess } from "../db/modelAccess.js";
import { listModelLimits } from "../db/modelLimits.js";
import type {
  SidecarCredentialEntry,
  SidecarModelInfo,
  SidecarOauthAttempt,
  SidecarOauthAttemptStatus,
  SidecarProviderInfo,
} from "../opencode/OpencodeAdapter.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";
import {
  discoveredModelEntry,
  packageToProtocol,
  readIsolatedConfig,
  writeIsolatedConfig,
  type EncodedModel,
  type EncodedProvider,
  type IsolatedConfigDoc,
} from "../sidecar/configGenerator.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import { defaultMaxConcurrency, inferProviderKind } from "./providerKind.js";

// Fonte única de provedores/modelos: config isolada do motor (providers
// custom) + catálogo carregado pelo motor (builtin/integrações) + metadados
// próprios do SQLite (max_concurrency/enabled/limites manuais de contexto e
// saída). Mutações gravam no arquivo e o motor faz hot-reload em ~1,5s sem
// restart — nada aqui reinicia o motor.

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
// efetiva para providers custom; campos ausentes caem no fallback do motor).
// Os esforços de raciocínio reais vivem em "variants" no arquivo — o motor só
// os respeita quando declarados ali (sem variants ele fabrica defaults
// próprios).
export function toFileModel(modelID: string, encoded: EncodedModel): ProviderModel {
  const variants = Array.isArray(encoded.variants) ? encoded.variants : [];
  return {
    id: modelID,
    name: encoded.name || modelID,
    contextLimit: positiveOr(encoded.limit?.context, 128_000),
    outputLimit: positiveOr(encoded.limit?.output, 8_192),
    supportsImages: encoded.capabilities?.input?.includes("image") ?? false,
    reasoningEfforts: variants.map((variant) => variant.id),
  };
}

// Provider custom: o arquivo É a fonte efetiva (o motor carrega dele), então
// o card lê o arquivo primeiro — mutações gravadas (limites manuais, refresh)
// aparecem na hora. Preferir o valor do motor ecoaria o estado ANTES do
// hot-reload (~1,5s) e a edição pareceria "não aplicada" até recarregar a
// página. O motor entra só como fallback para campos que o arquivo não traz
// (config editada à mão) e para o reasoning quando o arquivo não tem variants
// (sem variants o motor fabrica defaults próprios — ["low","medium","high"] —
// que não são reais; com variants, ambos reportam o mesmo conjunto).
function mergeCustomModels(
  fileEntries: [string, EncodedModel][],
  engineModels: ProviderModel[],
): ProviderModel[] {
  const byId = new Map(engineModels.map((model) => [model.id, model]));
  return fileEntries.map(([modelID, encoded]) => {
    const fileModel = toFileModel(modelID, encoded);
    const engineModel = byId.get(modelID);
    if (!engineModel) return fileModel;
    return {
      ...fileModel,
      contextLimit: encoded.limit?.context ?? engineModel.contextLimit,
      outputLimit: encoded.limit?.output ?? engineModel.outputLimit,
      supportsImages: encoded.capabilities?.input
        ? encoded.capabilities.input.includes("image")
        : engineModel.supportsImages,
      reasoningEfforts:
        fileModel.reasoningEfforts.length > 0 ? fileModel.reasoningEfforts : engineModel.reasoningEfforts,
    };
  });
}

// ------------------------------------------------------- catálogo do gateway --

// Card builtin SEM credencial: o motor só expõe os modelos gratuitos — os
// pagos ficam com enabled=false no estado do motor até autenticar (conta ou
// chave de API). O catálogo público do endpoint (<baseUrl>/models, sem auth)
// traz a lista completa: complementamos o card com os modelos que o motor não
// expõe, marcados available: false (a UI mostra desabilitado). Best-effort:
// falha/timeout não afeta o card. Cache em memória (sucesso 10min; falha 60s
// para não repetir o timeout de 5s a cada chamada) + dedupe de requisições
// concorrentes pela mesma baseUrl.

type GatewayCatalogEntry = { at: number; models: ProviderModel[] | null };

const gatewayCatalogCache = new Map<string, GatewayCatalogEntry>();
const gatewayCatalogInFlight = new Map<string, Promise<ProviderModel[] | null>>();
const GATEWAY_CATALOG_TTL_MS = 10 * 60_000;
const GATEWAY_CATALOG_FAILURE_TTL_MS = 60_000;

function fetchGatewayCatalog(baseUrl: string, protocol: string): Promise<ProviderModel[] | null> {
  const inFlight = gatewayCatalogInFlight.get(baseUrl);
  if (inFlight) return inFlight;
  const promise = testConnectivity({ baseUrl, protocol })
    .then((result) => (result.ok ? (result.discoveredModelDetails ?? []) : null))
    .catch(() => null)
    .then((models) => {
      gatewayCatalogCache.set(baseUrl, { at: Date.now(), models });
      gatewayCatalogInFlight.delete(baseUrl);
      return models;
    });
  gatewayCatalogInFlight.set(baseUrl, promise);
  return promise;
}

async function getGatewayCatalog(baseUrl: string, protocol: string): Promise<ProviderModel[] | null> {
  const cached = gatewayCatalogCache.get(baseUrl);
  if (cached) {
    const ttl = cached.models ? GATEWAY_CATALOG_TTL_MS : GATEWAY_CATALOG_FAILURE_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.models;
  }
  return fetchGatewayCatalog(baseUrl, protocol);
}

// ------------------------------------------------------ nomes de integração --

// id -> nome de exibição das integrações do motor (catálogo). Cache leve: o
// catálogo muda pouco e /api/models é chamado com frequência. Best-effort:
// falha -> cache anterior ou vazio (a UI cai no id da integração).
const INTEGRATION_NAMES_TTL_MS = 5 * 60_000;
let integrationNamesCache: { at: number; byId: Map<string, string> } | null = null;

async function getIntegrationNames(): Promise<Map<string, string>> {
  const cached = integrationNamesCache;
  if (cached && Date.now() - cached.at < INTEGRATION_NAMES_TTL_MS) return cached.byId;
  const adapter = engineAdapter();
  if (!adapter) return cached?.byId ?? new Map();
  try {
    const integrations = await retryOn404(() => adapter.listIntegrations(), 2, 800);
    const byId = new Map(integrations.map((integration) => [integration.id, integration.name]));
    integrationNamesCache = { at: Date.now(), byId };
    return byId;
  } catch {
    return cached?.byId ?? new Map();
  }
}

// -------------------------------------------------------------------- cards --

function readConfigSafe(): IsolatedConfigDoc | null {
  try {
    return readIsolatedConfig(isolatedHome());
  } catch {
    return null;
  }
}

// Join do resultado da verificação de acesso (SQLite, v5) nos modelos do
// card — a UI marca em vermelho os que a conta atual não pode usar. Sem rows
// (provider nunca verificado) os modelos saem intactos.
function joinModelAccess(providerId: string, models: ProviderModel[]): ProviderModel[] {
  const rows = listModelAccess(providerId);
  if (rows.length === 0) return models;
  const byModelId = new Map(rows.map((row) => [row.model_id, row]));
  return models.map((model) => {
    const row = byModelId.get(model.id);
    if (!row) return model;
    return {
      ...model,
      access: {
        status: row.status,
        reason: row.reason ?? undefined,
        detail: row.detail ?? undefined,
        checkedAt: row.checked_at,
      },
    };
  });
}

async function buildCards(engine: EngineView): Promise<ModelProviderCard[]> {
  const doc = readConfigSafe();
  const fileProviders = doc?.providers ?? {};
  const customIds = new Set(Object.keys(fileProviders));

  // Nomes das integrações de origem (a UI agrupa os cards pela integração).
  const integrationIds = new Set<string>();
  for (const provider of engine.providers) {
    if (customIds.has(provider.id)) continue;
    integrationIds.add(provider.integrationID ?? provider.id);
  }
  const integrationNames =
    integrationIds.size > 0 ? await getIntegrationNames() : new Map<string, string>();

  const cards: ModelProviderCard[] = [];
  const seen = new Set<string>();

  for (const provider of engine.providers) {
    seen.add(provider.id);
    const isCustom = customIds.has(provider.id);
    const fileEntry = fileProviders[provider.id];
    const integrationId = provider.integrationID ?? provider.id;
    const baseUrl = provider.settings?.baseURL ?? fileEntry?.settings?.baseURL ?? null;
    const kind = inferProviderKind(provider.id, baseUrl);
    const hasCredential = engine.credentials.some(
      (credential) => credential.active && credential.integrationID === integrationId,
    );

    // Visibilidade: builtin é a base do projeto — sempre visível, mesmo sem
    // credencial conectada (o card oferece "Autenticar": conta ou chave de
    // API); custom sempre visível.

    const meta = getProviderMeta(provider.id);
    const engineModels = engine.models
      .filter((model) => model.providerID === provider.id)
      .map(toProviderModel);
    let models = isCustom
      ? mergeCustomModels(Object.entries(fileEntry?.models ?? {}), engineModels)
      : engineModels;

    // Builtin sem credencial: complementa com o que o endpoint público expõe
    // e o motor mantém bloqueado (pagos) — available: false, exibidos
    // desabilitados até autenticar. Com credencial o motor já expõe tudo.
    if (!isCustom && !hasCredential && baseUrl) {
      const catalog = await getGatewayCatalog(
        baseUrl.replace(/\/+$/, ""),
        packageToProtocol(provider.package),
      );
      if (catalog && catalog.length > 0) {
        const exposedIds = new Set(models.map((model) => model.id));
        const blocked = catalog
          .filter((model) => !exposedIds.has(model.id))
          .map((model) => ({ ...model, available: false as const }));
        if (blocked.length > 0) models = [...models, ...blocked];
      }
    }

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
      integrationId: isCustom ? null : integrationId,
      integrationName: isCustom ? null : integrationNames.get(integrationId) ?? integrationId,
      models: joinModelAccess(provider.id, models),
    });
  }

  // Provider custom gravado agora e ainda não refletido pelo motor
  // (hot-reload leva ~1,5s): entra pelo arquivo para a UI não piscar vazio.
  for (const [id, entry] of Object.entries(fileProviders)) {
    if (seen.has(id)) continue;
    const kind = inferProviderKind(id, entry.settings?.baseURL ?? null);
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
      integrationName: null,
      models: joinModelAccess(
        id,
        Object.entries(entry.models ?? {}).map(([modelID, encoded]) =>
          toFileModel(modelID, encoded),
        ),
      ),
    });
  }

  return cards;
}

// ------------------------------------------------------------------ pública --

// Cards da aba Providers. Motor offline -> último snapshot bom (ou vazio).
export async function listModelCards(): Promise<ModelsListResult> {
  const engine = await collectEngineView();
  if (!engine) {
    return { engineOnline: false, providers: lastGoodCards ?? [] };
  }
  try {
    const providers = await buildCards(engine);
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
      // Consumidores de agente (state/providers) só recebem modelos utilizáveis;
      // os bloqueados (available: false) aparecem apenas na aba Providers.
      models: card.models.filter((model) => model.available !== false),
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function positiveNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function stringArrayOr(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  return items.length > 0 ? items : undefined;
}

// Mescla um item do endpoint com a entrada atual do arquivo (fallback para o
// que o endpoint não expõe). Formas aceitas (best-effort, openai-compatible e
// anthropic-compatible divergem entre si):
// - name: display_name | name | existing.name | id
// - contextLimit: context_length | meta.n_ctx | context_window | existing | 128000
// - outputLimit: max_output_tokens | max_tokens | existing | 8192
// - supportsImages: architecture.input_modalities contém "image", senão
//   existing ?? false
// - reasoningEfforts: reasoning.supported_efforts não vazio, senão
//   reasoning_efforts não vazio, senão existing ?? []
function mergeDiscoveredModel(
  id: string,
  record: Record<string, unknown> | undefined,
  existing: ProviderModel | undefined,
): ProviderModel {
  const meta = record?.meta as Record<string, unknown> | undefined;
  const architecture = record?.architecture as Record<string, unknown> | undefined;
  const reasoning = record?.reasoning as Record<string, unknown> | undefined;

  const inputModalities = stringArrayOr(architecture?.input_modalities);
  const efforts =
    stringArrayOr(reasoning?.supported_efforts) ?? stringArrayOr(record?.reasoning_efforts);

  return {
    id,
    name:
      nonEmptyString(record?.display_name) ??
      nonEmptyString(record?.name) ??
      existing?.name ??
      id,
    contextLimit:
      positiveNumberOr(record?.context_length, 0) ||
      positiveNumberOr(meta?.n_ctx, 0) ||
      positiveNumberOr(record?.context_window, 0) ||
      existing?.contextLimit ||
      128_000,
    outputLimit:
      positiveNumberOr(record?.max_output_tokens, 0) ||
      positiveNumberOr(record?.max_tokens, 0) ||
      existing?.outputLimit ||
      8_192,
    supportsImages: inputModalities
      ? inputModalities.includes("image")
      : (existing?.supportsImages ?? false),
    reasoningEfforts: efforts ?? existing?.reasoningEfforts ?? [],
  };
}

// Descoberta/enriquecimento best-effort de uma resposta de /models:
// { data: [...] } ou [ ... ]; cada item com "id" vira um ProviderModel.
// existingModels = entradas atuais do arquivo (preserva name/limites/
// imagem/reasoning para campos que o endpoint não expõe). Itens sem id são
// ignorados; ids duplicados aparecem uma única vez.
export function extractDiscoveredModels(
  text: string,
  existingModels?: ProviderModel[],
): ProviderModel[] {
  let items: unknown[];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)) {
      items = (parsed as { data: unknown[] }).data;
    } else {
      return [];
    }
  } catch {
    return [];
  }

  const existingById = new Map((existingModels ?? []).map((model) => [model.id, model]));
  const result: ProviderModel[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item === "string") {
      const id = nonEmptyString(item);
      if (id && !seen.has(id)) {
        seen.add(id);
        result.push(mergeDiscoveredModel(id, undefined, existingById.get(id)));
      }
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = nonEmptyString(record.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(mergeDiscoveredModel(id, record, existingById.get(id)));
  }
  return result;
}

// Teste de connectivity (timeout 5s):
// - openai-compatible: GET <baseUrl>/models com Authorization: Bearer <apiKey>.
// - anthropic-compatible: GET <baseUrl>/v1/models com x-api-key + anthropic-version.
// Em sucesso, discoveredModelDetails traz os detalhes best-effort de cada
// modelo descoberto (preenchem o cadastro em vez dos defaults).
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
      const body = text.trim() === "" ? "" : `: ${text.slice(0, 200)}`;
      return {
        ok: false,
        latencyMs,
        discoveredModels: [],
        error: `HTTP ${res.status} ao consultar ${url}${body}`,
      };
    }
    const discovered = extractDiscoveredModels(text);
    return {
      ok: true,
      latencyMs,
      discoveredModels: discovered.map((model) => model.id),
      discoveredModelDetails: discovered,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      discoveredModels: [],
      error: `falha ao consultar ${url}: ${errorMessage(error)}`,
    };
  }
}

export type ProviderTarget = {
  id: string;
  source: "custom" | "opencode-builtin";
  baseUrl: string | null;
  apiKey: string | null;
  protocol: string;
};

// Resolve um provider para teste de connectivity. Config isolada primeiro
// (custom); builtin (integração) cai no fallback: o motor reporta o provider
// com settings.baseURL/apiKey (a mesma fonte que alimenta o card).
// null = não existe em lugar nenhum (ou motor indisponível).
export async function resolveProviderTarget(providerId: string): Promise<ProviderTarget | null> {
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
  const adapter = engineAdapter();
  if (!adapter) return null;
  try {
    const providers = await retryOn404(() => adapter.listProviders());
    const info = providers.find((p) => p.id === providerId);
    if (!info) return null;
    const rawApiKey = info.settings?.apiKey;
    return {
      id: providerId,
      source: "opencode-builtin",
      baseUrl: info.settings?.baseURL ?? null,
      apiKey: typeof rawApiKey === "string" ? rawApiKey : null,
      protocol: packageToProtocol(info.package),
    };
  } catch {
    return null;
  }
}

// ------------------------------------------------------- refresh local (auto) --

export type RefreshOutcome = {
  ok: true;
  // Quantos providers locais foram de fato consultados (cooldown/lock descontados).
  probed: number;
  // Providers cuja entrada no arquivo foi reescrita por diferença real.
  changed: string[];
  // Falhas transitórias (timeout/HTTP/lista vazia) — informativas; o arquivo
  // nunca é apagado por causa delas.
  failed: { id: string; error: string }[];
};

const REFRESH_COOLDOWN_MS = 20_000;
const REFRESH_TIMEOUT_MS = 2_000;
const refreshLastAttempt = new Map<string, number>();
const refreshInFlight = new Set<string>();

// Modelo JÁ cadastrado: a única alteração permitida é o tamanho do contexto
// (detail.contextLimit — o endpoint é a fonte; se não expõe contexto, a
// cadeia em extractDiscoveredModels cai no valor existente e nada muda).
// Exceção: modelo com contexto configurado manualmente (override no SQLite)
// mantém o valor manual — "manual vence" (pinned). name/saída/imagens/
// reasoning (variants) congelam no que foi gravado no cadastro. Modelos
// ausentes da lista descoberta são preservados.
function mergeDiscoveredIntoEncoded(
  existing: EncodedModel,
  detail: ProviderModel,
  pinned: boolean,
): EncodedModel {
  if (pinned) return existing;
  const limit = existing.limit ?? { context: 128_000, output: 8_192 };
  return { ...existing, limit: { ...limit, context: detail.contextLimit } };
}

function applyDiscoveredToProvider(
  entry: EncodedProvider,
  discovered: ProviderModel[],
  pinned: Set<string>,
): boolean {
  const models: Record<string, EncodedModel> = { ...(entry.models ?? {}) };
  let changed = false;
  for (const detail of discovered) {
    const existing = models[detail.id];
    const next = existing
      ? mergeDiscoveredIntoEncoded(existing, detail, pinned.has(detail.id))
      : discoveredModelEntry(detail.id, detail);
    if (JSON.stringify(models[detail.id] ?? null) !== JSON.stringify(next)) {
      models[detail.id] = next;
      changed = true;
    }
  }
  if (changed) entry.models = models;
  return changed;
}

// Renovação dos providers custom locais (os que têm baseURL na config
// isolada): GET <baseUrl>/models (timeout 2s) -> extractDiscoveredModels ->
// reescreve o arquivo SOMENTE onde há diferença real (read-modify-write que
// preserva agents/outros providers). Em modelo já cadastrado a única
// alteração permitida é o tamanho do contexto — exceto quando o contexto foi
// configurado manualmente (override no SQLite: manual vence); modelos novos
// entram com os detalhes completos do endpoint.
// Falha transitória (timeout, HTTP != 2xx, lista vazia) não apaga nada — só
// reporta em "failed". Cooldown de 20s por provider + lock anti-concorrência;
// bypassCooldown ignora o cooldown (botão manual da UI).
export async function refreshLocalCustomProviders(options?: {
  bypassCooldown?: boolean;
}): Promise<RefreshOutcome> {
  const doc = readConfigSafe();
  const providers = doc?.providers ?? {};
  const discoveredById = new Map<string, ProviderModel[]>();
  const failed: { id: string; error: string }[] = [];
  let probed = 0;

  for (const [providerId, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object") continue;
    const settings = entry.settings ?? {};
    const baseUrl =
      typeof settings.baseURL === "string" ? settings.baseURL.replace(/\/+$/, "") : "";
    if (!baseUrl) continue; // sem URL não há o que consultar

    const now = Date.now();
    if (
      !options?.bypassCooldown &&
      now - (refreshLastAttempt.get(providerId) ?? 0) < REFRESH_COOLDOWN_MS
    ) {
      continue;
    }
    if (refreshInFlight.has(providerId)) continue;

    refreshInFlight.add(providerId);
    refreshLastAttempt.set(providerId, now);
    probed += 1;
    try {
      const anthropic = packageToProtocol(entry.package) === "anthropic-compatible";
      const url = anthropic ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
      const headers: Record<string, string> = { Accept: "application/json" };
      if (anthropic) {
        headers["anthropic-version"] = "2023-06-01";
        if (settings.apiKey) headers["x-api-key"] = settings.apiKey;
      } else if (settings.apiKey) {
        headers.Authorization = `Bearer ${settings.apiKey}`;
      }

      const res = await fetch(url, { headers, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) });
      const text = await res.text();
      if (!res.ok) {
        failed.push({ id: providerId, error: `HTTP ${res.status}` });
        continue;
      }
      const existingModels = Object.entries(entry.models ?? {}).map(([modelID, encoded]) =>
        toFileModel(modelID, encoded),
      );
      const discovered = extractDiscoveredModels(text, existingModels);
      if (discovered.length === 0) {
        failed.push({ id: providerId, error: "lista de modelos vazia" });
        continue;
      }
      discoveredById.set(providerId, discovered);
    } catch (error) {
      failed.push({ id: providerId, error: errorMessage(error) });
    } finally {
      refreshInFlight.delete(providerId);
    }
  }

  // Uma única escrita atômica no fim (lê o arquivo de novo para não perder
  // mutações paralelas); só reescreve entries com diferença real.
  const changed: string[] = [];
  if (discoveredById.size > 0) {
    const fresh = readConfigSafe();
    if (fresh?.providers) {
      for (const [providerId, discovered] of discoveredById) {
        const entry = fresh.providers[providerId];
        if (!entry) continue; // provider removido entre a leitura e a escrita
        // Contexto configurado manualmente (override no SQLite) vence o endpoint.
        const pinned = new Set(
          listModelLimits(providerId)
            .filter((row) => row.context_limit !== null)
            .map((row) => row.model_id),
        );
        if (applyDiscoveredToProvider(entry, discovered, pinned)) changed.push(providerId);
      }
      if (changed.length > 0) writeIsolatedConfig(isolatedHome(), fresh);
    }
  }

  return { ok: true, probed, changed, failed };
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

// Após remover credenciais o motor recarrega os providers (~1,5s de hot-
// reload): durante a janela, /api/provider pode devolver lista incompleta
// (providers da integração ainda não removidos, builtin ainda não
// re-registrado). Responder na hora faz a UI atualizar exatamente nesse
// estado transitório e o card builtin (sempre visível) some até o próximo
// reload. Espera a lista assentar (duas leituras idênticas consecutivas,
// não vazia) antes de responder; teto ~5s — esgotado, responde do mesmo
// jeito (a UI mostra o que o motor devolver).
const SETTLE_TIMEOUT_MS = 5_000;
const SETTLE_INTERVAL_MS = 500;

async function waitForEngineSettle(adapter: OpencodeAdapter): Promise<void> {
  const started = Date.now();
  let previous = "";
  while (Date.now() - started < SETTLE_TIMEOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
    try {
      const providers = await adapter.listProviders();
      const snapshot = providers.map((provider) => provider.id).sort().join(",");
      if (snapshot !== "" && snapshot === previous) return;
      previous = snapshot;
    } catch {
      previous = ""; // leitura falhou (motor recarregando): não conta
    }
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
    if (credentials.length > 0) await waitForEngineSettle(adapter);
    return { ok: true, removed: credentials.length };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração ou credencial '${integrationId}' não encontrada no motor` };
    }
    return { status: 502, error: `falha ao desconectar a integração '${integrationId}': ${errorMessage(error)}` };
  }
}

// ------------------------------------------------- autenticação (integrações) --

export type OauthStartOutcome =
  | { ok: true; attempt: SidecarOauthAttempt }
  | { status: number; error: string };

// Inicia login por conta (device flow) de uma integração. Sem methodId, usa o
// primeiro método oauth da integração (genérico — nenhum id de marca fixo).
// A tentativa devolve url + instruções para o usuário autorizar no navegador;
// o motor resolve sozinho (mode "auto") — a UI só acompanha o status.
export async function startIntegrationOauth(
  integrationId: string,
  methodId?: string,
  label?: string,
): Promise<OauthStartOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    let method = methodId;
    if (!method) {
      const integrations = await retryOn404(() => adapter.listIntegrations());
      const integration = integrations.find((candidate) => candidate.id === integrationId);
      if (!integration) {
        return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
      }
      const oauth = integration.methods.find(
        (candidate) => candidate.type === "oauth" && typeof candidate.id === "string" && candidate.id !== "",
      );
      if (!oauth?.id) {
        return { status: 400, error: `integração '${integrationId}' não oferece login por conta` };
      }
      method = oauth.id;
    }
    const attempt = await adapter.startIntegrationOauth(integrationId, method, label);
    return { ok: true, attempt };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
    }
    if (status === 400) {
      return { status: 400, error: `motor rejeitou o início do login: ${errorMessage(error)}` };
    }
    return { status: 502, error: `falha ao iniciar login de '${integrationId}': ${errorMessage(error)}` };
  }
}

export type OauthStatusOutcome =
  | { ok: true; attemptStatus: SidecarOauthAttemptStatus }
  | { status: number; error: string };

// Consulta o status de uma tentativa de login (a UI faz polling enquanto
// "pending"; o motor resolve sozinho em mode "auto").
export async function getOauthAttemptStatus(
  integrationId: string,
  attemptId: string,
): Promise<OauthStatusOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    const attemptStatus = await adapter.getOauthAttemptStatus(integrationId, attemptId);
    return { ok: true, attemptStatus };
  } catch (error) {
    const httpStatus = error instanceof Error ? (error as { status?: number }).status : 0;
    if (httpStatus === 404) {
      return { status: 404, error: `tentativa '${attemptId}' não encontrada (cancelada ou expirada)` };
    }
    return { status: 502, error: `falha ao consultar a tentativa: ${errorMessage(error)}` };
  }
}

export type OauthCancelOutcome = { ok: true } | { status: number; error: string };

// Cancela uma tentativa de login (descarta o attempt; GET posterior -> 404).
export async function cancelOauthAttempt(
  integrationId: string,
  attemptId: string,
): Promise<OauthCancelOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    await adapter.cancelOauthAttempt(integrationId, attemptId);
    return { ok: true };
  } catch (error) {
    const httpStatus = error instanceof Error ? (error as { status?: number }).status : 0;
    if (httpStatus === 404) {
      return { status: 404, error: `tentativa '${attemptId}' não encontrada (já cancelada ou expirada)` };
    }
    return { status: 502, error: `falha ao cancelar a tentativa: ${errorMessage(error)}` };
  }
}

