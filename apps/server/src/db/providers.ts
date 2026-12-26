import type { CreateProviderInput, ProviderModel, ProviderPublic, UpdateProviderInput } from "@orq-open/shared";
import { queryAll, queryGet, queryRun } from "./index.js";
import { toProviderPublic, type ProviderRow } from "./mappers.js";

const PROVIDER_COLUMNS = `id, name, source, protocol, kind, base_url, api_key, models,
  max_concurrency, configured, enabled, created_at, updated_at`;

// Input do sync dos provedores nativos do side-car (OpenCode).
export type BuiltinProviderInput = {
  id: string;
  name: string;
  kind: "local" | "cloud";
  baseUrl: string | null;
  models: ProviderModel[];
};

export type UpsertBuiltinResult = "inserted" | "updated" | "skipped-custom";

export function listProviderRows(): ProviderRow[] {
  return queryAll<ProviderRow>(`SELECT ${PROVIDER_COLUMNS} FROM providers ORDER BY rowid`);
}

export function listCustomProviderRows(): ProviderRow[] {
  return queryAll<ProviderRow>(
    `SELECT ${PROVIDER_COLUMNS} FROM providers WHERE source = 'custom' ORDER BY rowid`,
  );
}

export function listEnabledCustomProviderRows(): ProviderRow[] {
  return queryAll<ProviderRow>(
    `SELECT ${PROVIDER_COLUMNS} FROM providers WHERE source = 'custom' AND enabled = 1 ORDER BY rowid`,
  );
}

export function getProviderRow(id: string): ProviderRow | undefined {
  return queryGet<ProviderRow>(`SELECT ${PROVIDER_COLUMNS} FROM providers WHERE id = ?`, id);
}

export function countBuiltinProviders(): number {
  const row = queryGet<{ n: number | bigint }>(
    `SELECT COUNT(*) AS n FROM providers WHERE source = 'opencode-builtin'`,
  );
  return Number(row?.n ?? 0);
}

// Upsert de provedor nativo (source='opencode-builtin', protocol='builtin').
// Nunca toca em linhas source='custom' (devolve 'skipped-custom').
// Em update preserva os campos locais: api_key, max_concurrency, configured, enabled.
export function upsertBuiltinProvider(input: BuiltinProviderInput): UpsertBuiltinResult {
  const existing = getProviderRow(input.id);
  if (existing && existing.source !== "opencode-builtin") {
    return "skipped-custom";
  }

  const now = new Date().toISOString();
  const modelsJson = JSON.stringify(input.models);

  if (existing) {
    queryRun(
      `UPDATE providers
         SET name = ?, kind = ?, base_url = ?, models = ?, updated_at = ?
       WHERE id = ?`,
      input.name,
      input.kind,
      input.baseUrl,
      modelsJson,
      now,
      input.id,
    );
    return "updated";
  }

  queryRun(
    `INSERT INTO providers
       (id, name, source, protocol, kind, base_url, api_key, models,
        max_concurrency, configured, enabled, created_at, updated_at)
     VALUES (?, ?, 'opencode-builtin', 'builtin', ?, ?, NULL, ?, 1, 1, 1, ?, ?)`,
    input.id,
    input.name,
    input.kind,
    input.baseUrl,
    modelsJson,
    now,
    now,
  );
  return "inserted";
}

// ----- CRUD de providers custom (source='custom') -----

// Insere provider custom. source fixo 'custom'; api_key só entra no banco
// (nunca volta para a resposta — ProviderPublic expõe apenas hasApiKey).
export function insertCustomProvider(input: CreateProviderInput): ProviderPublic {
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO providers
       (id, name, source, protocol, kind, base_url, api_key, models,
        max_concurrency, configured, enabled, created_at, updated_at)
     VALUES (?, ?, 'custom', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    input.id,
    input.name,
    input.protocol,
    input.kind,
    input.baseUrl ?? null,
    input.apiKey ?? null,
    JSON.stringify(input.models ?? []),
    input.maxConcurrency ?? 1,
    input.enabled === undefined ? 1 : input.enabled ? 1 : 0,
    now,
    now,
  );
  const row = getProviderRow(input.id);
  if (!row) throw new Error(`Falha ao criar o provider custom '${input.id}'`);
  return toProviderPublic(row);
}

// Atualização parcial de provider custom. apiKey: undefined preserva,
// null limpa, string substitui. source nunca muda por este caminho.
export function updateCustomProviderRow(
  id: string,
  input: UpdateProviderInput,
): ProviderPublic | undefined {
  const row = getProviderRow(id);
  if (!row || row.source !== "custom") return undefined;

  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (input.name !== undefined) {
    sets.push("name = ?");
    params.push(input.name);
  }
  if (input.protocol !== undefined) {
    sets.push("protocol = ?");
    params.push(input.protocol);
  }
  if (input.kind !== undefined) {
    sets.push("kind = ?");
    params.push(input.kind);
  }
  if (input.baseUrl !== undefined) {
    sets.push("base_url = ?");
    params.push(input.baseUrl);
  }
  if (input.apiKey !== undefined) {
    sets.push("api_key = ?");
    params.push(input.apiKey);
  }
  if (input.models !== undefined) {
    sets.push("models = ?");
    params.push(JSON.stringify(input.models));
  }
  if (input.maxConcurrency !== undefined) {
    sets.push("max_concurrency = ?");
    params.push(input.maxConcurrency);
  }
  if (input.enabled !== undefined) {
    sets.push("enabled = ?");
    params.push(input.enabled ? 1 : 0);
  }
  if (sets.length === 0) return toProviderPublic(row);

  sets.push("updated_at = ?");
  params.push(new Date().toISOString());
  params.push(id);
  queryRun(`UPDATE providers SET ${sets.join(", ")} WHERE id = ?`, ...params);

  const updated = getProviderRow(id);
  if (!updated) throw new Error(`Falha ao atualizar o provider '${id}'`);
  return toProviderPublic(updated);
}

// Remove provider (builtin ou custom) e limpa explicitamente
// provider_id/model_id/reasoning_effort dos agentes que o referenciavam.
// (A FK ON DELETE SET NULL cuidaria só de provider_id; os outros campos
// precisam de limpeza manual.) Devolve quantos agentes foram afetados.
export function deleteProviderRow(id: string): { affectedAgents: number } | undefined {
  const row = getProviderRow(id);
  if (!row) return undefined;

  const affected = queryGet<{ n: number | bigint }>(
    "SELECT COUNT(*) AS n FROM agents WHERE provider_id = ?",
    id,
  );
  queryRun(
    `UPDATE agents SET provider_id = NULL, model_id = NULL, reasoning_effort = NULL WHERE provider_id = ?`,
    id,
  );
  queryRun("DELETE FROM providers WHERE id = ?", id);
  return { affectedAgents: Number(affected?.n ?? 0) };
}

// Remove builtins que deixaram de existir no side-car (mirror do sync).
// Guard: lista de ativos vazia nunca apaga nada (evita wipe por acidente).
export function deleteStaleBuiltinProviders(activeIds: string[]): number {
  if (activeIds.length === 0) return 0;
  const placeholders = activeIds.map(() => "?").join(", ");
  const result = queryRun(
    `DELETE FROM providers
      WHERE source = 'opencode-builtin' AND id NOT IN (${placeholders})`,
    ...activeIds,
  );
  return Number(result.changes);
}
