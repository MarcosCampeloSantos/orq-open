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

// Tokens reais do turno (componentes reportados pelo motor v2.6.7 — frame
// session.step.ended e mensagem assistant gravada). Componentes disjuntos: a
// sonda real mostrou reasoning(44) > output(12), ou seja reasoning NÃO é
// subconjunto de output; cache.read fica separado de input. `total` é a soma
// dos componentes reportados (nunca uma estimativa: sem dado -> null).
export type TurnTokens = {
  input: number | null;
  output: number | null;
  reasoning: number | null;
  cacheRead: number | null;
  total: number | null;
};

export type TurnDetails = {
  // Pensamento ACUMULADO de TODAS as assistant do turno (partes
  // content[{type:"reasoning"}], ordem cronológica, steps separados por linha
  // em branco — REASONING_STEP_SEPARATOR). Turno multistep: os pensamentos
  // intermediários também ficam no histórico (não só o da resposta final).
  reasoning: string | null;
  // Tokens somados de TODAS as assistant do turno (multi-step: soma dos steps).
  tokens: TurnTokens | null;
};

// O turno atual já terminou? (existe `idle` posterior ao prompt enviado).
// Usado pela guarda do /wait para sair da espera "virar running" em falhas
// rápidas que terminam entre os polls.
export function hasTurnOutcome(messages: SidecarSessionMessage[], promptSentAt: number): boolean {
  return messages.some((m) => m.type === "idle" && (m.time?.created ?? 0) >= promptSentAt);
}

// Ordena por horário (crescente): não dependemos da ordem da API.
function byTime(a: SidecarSessionMessage, b: SidecarSessionMessage): number {
  return (a.time?.created ?? 0) - (b.time?.created ?? 0);
}

// Assistants do turno atual: depois da última mensagem `user` (o prompt deste
// turno), em ordem cronológica. Sem assistant nova -> lista vazia (o chamador
// trata como resposta vazia — nunca reler assistant de turno anterior).
// Exportada também para chatActivity.ts (atividades do turno = partes tool
// dessas mesmas assistants).
export function turnAssistants(ordered: SidecarSessionMessage[]): SidecarSessionMessage[] {
  let lastUserIdx = -1;
  for (let i = 0; i < ordered.length; i++) if (ordered[i]?.type === "user") lastUserIdx = i;
  const afterUser = lastUserIdx >= 0 ? ordered.slice(lastUserIdx + 1) : ordered;
  return afterUser.filter((m) => m.type === "assistant");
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
  const ordered = [...messages].sort(byTime);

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
  const assistants = turnAssistants(ordered);
  const last = assistants[assistants.length - 1];
  return { text: extractPartsText(last, "text"), error: null };
}

// Reasoning + tokens reais do turno (lógica pura, testada em
// reasoningTokens.test.ts):
// - reasoning: partes {type:"reasoning"} de TODAS as assistant do turno,
//   acumuladas em ordem cronológica e separadas por linha em branco
//   (turno multistep: pensamentos intermediários também ficam no histórico);
//   steps sem parte de reasoning são pulados; nenhum -> null;
// - tokens: soma dos `tokens` de TODAS as assistant do turno (turno com tool
//   calls soma cada step); motor sem `tokens` -> null (nunca estimar).
//
// Separador entre steps: linha em branco ("\n\n") — múltiplas partes
// reasoning de UMA mesma assistant continuam unidas por "\n" (regra original
// do extractPartsText). Sem marcador artificial: o campo permanece texto puro
// do modelo (a UI renderiza como está; o contrato é string|null).
const REASONING_STEP_SEPARATOR = "\n\n";

export function extractTurnDetails(messages: SidecarSessionMessage[]): TurnDetails {
  const ordered = [...messages].sort(byTime);
  const assistants = turnAssistants(ordered);

  // Acumula o reasoning de TODAS as assistants do turno em ordem cronológica
  // (mesma janela de tokens/atividades — turnAssistants): steps sem parte de
  // reasoning não criam gap vazio; todos vazios -> null (modelo sem
  // raciocínio: semântica inalterada).
  const steps: string[] = [];
  for (const m of assistants) {
    const step = extractPartsText(m, "reasoning");
    if (step) steps.push(step);
  }
  const reasoning = steps.length > 0 ? steps.join(REASONING_STEP_SEPARATOR) : null;

  let input: number | null = null;
  let output: number | null = null;
  let reasoningTokens: number | null = null;
  let cacheRead: number | null = null;
  for (const m of assistants) {
    const t = m.tokens;
    if (!t) continue;
    if (typeof t.input === "number") input = (input ?? 0) + t.input;
    if (typeof t.output === "number") output = (output ?? 0) + t.output;
    if (typeof t.reasoning === "number") reasoningTokens = (reasoningTokens ?? 0) + t.reasoning;
    if (typeof t.cache?.read === "number") cacheRead = (cacheRead ?? 0) + t.cache.read;
  }
  const hasData =
    input !== null || output !== null || reasoningTokens !== null || cacheRead !== null;
  const tokens: TurnTokens | null = hasData
    ? {
        input,
        output,
        reasoning: reasoningTokens,
        cacheRead,
        total: (input ?? 0) + (output ?? 0) + (reasoningTokens ?? 0) + (cacheRead ?? 0),
      }
    : null;

  return { reasoning, tokens };
}

// Extrai e junta o texto das partes `partType` de uma mensagem
// (content[{type:"text",text}] / {type:"reasoning",text}). Sem partes -> null.
function extractPartsText(
  message: SidecarSessionMessage | undefined,
  partType: string,
): string | null {
  if (!message || !Array.isArray(message.content)) return null;
  const parts: string[] = [];
  for (const part of message.content) {
    if (part && typeof part === "object" && part.type === partType) {
      const text = part.text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}
