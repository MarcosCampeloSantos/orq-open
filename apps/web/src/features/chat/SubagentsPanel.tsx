import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { SubagentInfo } from "@orq-open/shared";

// Card compacto de subagentes do turno (acima do input do chat): contagem de
// execução + lista recolhível (título, estado, modelo). A lista vem de
// GET /api/agents/:id/chat (o servidor rastreia sessões filhas por parentID) e
// é recarregada quando o evento agent.state indica mudança na espera
// 'subagent' — mesma fonte do banner, sem polling próprio.

const STATUS_META: Record<SubagentInfo["status"], { label: string; className: string }> = {
  running: { label: "executando", className: "bg-cyan-400/10 text-cyan-300/90" },
  idle: { label: "ocioso", className: "bg-slate-400/10 text-slate-400" },
  done: { label: "concluído", className: "bg-emerald-400/10 text-emerald-300/90" },
  error: { label: "erro", className: "bg-rose-400/10 text-rose-300/90" },
};

export function SubagentsPanel({ subagents }: { subagents: SubagentInfo[] }) {
  const [open, setOpen] = useState(false);
  if (subagents.length === 0) return null;
  const running = subagents.filter((sub) => sub.status === "running").length;
  const title =
    running > 0
      ? `Aguardando ${running} subagente(s)`
      : `${subagents.length} subagente(s) neste turno`;
  return (
    <div className="mb-2 rounded-lg border border-slate-800 bg-slate-950/60">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-300 hover:text-slate-100"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden />
        )}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {running > 0 && (
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-cyan-400"
          />
        )}
      </button>
      {open && (
        <ul className="space-y-1 border-t border-slate-800 px-3 py-2">
          {subagents.map((sub) => {
            const meta = STATUS_META[sub.status];
            return (
              <li key={sub.id} className="flex items-center gap-2 text-[11px]">
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${meta.className}`}
                >
                  {meta.label}
                </span>
                <span className="min-w-0 flex-1 truncate text-slate-300">
                  {sub.title || "subagente"}
                </span>
                {sub.modelId && (
                  <span className="shrink-0 text-[10px] text-slate-500">{sub.modelId}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}