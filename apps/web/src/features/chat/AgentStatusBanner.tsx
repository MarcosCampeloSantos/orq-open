import type { AgentConfig, WaitingReason } from "@orq-open/shared";

// Banner de espera ao vivo do agente (faixa destacada no header do chat):
// fila / dependência / aprovação / subagentes. Aparece quando o scheduler
// publica waitingReason (evento agent.state via SSE, ou snapshot inicial) e
// some quando o agente retoma — a mensagem-base volta ao subtítulo do header.
// Texto 100% humano: a mensagem já vem pronta do servidor (waitingMessages.ts);
// aqui só o tom/cor por motivo. Sem termos internos de infraestrutura.

const WAITING_META: Record<WaitingReason, { label: string; strip: string; dot: string }> = {
  queue: {
    label: "fila",
    strip: "border-sky-400/20 bg-sky-400/[0.06] text-sky-200/90",
    dot: "bg-sky-400",
  },
  dependency: {
    label: "dependência",
    strip: "border-violet-400/20 bg-violet-400/[0.06] text-violet-200/90",
    dot: "bg-violet-400",
  },
  approval: {
    label: "aprovação",
    strip: "border-amber-400/20 bg-amber-400/[0.06] text-amber-200/90",
    dot: "bg-amber-400",
  },
  subagent: {
    label: "subagentes",
    strip: "border-cyan-400/20 bg-cyan-400/[0.06] text-cyan-200/90",
    dot: "bg-cyan-400",
  },
};

export function AgentStatusBanner({ agent }: { agent: AgentConfig | null }) {
  const reason = agent?.waitingReason;
  if (!reason) return null;
  const meta = WAITING_META[reason];
  // Fallback: sem mensagem (não deve ocorrer — o servidor publica junto),
  // mostra apenas o rótulo do motivo.
  const message = agent?.stateMessage || meta.label;
  return (
    <div className={`flex items-center gap-2.5 border-b px-4 py-2 ${meta.strip}`} role="status">
      <span
        aria-hidden
        className={`h-1.5 w-1.5 shrink-0 animate-pulse rounded-full ${meta.dot}`}
      />
      <p className="min-w-0 flex-1 truncate text-xs">{message}</p>
      <span className="shrink-0 text-[10px] uppercase tracking-wider opacity-60">
        {meta.label}
      </span>
    </div>
  );
}