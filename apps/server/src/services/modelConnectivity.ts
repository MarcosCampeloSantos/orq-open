import type { ProviderModel, ProviderTestResult } from "@orq-open/shared";
import { packageToProtocol } from "../sidecar/configGenerator.js";
import { engineAdapter, errorMessage, readConfigSafe, retryOn404 } from "./modelShared.js";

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
