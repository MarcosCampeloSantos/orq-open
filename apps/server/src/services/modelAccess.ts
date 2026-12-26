import { upsertModelAccess, type ModelAccessStatus } from "../db/modelAccess.js";
import {
  listModelCards,
  resolveProviderTarget,
  type ProviderTarget,
} from "./modelCatalog.js";

// Verificação de acesso dos modelos de um provider custom: a listagem pública
// (<baseUrl>/models) NÃO filtra por conta, então o único sinal confiável é a
// requisição de uso — sonda cada modelo com uma chamada mínima (max_tokens 1)
// e classifica a resposta:
//   2xx            -> ok
//   402            -> blocked/billing (modelo pago, saldo vazio/plano)
//   401/403        -> blocked/auth    (chave inválida/sem permissão)
//   429 + FreeUsageLimitError -> ok/free_engine (modelo gratuito OpenCode: a
//                               chamada direta é recusada, mas via motor — o
//                               caminho deste app — funciona; não é cota)
//   429 (outros)   -> blocked/quota   (rate-limit real)
//   outros         -> blocked/other   (motivo do gateway no detail)
//   exceção/timeout-> unknown         (falha ao verificar)
// Resultados persistem no SQLite (model_access) e a UI marca em vermelho os
// bloqueados. Builtins ficam de fora: o motor já curva os modelos expostos
// conforme a credencial (e o adapter descarta o segredo das credenciais —
// a sonda não tem como autenticar sem atravessar a fronteira de segurança).

export type AccessProbeResult = {
  status: ModelAccessStatus;
  reason?: string;
  detail?: string;
};

export type AccessCheckStartOutcome =
  | { ok: true; total: number }
  | { status: number; error: string };

export type AccessProgress = {
  running: boolean;
  done: number;
  total: number;
  summary?: { ok: number; blocked: number; unknown: number };
};

type AccessJob = {
  startedAt: number;
  done: number;
  total: number;
  summary: { ok: number; blocked: number; unknown: number };
  finishedAt: number | null;
};

// Jobs em memória (por provider): progresso acompanhável via polling da UI.
// Se o server reiniciar no meio, o job some — o botão pode ser acionado de novo.
const accessJobs = new Map<string, AccessJob>();

const ACCESS_CONCURRENCY = 6;
const PROBE_TIMEOUT_MS = 10_000;

// Erro do gateway (JSON OpenAI/Anthropic ou texto cru) -> mensagem (tooltip) e
// tipo (ex.: "FreeUsageLimitError"), para classificação específica do 429.
function extractGatewayError(text: string): { message: string; type?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { message: "" };
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown; type?: unknown };
      message?: unknown;
      type?: unknown;
    };
    const message = parsed.error?.message ?? parsed.message;
    const rawType = parsed.error?.type ?? parsed.type;
    const type = typeof rawType === "string" ? rawType : undefined;
    if (typeof message === "string" && message.trim()) return { message: message.trim(), type };
    return { message: type ?? trimmed, type };
  } catch {
    // não-JSON: usa o texto cru
    return { message: trimmed };
  }
}

async function probeModel(target: ProviderTarget, modelId: string): Promise<AccessProbeResult> {
  const baseUrl = (target.baseUrl ?? "").replace(/\/+$/, "");
  const anthropic = target.protocol === "anthropic-compatible";
  const url = anthropic ? `${baseUrl}/v1/messages` : `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (anthropic) {
    headers["anthropic-version"] = "2023-06-01";
    if (target.apiKey) headers["x-api-key"] = target.apiKey;
  } else if (target.apiKey) {
    headers.Authorization = `Bearer ${target.apiKey}`;
  }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) return { status: "ok" };
    const { message, type } = extractGatewayError(await res.text());
    const detail = message.slice(0, 200);
    if (res.status === 402) return { status: "blocked", reason: "billing", detail };
    if (res.status === 401 || res.status === 403) {
      return { status: "blocked", reason: "auth", detail };
    }
    if (res.status === 429) {
      // FreeUsageLimitError: modelo gratuito OpenCode. A chamada direta de API é
      // recusada ("Free models work in OpenCode"), mas via motor — exatamente o
      // caminho deste app — funciona (comprovado: credentialID null + succeeded
      // com a chave). Acessível, não cota esgotada. O fallback por mensagem cobre
      // gateway que não envie o campo `type`.
      if (type === "FreeUsageLimitError" || /free models work in opencode/i.test(message)) {
        return {
          status: "ok",
          reason: "free_engine",
          detail:
            "Gratuito — disponível via motor OpenCode (funciona no app); chamada direta de API é bloqueada pelo gateway.",
        };
      }
      return { status: "blocked", reason: "quota", detail };
    }
    return { status: "blocked", reason: "other", detail: detail || `HTTP ${res.status}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "unknown", reason: "error", detail: message.slice(0, 200) };
  }
}

