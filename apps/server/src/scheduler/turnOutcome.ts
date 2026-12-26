import type { SidecarSessionMessage } from "../opencode/OpencodeAdapter.js";

// Desfecho de turno do scheduler: lógica pura sobre as mensagens da sessão
// (testada em turnOutcome.test.ts).
//
// Regra de ouro — nunca reler estado de turno ANTIGO: um `idle` só vale para
// o turno atual se `time.created >= promptSentAt`. Sem esse corte, um turno
// anterior falhado acusa "erro fantasma" num turno novo que sai cedo sem
// gerar idle próprio.
//
// Unidades: `time.created` do motor é epoch em MILISSEGUNDOS (13 dígitos,
// mesma base de `Date.now()` — confirmado empiricamente no storage do motor
// v2.6.7); `promptSentAt` também é `Date.now()`. Comparar direto.
//
// Ordem: a API do side-car devolve MAIS RECENTE PRIMEIRO — sempre ordenar por
// `time.created` crescente antes de interpretar a sequência.

export type TurnOutcome = { text: string | null; error: string | null };

// O turno atual já terminou? (existe `idle` posterior ao prompt enviado).
// Usado pela guarda do /wait para sair da espera "virar running" em falhas
// rápidas que terminam entre os polls.
export function hasTurnOutcome(messages: SidecarSessionMessage[], promptSentAt: number): boolean {
  return messages.some((m) => m.type === "idle" && (m.time?.created ?? 0) >= promptSentAt);
}

// Resolve o desfecho do turno atual:
// - `idle` 'failed' só conta se >= promptSentAt (idle antigo não vira erro);
//   em falha, reporta o erro real do motor em vez de texto;
// - texto do turno = última `assistant` POSTERIOR à última `user` (o prompt
//   deste turno); sem assistant nova -> text: null (o chamador trata como
//   resposta vazia — nunca reler assistant de turno anterior).
export function resolveTurnOutcome(
  messages: SidecarSessionMessage[],
  promptSentAt: number,
): TurnOutcome {
  // Ordena por horário (crescente): não dependemos da ordem da API.
  const ordered = [...messages].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));

  // Turno falho no motor (provider.no-route etc.) DESSE turno: reporta o erro
  // real em vez de reler uma assistant antiga da sessão.
  let lastIdle: SidecarSessionMessage | undefined;
  for (const m of ordered) {
    if (m.type === "idle" && (m.time?.created ?? 0) >= promptSentAt) lastIdle = m;
  }
  if (lastIdle?.outcome === "failed") {
    const detail = lastIdle.error?.message || lastIdle.error?.type || "motivo não informado";
    return {
      text: null,
      error: `turno falhou no motor (${lastIdle.error?.type ?? "erro"}): ${detail}`,
    };
  }

  // Texto do turno: última assistant depois da última mensagem user. Sem
  // assistant nova = resposta vazia (tratada pelo chamador).
  let lastUserIdx = -1;
  for (let i = 0; i < ordered.length; i++) if (ordered[i]?.type === "user") lastUserIdx = i;
  const afterUser = lastUserIdx >= 0 ? ordered.slice(lastUserIdx + 1) : ordered;
  let last: SidecarSessionMessage | undefined;
  for (const m of afterUser) if (m.type === "assistant") last = m;
  return { text: extractAssistantText(last), error: null };
}

// Extrai o texto da mensagem assistant (content[{type:"text",text}]).
function extractAssistantText(message: unknown): string | null {
  if (!message || typeof message !== "object") return null;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}
