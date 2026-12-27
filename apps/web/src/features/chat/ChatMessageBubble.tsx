import { useState } from "react";
import type { ChatActivityItem, ChatMessage } from "@orq-open/shared";
import { RotateCcw, X } from "lucide-react";
import { ChatActivityPanel } from "./ChatActivityPanel";
import { MarkdownContent } from "./MarkdownContent";
import { MessageActionsMenu } from "./MessageActionsMenu";
import { getLiveStatusPreview } from "./reasoningPreview";

// Bolhas do chat direto (Fase 4 — UX arejado):
// - ChatMessageBubble: mensagem persistida (histórico) — bolha com respiro
//   (px-4 py-3, text-sm), resposta assistant em Markdown seguro
//   (MarkdownContent) e rodapé de metadados discreto (horário, duração/fila,
//   tokens e badge de origem em linha com gap-x-3/gap-y-1). Pensamento e
//   atividades NÃO renderizam mais sozinhos: o menu ⋯ no canto superior
//   direito (MessageActionsMenu) oferece "Ver raciocínio", "Ver ações (N)"
//   (peek inline controlado por useState — nunca fecha sozinho em re-render)
//   e "Copiar resposta". "Tentar novamente" só em mensagem do usuário
//   falhou/interrompida;
// - ChatStreamingBubble: resposta em andamento — SEM bloco de "Pensamento"
//   aberto e SEM painel de atividades por padrão. Uma única linha discreta
//   (reticências animadas + mini frase de getLiveStatusPreview) mostra o que
//   o agente está fazendo; clicável (quando há o que espiar) para revelar
//   raciocínio/atividades ao vivo inline. O texto (chat.delta) entra como
//   texto leve; Markdown completo só na mensagem persistida do chat.done.
// Tokens/tempos: só o que o motor reportou — sem dado, o item é omitido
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

// Badge de origem (Fase 2): mensagens nascidas no contexto de uma tarefa/
// demanda trazem taskId/demandId/stepKey no contrato (opcionais — chat direto
// não traz e fica limpo). Ex.: "etapa: back-end" ou "tarefa". Vive no rodapé
// de metadados (Fase 4), como mais um item discreto da linha.
function originLabel(message: ChatMessage): string | null {
  if (message.stepKey) return `etapa: ${message.stepKey}`;
  if (message.taskId || message.demandId) return "tarefa";
  return null;
}

// Reticências vivas (fade em cascata, sutil): a animação respeita
// motion-reduce (animate-none) e o conjunto é aria-hidden — a mini frase ao
// lado é o conteúdo de fato.
function LiveDots() {
  return (
    <span className="flex shrink-0 items-center gap-0.5" aria-hidden>
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className="h-1 w-1 animate-pulse rounded-full bg-current motion-reduce:animate-none"
          style={{ animationDelay: `${index * 220}ms` }}
        />
      ))}
    </span>
  );
}

