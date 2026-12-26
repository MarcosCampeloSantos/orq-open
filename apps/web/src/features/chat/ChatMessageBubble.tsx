import type { ChatActivityItem, ChatMessage } from "@orq-open/shared";
import { ChevronRight, RotateCcw } from "lucide-react";
import { ChatActivityPanel } from "./ChatActivityPanel";
import { CopyTextButton, MarkdownContent } from "./MarkdownContent";

// Bolhas do chat direto:
// - ChatMessageBubble: mensagem persistida (histórico) — "Pensamento" em
//   <details> fechado por padrão + atividades detalhadas do turno
//   (activities_json) + rodapé de tokens reais e tempos (duração/fila);
//   Fase 2: resposta assistant em Markdown seguro (MarkdownContent), botão
//   discreto de copiar a resposta inteira no rodapé, badge de origem quando a
//   mensagem nasceu em tarefa/demanda (taskId/demandId/stepKey opcionais) e
//   "Tentar novamente" só em mensagem do usuário falhou/interrompida;
// - ChatStreamingBubble: resposta em andamento — "Pensamento" abre quando o
//   reasoning chega (chat.reasoning), texto (chat.delta, texto leve — Markdown
//   completo só na mensagem persistida do chat.done) e atividades ao vivo
//   (chat.activity, ChatActivityPanel).
// Tokens/tempos: só o que o motor reportou — sem dado, o rodapé é omitido
// (nunca estimativa). Textos de UI não citam o motor de execução.

const MESSAGE_STATUS_LABELS: Record<string, string> = {
  pending: "enviada",
  answered: "respondida",
  failed: "falhou",
  interrupted: "interrompida",
  done: "ok",
};

export type TokenInfo = {
  input?: number | null;
  output?: number | null;
  reasoning?: number | null;
  cacheRead?: number | null;
};

