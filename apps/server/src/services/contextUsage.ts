// Uso de contexto do chat (Fase 3) — LÓGICA PURA (sem DB/motor), testável em
// services/contextUsage.test.ts:
// - marcadores de sistema gravados em chat_messages (role 'system') que
//   dividem a linha do tempo do histórico;
// - cálculo dos tokens usados na sessão atual para a barra do drawer.
// Regra da barra: tokensInput + tokensCacheRead do turno assistant MAIS
// RECENTE com tokens APÓS o último marcador "— Nova sessão —". Compactação
// NÃO zera a barra (só a nova sessão divide o escopo) — após compactar, o
// turno seguinte reporta tokens reais menores e a barra se corrige sozinha.

export const NEW_SESSION_MARKER = "— Nova sessão —";
export const COMPACTION_MARKER = "— Contexto compactado —";

// Forma mínima que o cálculo precisa (ChatMessage satisfaz estruturalmente).
export type ContextUsageMessage = {
  role: string;
  content: string;
  tokensInput?: number | null;
  tokensCacheRead?: number | null;
};

// Tokens usados na sessão atual do histórico. Recorte: do último marcador
// "— Nova sessão —" em diante (sem marcador: histórico inteiro). Dentro do
// recorte, o assistant MAIS RECENTE com pelo menos um campo de token usado —
// turno falho sem tokens não zera a barra (a sessão do agente ainda carrega o
// contexto do último turno bom). Sem candidato: 0 (nunca herda da sessão
// anterior ao marcador).
export function computeUsedTokens(messages: readonly ContextUsageMessage[]): number {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === "system" && m.content === NEW_SESSION_MARKER) {
      start = i + 1;
      break;
    }
  }
  for (let i = messages.length - 1; i >= start; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    const input = m.tokensInput ?? 0;
    const cacheRead = m.tokensCacheRead ?? 0;
    if (input > 0 || cacheRead > 0) return input + cacheRead;
  }
  return 0;
}