// Bloco inline de raciocínio (peek do menu ⋯ / da linha ao vivo): div comum
// com estado controlado pelo pai (NUNCA <details> solto — não pode fechar
// sozinho em re-render) + botão discreto de fechar.
function ReasoningPeek({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <div className="mt-3 rounded-md border border-slate-700/60 bg-slate-900/60 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
          Raciocínio
        </span>
        <button
          type="button"
          onClick={onClose}
          title="Ocultar raciocínio"
          aria-label="Ocultar raciocínio"
          className="rounded p-0.5 text-slate-500 hover:bg-slate-700/50 hover:text-slate-300"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap break-words text-[11px] italic leading-relaxed text-slate-400">
        {text}
      </p>
    </div>
  );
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
  // Peeks inline (menu ⋯): estado controlado por useState — o re-render da
  // lista nunca os fecha sozinho.
  const reasoningText = message.reasoning?.trim() ?? "";
  const activities = message.activities ?? [];
  const [showReasoning, setShowReasoning] = useState(false);
  const [showActivities, setShowActivities] = useState(false);

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`relative max-w-[85%] rounded-xl px-4 py-3 text-sm ${
          isUser ? "bg-indigo-500/20 text-indigo-100" : "bg-slate-800 text-slate-200"
        }`}
      >
        {!isUser && (
          <MessageActionsMenu
            message={message}
            showReasoning={showReasoning}
            onToggleReasoning={() => setShowReasoning((value) => !value)}
            showActivities={showActivities}
            onToggleActivities={() => setShowActivities((value) => !value)}
          />
        )}
        {isUser ? (
          // Usuário: texto cru (preserva exatamente o que foi digitado).
          <p className="whitespace-pre-wrap break-words leading-relaxed">{message.content}</p>
        ) : (
          <MarkdownContent text={message.content} />
        )}
        {!isUser && showReasoning && reasoningText.length > 0 && (
          <ReasoningPeek text={message.reasoning ?? ""} onClose={() => setShowReasoning(false)} />
        )}
        {!isUser && showActivities && activities.length > 0 && (
          <ChatActivityPanel
            activities={activities}
            defaultOpen
            onClose={() => setShowActivities(false)}
          />
        )}
        {/* Rodapé de metadados: itens discretos e arejados (gap-x-3/gap-y-1) —
            horário, duração/fila do turno, tokens e origem; nada colado. */}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-500">
          <span>
            {MESSAGE_STATUS_LABELS[message.status] ?? message.status} ·{" "}
            {new Date(message.createdAt).toLocaleTimeString()}
          </span>
          {message.durationMs != null && <span>{formatDuration(message.durationMs)}</span>}
          {message.queueWaitMs != null && message.queueWaitMs > 0 && (
            <span>fila {formatDuration(message.queueWaitMs)}</span>
          )}
          {footer && <span>{footer}</span>}
          {origin && (
            <span className="rounded bg-sky-400/10 px-1.5 py-0.5 font-medium text-sky-300/80">
              {origin}
            </span>
          )}
        </div>
        {canRetry && onRetry && (
          <button
            type="button"
            onClick={() => onRetry(message)}
            disabled={retryBusy}
            title="Tentar novamente"
            aria-label="Tentar novamente"
            className="mt-2 rounded-md border border-amber-400/25 bg-amber-400/10 p-1.5 text-amber-300/90 hover:bg-amber-400/15 disabled:opacity-50"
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
  // Peek inline da linha ao vivo (opcional do contrato): espiar raciocínio/
  // ações em andamento sem bloco dedicado ocupando espaço por padrão.
  const [peekOpen, setPeekOpen] = useState(false);
  const reasoningText = reasoning?.trim() ?? "";
  const peekable = reasoningText.length > 0 || activities.length > 0;
  const preview = getLiveStatusPreview({
    reasoning,
    activities,
    hasContent: text.length > 0,
  });

  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-xl bg-slate-800 px-4 py-3 text-sm text-slate-200">
        {/* Linha única e arejada do estado ao vivo: reticências sutis + mini
            frase (truncate de 1 linha — não empurra o layout). Clicável para
            espiar o reasoning/atividades quando há o que ver. */}
        {preview &&
          (peekable ? (
            <button
              type="button"
              onClick={() => setPeekOpen((value) => !value)}
              aria-expanded={peekOpen}
              title={peekOpen ? "Ocultar detalhes ao vivo" : "Espiar raciocínio/ações ao vivo"}
              className="flex w-full items-center gap-2 text-left text-[11px] text-slate-500 hover:text-slate-400"
            >
              <LiveDots />
              <span className="min-w-0 flex-1 truncate">{preview}</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <LiveDots />
              <span className="min-w-0 flex-1 truncate">{preview}</span>
            </div>
          ))}
        {text.length > 0 && (
          <div className={preview ? "mt-2" : undefined}>
            {/* Streaming: texto leve (sem parse); Markdown completo na mensagem
                persistida quando o chat.done chega. */}
            <MarkdownContent text={text} streaming />
          </div>
        )}
        {peekOpen && peekable && (
          <div className="mt-2 space-y-1 border-t border-slate-700/60 pt-2">
            {reasoningText.length > 0 && (
              <p className="whitespace-pre-wrap break-words text-[11px] italic leading-relaxed text-slate-400">
                {reasoning}
              </p>
            )}
            <ChatActivityPanel activities={activities} live defaultOpen />
          </div>
        )}
      </div>
    </div>
  );
}
