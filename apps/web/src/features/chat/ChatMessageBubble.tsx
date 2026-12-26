import type { ChatMessage } from "@orq-open/shared";
import type { ChatToolCall } from "../../store/useOrqStore";
import { Badge } from "../../components/ui";

// Bolhas do chat direto:
// - ChatMessageBubble: mensagem persistida (histórico) — "Pensamento" em
//   <details> fechado por padrão + rodapé de tokens reais;
// - ChatStreamingBubble: resposta em andamento — "Pensamento" abre quando o
//   reasoning chega (chat.reasoning), texto (chat.delta) e resumo de tools.
// Tokens: só o que o motor reportou — sem dado, o rodapé é omitido (nunca
// estimativa). Textos de UI não citam o motor de execução.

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
      className="mb-2 rounded-md border border-slate-700/60 bg-slate-900/50 px-2 py-1.5"
    >
      <summary className="cursor-pointer select-none text-[10px] font-semibold uppercase tracking-wide text-slate-500 hover:text-slate-400">
        Pensamento
      </summary>
      <p className="mt-1 whitespace-pre-wrap break-words text-[11px] italic text-slate-400">
        {text}
      </p>
    </details>
  );
}

export function ChatMessageBubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  const footer = isUser
    ? null
    : tokenFooter({
        input: message.tokensInput,
        output: message.tokensOutput,
        reasoning: message.tokensReasoning,
        cacheRead: message.tokensCacheRead,
      });
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] rounded-xl px-3 py-2 text-xs ${
          isUser ? "bg-indigo-500/20 text-indigo-100" : "bg-slate-800 text-slate-200"
        }`}
      >
        {!isUser && <ReasoningBlock text={message.reasoning ?? ""} />}
        <p className="whitespace-pre-wrap break-words">{message.content}</p>
        {footer && <p className="mt-1 text-[10px] text-slate-500">{footer}</p>}
        <p className="mt-1 text-[10px] text-slate-500">
          {MESSAGE_STATUS_LABELS[message.status] ?? message.status} ·{" "}
          {new Date(message.createdAt).toLocaleTimeString()}
        </p>
      </div>
    </div>
  );
}

export function ChatStreamingBubble({
  text,
  reasoning,
  tools,
}: {
  text: string;
  reasoning: string;
  tools: ChatToolCall[];
}) {
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-xl bg-slate-800 px-3 py-2 text-xs text-slate-200">
        <ReasoningBlock text={reasoning} open />
        {text ? (
          <p className="whitespace-pre-wrap break-words">{text}</p>
        ) : (
          !reasoning && <p className="animate-pulse text-slate-500">pensando…</p>
        )}
        {tools.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1 border-t border-slate-700 pt-2">
            {tools.map((call, index) => (
              <Badge
                key={`${call.tool}-${index}`}
                tone={
                  call.phase === "failed" ? "danger" : call.phase === "success" ? "success" : "neutral"
                }
                className="px-1.5"
              >
                {call.tool} · {call.phase}
              </Badge>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
