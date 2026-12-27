import { useEffect, useRef, useState, type ReactNode } from "react";
import { Brain, Copy, Ellipsis, ListTodo } from "lucide-react";
import type { ChatMessage } from "@orq-open/shared";
import { copyTextToClipboard } from "./MarkdownContent";

// Menu "⋯" da resposta do assistente (Fase 4 — UX arejado): após pronta, a
// bolha NÃO renderiza mais Pensamento/atividades automaticamente — o usuário
// espia o que quiser inline via menu (estado dos blocos vive em
// ChatMessageBubble; o menu só emite os toggles). Itens condicionais:
// - "Ver/Ocultar raciocínio" — só quando message.reasoning tem texto;
// - "Ver/Ocultar ações (N)" — só quando message.activities?.length > 0;
// - "Copiar resposta" — sempre (reusa copyTextToClipboard do MarkdownContent).
// Sem raciocínio nem ações, o menu mostra só "Copiar resposta".
// Fecha no clique fora ou no Esc; ancorado pela borda DIREITA do botão
// (abre para a esquerda) para nunca cortar fora do drawer.
// Fase 5: botão discreto (opacity-60 -> 100 em hover/focus/aberto), dropdown
// com fade+scale (chat-pop) e Esc em CAMADAS — o listener do menu roda em
// capture com stopImmediatePropagation: com o menu aberto o Esc fecha SÓ o
// menu (o drawer, em fase de bolha, nem vê o evento); com o menu fechado o
// Esc segue para o drawer (fecha o painel).

export function MessageActionsMenu({
  message,
  showReasoning,
  onToggleReasoning,
  showActivities,
  onToggleActivities,
}: {
  message: ChatMessage;
  showReasoning: boolean;
  onToggleReasoning: () => void;
  showActivities: boolean;
  onToggleActivities: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const reasoning = message.reasoning?.trim() ?? "";
  const activityCount = message.activities?.length ?? 0;

  // Clique fora + Esc fecham o menu (listeners só com o menu aberto).
  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // Esc em camadas: consome o evento AQUI (capture) — o drawer não fecha.
      event.stopImmediatePropagation();
      setOpen(false);
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  async function handleCopy() {
    await copyTextToClipboard(message.content);
    setOpen(false); // o menu fechar é o feedback (clipboard falho: segue quieto)
  }

  return (
    <div ref={rootRef} className="absolute -right-2 -top-2 z-10">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        title="opções da resposta"
        aria-label="Opções da resposta"
        aria-haspopup="menu"
        aria-expanded={open}
        className={`rounded-full border border-slate-700/60 bg-slate-800/80 p-1 text-slate-400 shadow-sm transition-opacity hover:bg-slate-700 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-slate-500 ${
          open ? "opacity-100" : "opacity-60 hover:opacity-100"
        }`}
      >
        <Ellipsis className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open && (
        <div
          role="menu"
          className="chat-pop absolute right-0 top-[calc(100%+6px)] z-20 w-44 rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl"
        >
          {reasoning.length > 0 && (
            <MenuItem
              icon={<Brain className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden />}
              label={showReasoning ? "Ocultar raciocínio" : "Ver raciocínio"}
              onClick={() => {
                onToggleReasoning();
                setOpen(false);
              }}
            />
          )}
          {activityCount > 0 && (
            <MenuItem
              icon={<ListTodo className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden />}
              label={`${showActivities ? "Ocultar" : "Ver"} ações (${activityCount})`}
              onClick={() => {
                onToggleActivities();
                setOpen(false);
              }}
            />
          )}
          <MenuItem
            icon={<Copy className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden />}
            label="Copiar resposta"
            onClick={() => void handleCopy()}
          />
        </div>
      )}
    </div>
  );
}

function MenuItem({
  icon,
  label,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-300 hover:bg-slate-700/60 hover:text-slate-100"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}
