import type { ProviderModel } from "@orq-open/shared";
import { deleteStaleBuiltinProviders, upsertBuiltinProvider } from "../db/providers.js";
import type { OpencodeAdapter, SidecarModelInfo, SidecarProviderInfo } from "../opencode/OpencodeAdapter.js";

export type SyncProvidersResult = {
  providers: number;
  inserted: number;
  updated: number;
  removedStale: number;
  skippedCustom: string[];
  models: number;
};

// Heurística local/cloud para provedores nativos do side-car
// (o catálogo de integrações mistura runtimes locais e APIs em nuvem).
function inferKind(id: string): "local" | "cloud" {
  const lower = id.toLowerCase();
  if (lower.includes("local") || lower.includes("lmstudio") || lower.includes("vllm") || lower.includes("llama")) {
    return "local";
  }
  if (lower.includes("ollama") && !lower.includes("cloud")) return "local";
  return "cloud";
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

// Model.Info do side-car -> ProviderModel do projeto.
function toProviderModel(model: SidecarModelInfo): ProviderModel {
  const id = model.modelID ?? model.id;
  return {
    id,
    name: model.name || id,
    // Limites vindos do catálogo; fallback conservador quando ausentes.
    contextLimit: positiveOr(model.limit?.context, 128_000),
    outputLimit: positiveOr(model.limit?.output, 8_192),
    supportsImages: model.capabilities?.input?.includes("image") ?? false,
    reasoningEfforts: (model.variants ?? []).map((variant) => variant.id),
  };
}

// Sincroniza os provedores nativos (integrações conectadas) do side-car
// para o SQLite do projeto como source='opencode-builtin'.
// Regras: nunca toca em source='custom'; preserva api_key/max_concurrency/
// configured/enabled locais no update; falha inteira se o side-car não responder
// (evita sobrescrever models com lista vazia por acidente).
export async function syncProvidersFromSidecar(adapter: OpencodeAdapter): Promise<SyncProvidersResult> {
  const providers = await adapter.listProviders();
  const models = await adapter.listModels();

  const modelsByProvider = new Map<string, ProviderModel[]>();
  for (const model of models) {
    const list = modelsByProvider.get(model.providerID) ?? [];
    list.push(toProviderModel(model));
    modelsByProvider.set(model.providerID, list);
  }

  const result: SyncProvidersResult = {
    providers: providers.length,
    inserted: 0,
    updated: 0,
    removedStale: 0,
    skippedCustom: [],
    models: 0,
  };

  for (const provider of providers) {
    const providerModels = modelsByProvider.get(provider.id) ?? [];
    const outcome = upsertBuiltinProvider({
      id: provider.id,
      name: provider.name || provider.id,
      kind: inferKind(provider.id),
      baseUrl: provider.settings?.baseURL ?? null,
      models: providerModels,
    });

    if (outcome === "skipped-custom") {
      result.skippedCustom.push(provider.id);
      continue;
    }
    if (outcome === "inserted") result.inserted += 1;
    else result.updated += 1;
    result.models += providerModels.length;
  }

  // Mirror: builtins que deixaram de existir no side-car saem do banco
  // (ex.: integração desconectada). Guard interno: lista vazia nunca apaga.
  result.removedStale = deleteStaleBuiltinProviders(providers.map((provider) => provider.id));

  return result;
}
