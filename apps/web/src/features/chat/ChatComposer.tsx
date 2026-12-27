import { useLayoutEffect, useRef } from "react";
import { LoaderCircle, Send, Square } from "lucide-react";

// Composer integrado (Fase 5): UMA caixa (rounded-2xl, borda discreta que
// destaca em focus-within) com o textarea à esquerda — auto-resize suave de
// 1 linha até max-h-36 (~6 linhas), encolhendo de volta ao enviar — e o
// botão circular de Enviar (ou Parar, quando o turno roda/está na fila)
// DENTRO da caixa, no canto inferior direito, proporcional ao texto (h-8
// w-8, items-end do flex: com 1 linha o botão ALINHA com o texto; com
// várias, fica junto à última linha). Enter envia; Shift+Enter quebra linha.
// O fix 30e6e69 continua valendo: o composer é irmão da lista min-h-0 — a
// caixa nunca sai da viewport (o textarea cresce DENTRO do próprio limite).

// teto do auto-resize = max-h-36 (9rem); acima disso o textarea rola interno.
const MAX_HEIGHT_PX = 144;

export function ChatComposer({
  value,
  onChange,
  onSend,
  onAbort,
  running,
  sending,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onAbort: () => void;
  running: boolean;
  sending: boolean;
  disabled: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Auto-resize: mede o scrollHeight e limita ao teto; limpar o texto (envio)
  // encolhe de volta. useLayoutEffect: altura ajustada antes do paint — sem
  // "pulo" do composer no meio da digitação.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [value]);

  const canSend = !running && !sending && !disabled && value.trim() !== "";

  return (
    <div className="flex items-end gap-2 rounded-2xl border border-slate-700 bg-slate-950 px-3 py-2 transition-colors focus-within:border-indigo-400/60">
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSend();
          }
        }}
        rows={1}
        disabled={disabled}
        placeholder={
          disabled ? "agente indisponível" : "mensagem (Enter envia, Shift+Enter quebra linha)"
        }
        aria-label="mensagem"
        className="max-h-36 min-w-0 flex-1 resize-none bg-transparent py-1 text-sm leading-relaxed text-slate-100 placeholder:text-slate-600 focus:outline-none disabled:opacity-50"
      />
      {running ? (
        <button
          type="button"
          onClick={onAbort}
          title="parar o turno em andamento"
          aria-label="Parar"
          className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-rose-400/30 bg-rose-400/10 text-rose-300 transition-colors hover:bg-rose-400/20"
        >
          <Square className="h-3 w-3 fill-current" aria-hidden />
        </button>
      ) : (
        <button
          type="button"
          onClick={onSend}
          disabled={!canSend}
          title="enviar mensagem"
          aria-label="Enviar"
          className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-indigo-500 text-white transition-colors hover:bg-indigo-400 disabled:opacity-40"
        >
          {sending ? (
            <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : (
            <Send className="h-3.5 w-3.5" aria-hidden />
          )}
        </button>
      )}
    </div>
  );
}
