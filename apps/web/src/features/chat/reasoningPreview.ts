import type { ChatActivityItem } from "@orq-open/shared";

// Mini frase ao vivo do chat (Fase 4 — UX arejada): helper PURO, zero chamada
// extra de IA. Alimenta a única linha discreta que a bolha de streaming mostra
// enquanto o agente formula (estilo Gemini Web) — no lugar do bloco de
// "Pensamento" aberto e do painel de atividades por padrão.
//
// Prioridades:
// 1. atividade em andamento (`status === 'running'`) → frase curta da ação
//    atual ("Lendo arquivo.ts", "Executando comando", "Aguardando subagente"...);
// 2. senão, a última frase/linha ÚTIL do reasoning (limpa de `#`, `**`, ``,
//    `- ` e espaços múltiplos); trecho final curto (< 12 chars) cede lugar ao
//    penúltimo completo — nada de sílaba solta piscando;
// 3. truncamento seguro em ~85 caracteres (quebra em palavra quando perto,
//    nunca divide par de surrogados/emoji ao meio);
// 4. fallback: nada de reasoning nem atividade ainda → "Pensando"; com texto
//    da resposta já fluindo (`hasContent`) → "" (a linha some: não há o que
//    dizer enquanto a resposta chega).
// Textos visíveis não citam o motor de execução.

export const LIVE_PREVIEW_MAX_CHARS = 85;
// Abaixo disso o trecho parece sílaba solta (meio de frase truncada no stream).
const MIN_USEFUL_FRAGMENT = 12;

// Verbo do resumo (PT-BR, gerado pelo servidor: "ler X", "executar: cmd"...)
// → gerúndio da frase ao vivo.
const SUMMARY_GERUND: Record<string, string> = {
  ler: "Lendo",
  escrever: "Escrevendo",
  editar: "Editando",
  executar: "Executando",
  buscar: "Buscando",
  procurar: "Procurando",
  delegar: "Delegando",
};

// Nome da ferramenta → gerúndio + objeto padrão (quando o resumo falta ou vem
// só o verbo). Espelha summarizeToolInput do servidor.
const TOOL_PHRASE: Record<string, { gerund: string; object: string }> = {
  read: { gerund: "Lendo", object: "arquivo" },
  write: { gerund: "Escrevendo", object: "arquivo" },
  edit: { gerund: "Editando", object: "arquivo" },
  shell: { gerund: "Executando", object: "comando" },
  bash: { gerund: "Executando", object: "comando" },
  glob: { gerund: "Buscando", object: "arquivos" },
  grep: { gerund: "Procurando", object: "em arquivos" },
  subagent: { gerund: "Aguardando", object: "subagente" },
};

// Truncamento seguro: ~max caracteres, quebra no espaço mais próximo (recuo de
// até 15 chars para não deixar palavra pela metade) e nunca corta par de
// surrogados (emoji) ao meio. Termina em "…".
export function truncatePreview(
  text: string,
  max: number = LIVE_PREVIEW_MAX_CHARS,
): string {
  if (text.length <= max) return text;
  let end = max - 1; // espaço reservado para a reticência
  const lastSpace = text.lastIndexOf(" ", end);
  if (lastSpace >= end - 15) end = lastSpace;
  const code = text.charCodeAt(end);
  if (code >= 0xdc00 && code <= 0xdfff) end -= 1; // half de surrogate pair
  return `${text.slice(0, end).trimEnd()}…`;
}

// Frase da atividade em andamento: o resumo PT-BR do servidor vira gerúndio
// ("ler src/App.tsx" → "Lendo src/App.tsx"; "executar: pnpm test" →
// "Executando pnpm test"). Subagente: "Aguardando <alvo>" ou o fallback do
// contrato. Sem resumo, o mapa por nome da ferramenta resolve.
function describeActivity(activity: ChatActivityItem): string {
  if (activity.kind === "subagent") {
    const match = /^delegar para ([^:,\s]+)/.exec(activity.summary?.trim() ?? "");
    return match?.[1] ? `Aguardando ${match[1]}` : "Aguardando subagente";
  }
  const summary = activity.summary?.trim() ?? "";
  if (summary) {
    const spaceIdx = summary.indexOf(" ");
    const rawVerb = spaceIdx === -1 ? summary : summary.slice(0, spaceIdx);
    const verb = rawVerb.replace(/[.:;,-]+$/, "").toLowerCase();
    const gerund = SUMMARY_GERUND[verb];
    if (gerund) {
      const rest = summary.slice(spaceIdx + 1).replace(/^[.:]+\s*/, "").trim();
      if (rest) return `${gerund} ${rest}`;
      const fallback = TOOL_PHRASE[activity.name.toLowerCase()];
      return fallback ? `${gerund} ${fallback.object}` : gerund;
    }
  }
  const tool = TOOL_PHRASE[activity.name.toLowerCase()];
  if (tool) return `${tool.gerund} ${tool.object}`;
  return activity.name; // ferramenta desconhecida: o próprio nome já é curto
}

// Remove a decoração Markdown de uma linha de reasoning: heading (#), citação
// (>), bullet (-/*/+) e lista numerada, **negrito**, `code` e espaços duplos.
function cleanReasoningLine(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\d+[.)]\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Última linha útil do reasoning. Se a última for curta demais (< 12 chars —
// típico de frase interromrida no meio do stream), usa a penúltima completa
// para a linha ao vivo não piscar sílaba solta. Só existindo um trecho, ele
// mesmo é devolvido (melhor que o fallback vazio).
function lastUsefulFragment(reasoning: string): string {
  const fragments = reasoning
    .split(/\r?\n/)
    .map(cleanReasoningLine)
    .filter((line) => line.length > 0);
  if (fragments.length === 0) return "";
  const last = fragments[fragments.length - 1] ?? "";
  if (last.length >= MIN_USEFUL_FRAGMENT) return last;
  if (fragments.length >= 2) return fragments[fragments.length - 2] ?? last;
  return last;
}

// Mini frase ao vivo (ver prioridades no topo do arquivo).
export function getLiveStatusPreview({
  reasoning = "",
  activities = [],
  hasContent = false,
}: {
  reasoning?: string | null;
  activities?: ChatActivityItem[];
  // Texto da resposta já chegou (streamingContent não vazio): sem nada novo
  // para dizer, a linha some em vez de "Pensando" por cima da resposta.
  hasContent?: boolean;
}): string {
  // 1. atividade em andamento manda (a mais recente — itens em ordem
  // cronológica, novas no fim).
  for (let i = activities.length - 1; i >= 0; i -= 1) {
    const activity = activities[i];
    if (activity?.status === "running") return truncatePreview(describeActivity(activity));
  }
  // 2. última frase/linha útil do reasoning.
  const fragment = lastUsefulFragment(reasoning ?? "");
  if (fragment) return truncatePreview(fragment);
  // 4. fallback: ainda nada de reasoning/atividade → "Pensando"; com a
  // resposta fluindo, "" esconde a linha.
  return hasContent ? "" : "Pensando";
}
