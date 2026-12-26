import type { ProviderModel } from "@orq-open/shared";
import { listModelLimits } from "../db/modelLimits.js";
import {
  discoveredModelEntry,
  packageToProtocol,
  writeIsolatedConfig,
  type EncodedModel,
  type EncodedProvider,
} from "../sidecar/configGenerator.js";
import { extractDiscoveredModels } from "./modelConnectivity.js";
import { errorMessage, isolatedHome, readConfigSafe, toFileModel } from "./modelShared.js";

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