// 1234 -> "1.2k"; below 1000 -> raw value.
export function formatTokenCount(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

// Duração de turno: 850 -> "850 ms"; 12.340 -> "12.3 s"; >= 60 s -> "1m 5s".
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

// Rodapé do bolha: "128 in · 340 out · 210 raciocínio · 4.2k cache".
// Componentes ausentes/zero são omitidos; sem nenhum dado -> null.
export function tokenFooter(tokens: TokenInfo): string | null {
  const parts: string[] = [];
  if (tokens.input != null && tokens.output != null) {
    parts.push(`${formatTokenCount(tokens.input)} in · ${formatTokenCount(tokens.output)} out`);
  }
  if ((tokens.reasoning ?? 0) > 0) {
    parts.push(`${formatTokenCount(tokens.reasoning ?? 0)} raciocínio`);
  }
  if ((tokens.cacheRead ?? 0) > 0) {
    parts.push(`${formatTokenCount(tokens.cacheRead ?? 0)} cache`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

// Bloco "Pensamento" colapsável. Sem texto, nada é renderizado (nunca bloco
// vazio). `open` só na bolha de streaming (reasoning ao vivo); no histórico
// fica fechado por padrão e o usuário expande à vontade.
function ReasoningBlock({ text, open }: { text: string; open?: boolean }) {
  if (!text) return null;
  return (
    <details
      open={open}
      className="group mb-2 rounded-md border border-slate-700/60 bg-slate-900/50 px-2 py-1.5"
    >
      {/* Marcador nativo do <details> trocado pelo chevron lucide (girado via
          group-open quando o bloco está aberto; list-none + marker hidden
          removem o triângulo padrão do browser). */}
      <summary className="flex cursor-pointer select-none items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500 list-none hover:text-slate-400 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="h-3 w-3 shrink-0 text-slate-500 transition-transform group-open:rotate-90"
          aria-hidden
        />
        Pensamento
      </summary>
      <p className="mt-1 whitespace-pre-wrap break-words text-[11px] italic text-slate-400">
        {text}
      </p>
    </details>
  );
}

// Badge de origem (Fase 2): mensagens nascidas no contexto de uma tarefa/
// demanda trazem taskId/demandId/stepKey no contrato (opcionais — chat direto
// não traz e fica limpo). Ex.: "etapa: back-end" ou "tarefa".
function originLabel(message: ChatMessage): string | null {
  if (message.stepKey) return `etapa: ${message.stepKey}`;
  if (message.taskId || message.demandId) return "tarefa";
  return null;
}

export function ChatMessageBubble({
  message,
  onRetry,
  retryBusy = false,
}: {
  message: ChatMessage;
  onRetry?: (message: ChatMessage) => void;
  retryBusy?: boolean;
}) {
  const isUser = message.role === "user";
  const origin = isUser ? null : originLabel(message);
  // "Tentar novamente" só em mensagem do usuário com desfecho ruim (falhou/
  // interrompida) — nunca em handoff/etapa de tarefa. Reenvia o conteúdo
  // original; a mensagem antiga permanece no histórico marcada como falhou.
  const canRetry =
    isUser && (message.status === "failed" || message.status === "interrupted");
  const footer = isUser
    ? null
    : tokenFooter({
        input: message.tokensInput,
        output: message.tokensOutput,
        reasoning: message.tokensReasoning,
        cacheRead: message.tokensCacheRead,
      });
  // Tempos do turno (v7): duração e espera pela fila — ausentes em mensagens
  // antigas, o rodapé omite (nunca inventar).
  const timings: string[] = [];
  if (message.durationMs != null) timings.push(formatDuration(message.durationMs));
  if (message.queueWaitMs != null && message.queueWaitMs > 0) {
    timings.push(`fila ${formatDuration(message.queueWaitMs)}`);
  }
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] rounded-xl px-3 py-2 text-xs ${
          isUser ? "bg-indigo-500/20 text-indigo-100" : "bg-slate-800 text-slate-200"
        }`}
      >
        {origin && (
          <span className="mb-1.5 inline-block rounded bg-sky-400/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-300/90">
            {origin}
          </span>
        )}
        {!isUser && <ReasoningBlock text={message.reasoning ?? ""} />}
        {isUser ? (
          // Usuário: texto cru (preserva exatamente o que foi digitado).
          <p className="whitespace-pre-wrap break-words">{message.content}</p>
        ) : (
          <MarkdownContent text={message.content} />
        )}
        {!isUser && <ChatActivityPanel activities={message.activities ?? []} />}
        {footer && <p className="mt-1 text-[10px] text-slate-500">{footer}</p>}
        <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-slate-500">
          <span>
            {MESSAGE_STATUS_LABELS[message.status] ?? message.status} ·{" "}
            {new Date(message.createdAt).toLocaleTimeString()}
            {timings.length > 0 ? ` · ${timings.join(" · ")}` : ""}
          </span>
          {!isUser && (
            <CopyTextButton
              getText={() => message.content}
              className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-700/50 hover:text-slate-300"
            />
          )}
        </div>
        {canRetry && onRetry && (
          <button
            type="button"
            onClick={() => onRetry(message)}
            disabled={retryBusy}
            title="Tentar novamente"
            aria-label="Tentar novamente"
            className="mt-1.5 rounded-md border border-amber-400/25 bg-amber-400/10 p-1.5 text-amber-300/90 hover:bg-amber-400/15 disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

export function ChatStreamingBubble({
  text,
  reasoning,
  activities,
}: {
  text: string;
  reasoning: string;
  activities: ChatActivityItem[];
}) {
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-xl bg-slate-800 px-3 py-2 text-xs text-slate-200">
        <ReasoningBlock text={reasoning} open />
        {text ? (
          // Streaming: texto leve (sem parse); Markdown completo na mensagem
          // persistida quando o chat.done chega.
          <MarkdownContent text={text} streaming />
        ) : (
          !reasoning &&
          activities.length === 0 && <p className="animate-pulse text-slate-500">pensando…</p>
        )}
        <ChatActivityPanel activities={activities} live />
      </div>
    </div>
  );
}
