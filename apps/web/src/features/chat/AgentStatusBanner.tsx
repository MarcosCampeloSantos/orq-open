import { useState } from "react";
import { Check, X } from "lucide-react";
import type { AgentConfig, WaitingReason } from "@orq-open/shared";
import { postJson } from "../../api";

// Banner de espera ao vivo do agente (faixa destacada no header do chat):
// fila / dependência / aprovação / delegação / subagentes / permissão /
// pergunta. Aparece quando o scheduler publica waitingReason (evento
// agent.state via SSE, ou snapshot inicial) e some quando o agente retoma —
// a mensagem-base volta ao subtítulo do header.
// Texto 100% humano: a mensagem já vem pronta do servidor (waitingMessages.ts);
// aqui só o tom/cor por motivo. Sem termos internos de infraestrutura.
// Fase 3: quando o motivo é 'approval' e há waitingTaskId, oferece Aprovar/
// Rejeitar direto no chat (POST /api/tasks/:id/approve e /reject — o gate
// pertence à task; motivo de rejeição é opcional e curto).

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
  // Delegação pendente: a origem encerrou o turno esperando outro agente
  // responder (tool `delegar`). Verde = colaboração em andamento.
  delegation: {
    label: "delegação",
    strip: "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-200/90",
    dot: "bg-emerald-400",
  },
  subagent: {
    label: "subagentes",
    strip: "border-cyan-400/20 bg-cyan-400/[0.06] text-cyan-200/90",
    dot: "bg-cyan-400",
  },
  // Interações ao vivo do motor (cards de resposta em InteractionCards.tsx;
  // aqui é só o tom do banner). Âmbar = permissão (mesma família do badge do
  // Escritório e do card); índigo = pergunta (input, mesma família do
  // formulário).
  permission: {
    label: "permissão",
    strip: "border-amber-400/20 bg-amber-400/[0.06] text-amber-200/90",
    dot: "bg-amber-400",
  },
  question: {
    label: "pergunta",
    strip: "border-indigo-400/20 bg-indigo-400/[0.06] text-indigo-200/90",
    dot: "bg-indigo-400",
  },
};

export function AgentStatusBanner({ agent }: { agent: AgentConfig | null }) {
  const reason = agent?.waitingReason;
  const taskId = agent?.waitingTaskId ?? null;
  const [gateBusy, setGateBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectFeedback, setRejectFeedback] = useState("");
  const [gateError, setGateError] = useState<string | null>(null);

  if (!reason) return null;
  const meta = WAITING_META[reason];
  // Fallback: sem mensagem (não deve ocorrer — o servidor publica junto),
  // mostra apenas o rótulo do motivo.
  const message = agent?.stateMessage || meta.label;

  // Gate direto no chat (Fase 3): só quando approval + task identificada.
  // Após sucesso o servidor publica agent.state (fila/retomada) e o banner
  // some/reaparece sozinho — sem refetch manual aqui.
  const canGate = reason === "approval" && taskId !== null;

  async function gate(action: "approve" | "reject") {
    if (!taskId || gateBusy) return;
    setGateBusy(true);
    setGateError(null);
    try {
      if (action === "approve") {
        await postJson(`/api/tasks/${taskId}/approve`);
      } else {
        await postJson(`/api/tasks/${taskId}/reject`, { feedback: rejectFeedback.trim() });
      }
      setRejecting(false);
      setRejectFeedback("");
    } catch (err) {
      setGateError(err instanceof Error ? err.message : String(err));
    } finally {
      setGateBusy(false);
    }
  }

  return (
    <div className={`border-b px-4 py-2 ${meta.strip}`} role="status">
      <div className="flex items-center gap-2.5">
        <span
          aria-hidden
          className={`h-1.5 w-1.5 shrink-0 animate-pulse rounded-full ${meta.dot}`}
        />
        <p className="min-w-0 flex-1 truncate text-xs">{message}</p>
        {canGate && !rejecting && (
          <>
            <button
              type="button"
              onClick={() => void gate("approve")}
              disabled={gateBusy}
              title="aprovar"
              aria-label="Aprovar"
              className="shrink-0 rounded-md border border-emerald-400/30 bg-emerald-400/10 p-1.5 text-emerald-200 hover:bg-emerald-400/20 disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => {
                setRejecting(true);
                setGateError(null);
              }}
              disabled={gateBusy}
              title="rejeitar"
              aria-label="Rejeitar"
              className="shrink-0 rounded-md border border-rose-400/30 bg-rose-400/10 p-1.5 text-rose-200 hover:bg-rose-400/20 disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </>
        )}
        <span className="shrink-0 text-[10px] uppercase tracking-wider opacity-60">
          {meta.label}
        </span>
      </div>
      {rejecting && canGate && (
        <div className="mt-2 flex items-center gap-2">
          <input
            value={rejectFeedback}
            onChange={(event) => setRejectFeedback(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void gate("reject");
              }
              if (event.key === "Escape") setRejecting(false);
            }}
            placeholder="motivo (opcional) — Enter confirma"
            maxLength={280}
            className="min-w-0 flex-1 rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-[11px] text-slate-100 placeholder:text-slate-500"
          />
          <button
            type="button"
            onClick={() => void gate("reject")}
            disabled={gateBusy}
            title="confirmar a rejeição"
            aria-label="Confirmar"
            className="shrink-0 rounded-md border border-rose-400/30 bg-rose-400/10 p-1.5 text-rose-200 hover:bg-rose-400/20 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => {
              setRejecting(false);
              setRejectFeedback("");
              setGateError(null);
            }}
            disabled={gateBusy}
            title="cancelar"
            aria-label="Cancelar"
            className="shrink-0 rounded-md border border-slate-600 p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      )}
      {gateError && (
        <p className="mt-1.5 truncate text-[11px] text-rose-300" role="alert">
          {gateError}
        </p>
      )}
    </div>
  );
}