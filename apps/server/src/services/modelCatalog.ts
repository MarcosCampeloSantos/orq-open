import type {
  ModelProviderCard,
  ModelsListResult,
  ProviderModel,
  ProviderPublic,
} from "@orq-open/shared";
import { getProviderMeta } from "../db/providers.js";
import { listModelAccess } from "../db/modelAccess.js";
import type {
  SidecarCredentialEntry,
  SidecarModelInfo,
  SidecarProviderInfo,
} from "../opencode/OpencodeAdapter.js";
import {
  packageToProtocol,
  readIsolatedConfig,
  type EncodedModel,
  type IsolatedConfigDoc,
} from "../sidecar/configGenerator.js";
import { defaultMaxConcurrency, inferProviderKind } from "./providerKind.js";
import {
  engineAdapter,
  isolatedHome,
  readConfigSafe,
  retryOn404,
  toFileModel,
  toProviderModel,
} from "./modelShared.js";
import { testConnectivity } from "./modelConnectivity.js";

// Fonte única de provedores/modelos: config isolada do motor (providers
// custom) + catálogo carregado pelo motor (builtin/integrações) + metadados
// próprios do SQLite (max_concurrency/enabled/limites manuais de contexto e
// saída). Mutações gravam no arquivo e o motor faz hot-reload em ~1,5s sem
// restart — nada aqui reinicia o motor.
//
// Fatia modular (zero mudança de comportamento): base compartilhada em
// modelShared.ts, connectivity em modelConnectivity.ts, refresh local em
// modelDiscovery.ts e integrações/autenticação em modelIntegrations.ts. Este
// arquivo fica com o núcleo do catálogo (engine view, catálogo do gateway,
// cards e snapshot público) e reexporta a superfície pública original no fim.

let lastGoodCards: ModelProviderCard[] | null = null;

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

// ------------------------------------------------------------------ cards --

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

// ------------------------------------------- superfície pública original --
// Reexports dos módulos temáticos: todo consumidor de modelCatalog.js continua
// funcionando sem alteração (initModelCatalog, retryOn404, testConnectivity,
// refreshLocalCustomProviders, integrações/oauth etc.).

export {
  engineAdapter,
  initModelCatalog,
  isolatedHome,
  resyncAgentsGuardrails,
  retryOn404,
  sleep,
  toFileModel,
  toProviderModel,
} from "./modelShared.js";
export {
  extractDiscoveredModels,
  extractModelIds,
  resolveProviderTarget,
  testConnectivity,
} from "./modelConnectivity.js";
export type { ProviderTarget } from "./modelConnectivity.js";
export { refreshLocalCustomProviders } from "./modelDiscovery.js";
export type { RefreshOutcome } from "./modelDiscovery.js";
export {
  cancelOauthAttempt,
  catalogQuery,
  connectIntegration,
  disconnectIntegration,
  getOauthAttemptStatus,
  startIntegrationOauth,
  toCatalogEntry,
} from "./modelIntegrations.js";
export type {
  CatalogQueryResult,
  ConnectOutcome,
  DisconnectOutcome,
  OauthCancelOutcome,
  OauthStartOutcome,
  OauthStatusOutcome,
} from "./modelIntegrations.js";
