import { useState, type ReactNode } from "react";
import type { ChatActivityItem, ChatMessage } from "@orq-open/shared";
import { ArrowRightLeft, RotateCcw, X } from "lucide-react";
import { useOrqStore } from "../../store/useOrqStore";
import { ChatActivityPanel } from "./ChatActivityPanel";
import { MarkdownContent } from "./MarkdownContent";
import { MessageActionsMenu } from "./MessageActionsMenu";
import { getLiveStatusPreview } from "./reasoningPreview";

// Bolhas do chat direto (Fase 5 — largura fixa + colapso suave):
// - ChatMessageBubble: mensagem persistida (histórico). Largura FIXA por
//   papel — assistente `w-full` dentro do container do drawer (o modo largo
//   acompanha naturalmente), usuário compacto à direita (indigo sutil);
//   expandir "Ver raciocínio"/"Ver ações" inline SÓ aumenta a altura (painel
//   `chat-collapse`: grid-template-rows 0fr->1fr + opacity, sem teto de
//   altura/scroll interno) — a largura do card nunca muda. Estado dos peeks
//   controlado por useState (nunca fecha sozinho em re-render). Resposta em
//   Markdown seguro (MarkdownContent) + rodapé de metadados arejado
//   (gap-x-3 gap-y-1). Entrada da mensagem: fade + leve translateY. Mensagem
//   delegada (originAgentId — escrita por outro agente em nome do usuário)
//   ganha badge discreto "Delegado por <nome>" (nome via snapshot; fallback id).
// - ChatStreamingBubble: mesma casca/largura da resposta persistida (a troca
//   no chat.done não salta). `text` já chega REVELADO suavemente (o hook
//   useSmoothStream roda no drawer). Sem bloco de "Pensamento" aberto: UMA
//   linha discreta (reticências animadas + mini frase de getLiveStatusPreview
//   com fade na troca) mostra o que o agente está fazendo; clicável (quando
//   há o que espiar) revela raciocínio/atividades ao vivo no mesmo colapso.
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

// Reticências vivas (pulso suave em cascata via .chat-dot; o delay por ponto
// é inline). aria-hidden — a mini frase ao lado é o conteúdo de fato; em
// prefers-reduced-motion a regra guarda-chuva do index.css congela os pontos.
function LiveDots() {
  return (
    <span className="flex shrink-0 items-center gap-0.5" aria-hidden>
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className="chat-dot h-1 w-1 rounded-full bg-current"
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

// Wrapper de expansão/colapso (grid 0fr->1fr + opacity via .chat-collapse):
// o conteúdo cresce em altura SEM teto (sem scroll interno) e a largura do
// card não muda. Fechado: inert tira o conteúdo do tab-order/árvore acessível.
function CollapsePanel({
  open,
  children,
}: {
  open: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`chat-collapse ${open ? "chat-collapse-open" : ""}`}>
      <div inert={!open}>{children}</div>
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
  // Mensagens escritas por OUTRO agente em nome do usuário (delegação):
  // badge discreto "Delegado por <nome>" — nome resolvido pelo snapshot de
  // agentes (fallback: o próprio id). null quando a mensagem é do usuário real.
  const delegatedBy = useOrqStore((s) => {
    if (!message.originAgentId) return null;
    const agent = s.snapshot?.agents.find((a) => a.id === message.originAgentId);
    return agent?.name ?? message.originAgentId;
  });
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
    <div className={`chat-msg-in flex ${isUser ? "justify-end" : "justify-start"}`}>
      {/* Largura FIXA: assistente w-full (container do drawer já tem respiro);
          usuário compacto à direita. O expandir inline só cresce em altura. */}
      <div
        className={
          isUser
            ? "relative max-w-[80%] rounded-2xl rounded-br-md border border-indigo-400/20 bg-indigo-500/10 px-4 py-3 text-sm leading-relaxed text-indigo-100"
            : "relative w-full rounded-2xl rounded-bl-md border border-slate-700/40 bg-slate-800/40 px-4 py-3 text-sm leading-relaxed text-slate-200"
        }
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
          <>
            {delegatedBy && (
              <div className="mb-1.5 flex justify-end">
                <span className="inline-flex items-center gap-1 rounded-full bg-indigo-400/10 px-2 py-0.5 text-[10px] font-medium text-indigo-300/90">
                  <ArrowRightLeft className="h-3 w-3" aria-hidden />
                  Delegado por {delegatedBy}
                </span>
              </div>
            )}
            {/* Usuário: texto cru (preserva exatamente o que foi digitado). */}
            <p className="whitespace-pre-wrap break-words leading-relaxed">{message.content}</p>
          </>
        ) : (
          <MarkdownContent text={message.content} />
        )}
        {/* Peeks só existem em mensagem do assistente (usuário nunca traz
            raciocínio/atividades — evita nó morto na árvore acessível). */}
        {!isUser && (
          <>
            <CollapsePanel open={showReasoning && reasoningText.length > 0}>
              <ReasoningPeek
                text={message.reasoning ?? ""}
                onClose={() => setShowReasoning(false)}
              />
            </CollapsePanel>
            <CollapsePanel open={showActivities && activities.length > 0}>
              <ChatActivityPanel
                activities={activities}
                defaultOpen
                onClose={() => setShowActivities(false)}
              />
            </CollapsePanel>
          </>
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
  // Texto JÁ revelado suavemente (useSmoothStream roda no drawer — o scroll
  // inteligente acompanha o reveal, não o backlog bruto).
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
  const peekShown = peekOpen && peekable;

  return (
    <div className="chat-msg-in flex justify-start">
      {/* Mesma casca/largura da resposta persistida (w-full): a troca no
          chat.done não muda o leiaute — só o conteúdo assume. */}
      <div className="w-full rounded-2xl rounded-bl-md border border-slate-700/40 bg-slate-800/40 px-4 py-3 text-sm leading-relaxed text-slate-200">
        {/* Linha única e arejada do estado ao vivo: reticências sutis + mini
            frase (truncate de 1 linha — não empurra o layout; fade curto a
            cada troca de frase via key). Clicável para espiar o
            reasoning/atividades quando há o que ver. */}
        {preview &&
          (peekable ? (
            <button
              type="button"
              onClick={() => setPeekOpen((value) => !value)}
              aria-expanded={peekShown}
              title={peekShown ? "Ocultar detalhes ao vivo" : "Espiar raciocínio/ações ao vivo"}
              className="flex w-full items-center gap-2 text-left text-[11px] text-slate-500 hover:text-slate-400"
            >
              <LiveDots />
              <span key={preview} className="chat-fade-in min-w-0 flex-1 truncate">
                {preview}
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-2 text-[11px] text-slate-500">
              <LiveDots />
              <span key={preview} className="chat-fade-in min-w-0 flex-1 truncate">
                {preview}
              </span>
            </div>
          ))}
        {text.length > 0 && (
          <div className={preview ? "mt-2" : undefined}>
            {/* Markdown com parse throttled (~100 ms) durante o reveal; o
                completo renderiza na mensagem persistida do chat.done. */}
            <MarkdownContent text={text} streaming />
          </div>
        )}
        <CollapsePanel open={peekShown}>
          <div className="mt-2 space-y-1 border-t border-slate-700/60 pt-2">
            {reasoningText.length > 0 && (
              <p className="whitespace-pre-wrap break-words text-[11px] italic leading-relaxed text-slate-400">
                {reasoning}
              </p>
            )}
            <ChatActivityPanel activities={activities} live defaultOpen />
          </div>
        </CollapsePanel>
      </div>
    </div>
  );
}