// Pool simples: N workers consumem a fila de modelos (sem dependências).
async function runAccessCheck(
  target: ProviderTarget,
  providerId: string,
  modelIds: string[],
): Promise<void> {
  const job = accessJobs.get(providerId);
  if (!job) return;
  let index = 0;
  const worker = async (): Promise<void> => {
    while (index < modelIds.length) {
      const modelId = modelIds[index];
      index += 1;
      if (modelId === undefined) return;
      const result = await probeModel(target, modelId);
      try {
        upsertModelAccess(providerId, modelId, {
          status: result.status,
          reason: result.reason,
          detail: result.detail,
        });
      } catch {
        // SQLite local: falha pontual não interrompe a varredura.
      }
      job.done += 1;
      if (result.status === "ok") job.summary.ok += 1;
      else if (result.status === "blocked") job.summary.blocked += 1;
      else job.summary.unknown += 1;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(ACCESS_CONCURRENCY, modelIds.length) }, () => worker()),
  );
  job.finishedAt = Date.now();
}

// POST /api/models/:providerId/check-access — inicia a varredura (assíncrona;
// progresso via GET). 409 se já houver job em voo para o provider.
export async function startModelAccessCheck(providerId: string): Promise<AccessCheckStartOutcome> {
  const existing = accessJobs.get(providerId);
  if (existing && existing.finishedAt === null) {
    return { status: 409, error: "verificação de acesso já em andamento para este provider" };
  }
  const target = await resolveProviderTarget(providerId);
  if (!target) {
    return { status: 404, error: `provider '${providerId}' não encontrado (config isolada ou motor)` };
  }
  if (target.source !== "custom") {
    return {
      status: 400,
      error:
        "verificação de acesso disponível para providers custom — os builtins são curados pelo motor conforme a credencial conectada",
    };
  }
  if (!target.baseUrl) {
    return { status: 400, error: `provider '${providerId}' sem baseUrl resolvível` };
  }
  const cards = await listModelCards();
  const card = cards.providers.find((candidate) => candidate.id === providerId);
  if (!card) {
    return { status: 404, error: `provider '${providerId}' não encontrado na listagem` };
  }
  // Modelos já bloqueados pelo motor (sem credencial) ficam de fora: o card já
  // explica ("requer autenticação") e a sonda só somaria ruído (401).
  const modelIds = card.models
    .filter((model) => model.available !== false)
    .map((model) => model.id);
  if (modelIds.length === 0) {
    return { status: 400, error: "provider sem modelos disponíveis para verificar" };
  }
  accessJobs.set(providerId, {
    startedAt: Date.now(),
    done: 0,
    total: modelIds.length,
    summary: { ok: 0, blocked: 0, unknown: 0 },
    finishedAt: null,
  });
  void runAccessCheck(target, providerId, modelIds);
  return { ok: true, total: modelIds.length };
}

// GET /api/models/:providerId/check-access — progresso (running/done/total +
// summary quando concluído). Sem job = nada em voo.
export function getAccessProgress(providerId: string): AccessProgress {
  const job = accessJobs.get(providerId);
  if (!job) return { running: false, done: 0, total: 0 };
  const running = job.finishedAt === null;
  return {
    running,
    done: job.done,
    total: job.total,
    summary: running ? undefined : job.summary,
  };
}