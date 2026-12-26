import { ensureProviderMeta, getProviderMeta } from "../db/providers.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";
import { retryOn404 } from "../services/modelCatalog.js";

export type SyncProvidersResult = {
  providers: number;
  inserted: number;
  updated: number;
  removedStale: number;
  skippedCustom: string[];
  models: number;
};

// v3: o catálogo de provedores/modelos NÃO vive mais no SQLite (fonte única é
// a config isolada + motor). Este sync reduz-se a garantir linhas de
// metadados (max_concurrency/enabled) para os providers que o motor expõe —
// upsert preguiçoso com defaults por tipo (1 local / 3 nuvem).
// Nunca apaga linhas de metadados: são do app, não um espelho do motor.
export async function syncProvidersFromSidecar(adapter: OpencodeAdapter): Promise<SyncProvidersResult> {
  const providers = await retryOn404(() => adapter.listProviders());

  const result: SyncProvidersResult = {
    providers: providers.length,
    inserted: 0,
    updated: 0,
    removedStale: 0,
    skippedCustom: [],
    models: 0,
  };

  for (const provider of providers) {
    const existed = Boolean(getProviderMeta(provider.id));
    ensureProviderMeta(provider.id, { baseUrl: provider.settings?.baseURL ?? null });
    if (existed) result.updated += 1;
    else result.inserted += 1;
  }

  return result;
}
