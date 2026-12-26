import { readIsolatedConfig } from "./configGenerator.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";

export type ConfigValidation = {
  ok: boolean;
  expected: { id: string; models: string[] }[];
  problems: string[];
};

// v3: valida a config isolada (fonte única) contra o schema REAL que o motor
// carregou: GET /api/config -> info.providers (Config.ProviderEncoded).
// Confere, para cada provider do arquivo: presença no que o motor carregou e
// conjunto de models. Se o arquivo fosse rejeitado/ignorado pelo binário, o
// provider ficaria ausente e a validação falharia.
export async function validateSidecarConfig(
  adapter: OpencodeAdapter,
  homeDir: string,
): Promise<ConfigValidation> {
  const docs = await adapter.listConfigDocuments();

  // Merge dos providers de todos os documentos carregados (o isolado é a fonte
  // dos custom; documentos default não definem slugs do projeto).
  const merged: Record<string, Record<string, unknown>> = {};
  for (const doc of docs) {
    const providers = doc.info?.providers;
    if (providers && typeof providers === "object") Object.assign(merged, providers);
  }

  let fileProviders: Record<string, { models?: Record<string, unknown>; settings?: Record<string, string> }> = {};
  try {
    const fileDoc = readIsolatedConfig(homeDir);
    fileProviders = (fileDoc?.providers ?? {}) as typeof fileProviders;
  } catch {
    // JSON corrompido: esperado vazio; os problemas reportados abaixo ficam claros.
  }

  const expected = Object.entries(fileProviders).map(([id, entry]) => ({
    id,
    models: Object.keys(entry.models ?? {}).sort(),
  }));
  const problems: string[] = [];

  for (const { id, models } of expected) {
    const entry = merged[id];
    if (!entry || typeof entry !== "object") {
      problems.push(`provider '${id}' ausente da config carregada pelo motor`);
      continue;
    }
    const foundIds = Object.keys((entry.models ?? {}) as Record<string, unknown>).sort();
    if (JSON.stringify(foundIds) !== JSON.stringify(models)) {
      problems.push(
        `provider '${id}': models carregados [${foundIds.join(", ")}] != esperados [${models.join(", ")}]`,
      );
    }
  }

  return { ok: problems.length === 0, expected, problems };
}
