import type { ProviderModel } from "@orq-open/shared";
import { listEnabledCustomProviderRows } from "../db/providers.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";

export type ConfigValidation = {
  ok: boolean;
  expected: { id: string; models: string[] }[];
  problems: string[];
};

function parseModelIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return (parsed as ProviderModel[])
      .map((model) => (model && typeof model.id === "string" ? model.id : ""))
      .filter((id) => id.length > 0);
  } catch {
    return [];
  }
}

// Valida a config isolada gerada (configGenerator) contra o schema REAL que o
// side-car carregou: GET /api/config -> info.providers (Config.ProviderEncoded).
// Confere, para cada provider custom habilitado: presença, settings.baseURL e
// conjunto de models. Se o arquivo fosse rejeitado/ignorado pelo binário,
// o provider ficaria ausente e a validação falharia.
export async function validateSidecarConfig(adapter: OpencodeAdapter): Promise<ConfigValidation> {
  const docs = await adapter.listConfigDocuments();

  // Merge dos providers de todos os documentos carregados (o isolado é a fonte
  // dos custom; documentos default não definem slugs do projeto).
  const merged: Record<string, Record<string, unknown>> = {};
  for (const doc of docs) {
    const providers = doc.info?.providers;
    if (providers && typeof providers === "object") Object.assign(merged, providers);
  }

  const rows = listEnabledCustomProviderRows();
  const expected = rows.map((row) => ({ id: row.id, models: parseModelIds(row.models) }));
  const problems: string[] = [];

  for (const { id, models } of expected) {
    const entry = merged[id];
    if (!entry || typeof entry !== "object") {
      problems.push(`provider '${id}' ausente da config carregada pelo side-car`);
      continue;
    }
    const row = rows.find((candidate) => candidate.id === id);
    const settings = (entry.settings ?? {}) as Record<string, unknown>;
    if (row?.base_url && settings.baseURL !== row.base_url) {
      problems.push(
        `provider '${id}': settings.baseURL '${String(settings.baseURL ?? "")}' != '${row.base_url}'`,
      );
    }
    const encodedModels = (entry.models ?? {}) as Record<string, unknown>;
    const foundIds = Object.keys(encodedModels).sort();
    const wantIds = [...models].sort();
    if (JSON.stringify(foundIds) !== JSON.stringify(wantIds)) {
      problems.push(
        `provider '${id}': models carregados [${foundIds.join(", ")}] != esperados [${wantIds.join(", ")}]`,
      );
    }
  }

  return { ok: problems.length === 0, expected, problems };
}
