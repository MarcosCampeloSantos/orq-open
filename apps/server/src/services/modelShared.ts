import type { ProviderModel } from "@orq-open/shared";
import type { OpencodeAdapter, SidecarModelInfo } from "../opencode/OpencodeAdapter.js";
import {
  readIsolatedConfig,
  syncAgentsSection,
  type EncodedModel,
  type IsolatedConfigDoc,
} from "../sidecar/configGenerator.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

// Base compartilhada do catálogo de modelos (extraída de modelCatalog.ts para
// que discovery/connectivity/integrations dependem daqui sem ciclo):
// referência do motor isolado, acesso tolerante à config isolada, retry de
// 404 e transformações Model.Info/arquivo -> ProviderModel.

let managerRef: SidecarManager | null = null;

export function initModelCatalog(manager: SidecarManager): void {
  managerRef = manager;
}

// homeDir da config isolada (sempre disponível após initModelCatalog).
export function isolatedHome(): string {
  if (!managerRef) throw new Error("modelCatalog não inicializado");
  return managerRef.status().homeDir;
}

// Re-sincroniza o system dos agentes após mutações de provider que podem
// mudar as portas dos provedores locais (os guardrails injetados derivam as
// portas da config isolada — runtimeGuardrails.ts). Best-effort: config
// ausente/corrompida não desfaz a mutação já aplicada (o hot-reload do motor
// pega a próxima escrita).
export function resyncAgentsGuardrails(): void {
  if (!managerRef) return;
  try {
    syncAgentsSection(isolatedHome(), managerRef.getRuntimeGuardrailContext());
  } catch {
    // best-effort: nunca derruba a mutação de provider
  }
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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Config isolada tolerante a falha: arquivo ausente/corrompido -> null.
export function readConfigSafe(): IsolatedConfigDoc | null {
  try {
    return readIsolatedConfig(isolatedHome());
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
