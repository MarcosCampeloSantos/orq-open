import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ChatActivityItem } from "@orq-open/shared";

// Painel de atividades detalhadas do turno (tool calls: ler/escrever arquivo,
// comando, busca, delegação...). Dois contextos:
// - bolha de streaming (ao vivo): itens chegam via chat.activity (upsert por
//   id no store) enquanto o turno roda;
// - histórico (persistido): itens vêm de chat_messages.activities_json.
// summary/output já nascem truncados (~1.5 KB) e com segredos redigidos no
// servidor — a UI só exibe. Textos não citam o motor de execução.
// Fase 2B (rastros visíveis): o painel nasce ABERTO (`defaultOpen`) nos dois
// contextos — o rastro fica visível sem clique. O próprio header do painel
// (contagem + chevron) É o controle discreto de recolher/expandir: recolher
// dobra a lista, o header nunca some (estado interno via useState — o
// re-render da lista não fecha sozinho). A margem externa é responsabilidade
// de quem renderiza (o painel não tem margem própria).

const STATUS_META: Record<ChatActivityItem["status"], { label: string; className: string }> = {
  running: { label: "executando", className: "bg-cyan-400/10 text-cyan-300/90" },
  completed: { label: "concluída", className: "bg-emerald-400/10 text-emerald-300/90" },
  error: { label: "erro", className: "bg-rose-400/10 text-rose-300/90" },
};

export function ChatActivityPanel({
  activities,
  live = false,
  defaultOpen = false,
}: {
  activities: ChatActivityItem[];
  live?: boolean; // turno em andamento: contagem de "executando" no título
  defaultOpen?: boolean; // rastro visível (Fase 2B): lista já nasce expandida
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (activities.length === 0) return null;
  const running = live ? activities.filter((item) => item.status === "running").length : 0;
  const title =
    running > 0
      ? `${activities.length} atividade(s) · ${running} em andamento`
      : `${activities.length} atividade(s) neste turno`;
  return (
    <div className="rounded-lg border border-slate-700/60 bg-slate-950/40">
      <div className="flex items-center">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-[11px] text-slate-300 hover:text-slate-100"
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
      </div>
      {open && (
        <ul className="space-y-1.5 border-t border-slate-700/60 px-3 py-2">
          {activities.map((activity) => (
            <ActivityRow key={activity.id} activity={activity} />
          ))}
        </ul>
      )}
    </div>
  );
}

// Uma atividade: badge de estado + resumo (truncate; o completo fica no
// title) + saída recolhível quando existe.
function ActivityRow({ activity }: { activity: ChatActivityItem }) {
  const meta = STATUS_META[activity.status];
  const label = activity.summary || activity.name;
  return (
    <li className="text-[11px]">
      <div className="flex items-center gap-2">
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${meta.className}`}
        >
          {meta.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-slate-300" title={label}>
          {label}
        </span>
        {activity.kind === "subagent" && (
          <span className="shrink-0 text-[10px] text-slate-500">subagente</span>
        )}
      </div>
      {activity.output && (
        <details className="mt-1">
          <summary className="cursor-pointer select-none text-[10px] text-slate-500 hover:text-slate-400">
            resultado
          </summary>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950/60 px-2 py-1 text-[10px] text-slate-400">
            {activity.output}
          </pre>
        </details>
      )}
    </li>
  );
}
