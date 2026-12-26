import { defaultMaxConcurrency, inferProviderKind } from "../services/providerKind.js";
import { queryAll, queryGet, queryRun } from "./index.js";
import type { ProviderRow } from "./mappers.js";

// v3: a tabela providers guarda SOMENTE metadados próprios do app
// (concorrência e ativação por providerId). Nome/URL/chave/modelos vivem na
// config isolada do motor (fonte única — services/modelCatalog.ts).

const PROVIDER_COLUMNS = `id, max_concurrency, enabled`;

export function listProviderMetaRows(): ProviderRow[] {
  return queryAll<ProviderRow>(`SELECT ${PROVIDER_COLUMNS} FROM providers ORDER BY id`);
}

export function getProviderMeta(id: string): ProviderRow | undefined {
  return queryGet<ProviderRow>(`SELECT ${PROVIDER_COLUMNS} FROM providers WHERE id = ?`, id);
}

// Concorrência efetiva de um provider: linha de metadados ou default por
// heurística local/cloud (1 local / 3 nuvem). Não exige linha no SQLite.
export function getEffectiveMaxConcurrency(providerId: string): number {
  const row = getProviderMeta(providerId);
  if (row) return Number(row.max_concurrency);
  return defaultMaxConcurrency(inferProviderKind(providerId));
}

export type EnsureProviderMetaOptions = {
  maxConcurrency?: number;
  enabled?: boolean;
};

// Upsert preguiçoso: cria a linha de metadados com default por tipo quando
// não existe (preserva valores existentes no update parcial).
export function ensureProviderMeta(id: string, options: EnsureProviderMetaOptions = {}): ProviderRow {
  const existing = getProviderMeta(id);
  if (existing) {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (options.maxConcurrency !== undefined) {
      sets.push("max_concurrency = ?");
      params.push(options.maxConcurrency);
    }
    if (options.enabled !== undefined) {
      sets.push("enabled = ?");
      params.push(options.enabled ? 1 : 0);
    }
    if (sets.length > 0) {
      params.push(id);
      queryRun(`UPDATE providers SET ${sets.join(", ")} WHERE id = ?`, ...params);
    }
    return getProviderMeta(id)!;
  }

  queryRun(
    `INSERT INTO providers (id, max_concurrency, enabled) VALUES (?, ?, ?)`,
    id,
    options.maxConcurrency ?? defaultMaxConcurrency(inferProviderKind(id)),
    options.enabled === undefined ? 1 : options.enabled ? 1 : 0,
  );
  return getProviderMeta(id)!;
}

// Remove a linha de metadados (provider saiu da config isolada / motor).
export function deleteProviderMeta(id: string): void {
  queryRun("DELETE FROM providers WHERE id = ?", id);
}

// Limpa provider_id/model_id/reasoning_effort dos agentes que referenciavam o
// provider (a FK ON DELETE SET NULL cuidaria só de provider_id). Devolve
// quantos agentes foram afetados.
export function clearAgentsReferencingProvider(providerId: string): number {
  const result = queryRun(
    `UPDATE agents SET provider_id = NULL, model_id = NULL, reasoning_effort = NULL WHERE provider_id = ?`,
    providerId,
  );
  return Number(result.changes);
}

// Limpa apenas modelo/effort dos agentes que usavam um modelo específico do
// provider (o provider continua válido). Devolve quantos foram afetados.
export function clearAgentsUsingModel(providerId: string, modelId: string): number {
  const result = queryRun(
    `UPDATE agents SET model_id = NULL, reasoning_effort = NULL WHERE provider_id = ? AND model_id = ?`,
    providerId,
    modelId,
  );
  return Number(result.changes);
}
