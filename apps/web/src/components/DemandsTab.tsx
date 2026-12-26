import { useState } from "react";
import type { Task } from "@orq-open/shared";
import { postJson } from "../api";
import { useOrqStore } from "../store/useOrqStore";
import { ErrorPanel, Placeholder } from "./OfficeTab";

const STATUS_STYLES: Record<string, string> = {
  queued: "border-slate-500/40 bg-slate-500/10 text-slate-300",
  running: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300",
  waiting_approval: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  done: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  blocked: "border-orange-500/40 bg-orange-500/10 text-orange-300",
  error: "border-red-500/40 bg-red-500/10 text-red-300",
};

const STATUS_LABELS: Record<string, string> = {
  queued: "na fila",
  running: "rodando",
  waiting_approval: "aguardando aprovação",
  done: "concluída",
  blocked: "bloqueada",
  error: "erro",
};

// Demandas: formulário de criação + pipeline por demanda com ações
// (Aprovar / Rejeitar com feedback / Reexecutar / Abortar).
export function DemandsTab() {
  const snapshot = useOrqStore((s) => s.snapshot);
  const hydrating = useOrqStore((s) => s.hydrating);
  const hydrateError = useOrqStore((s) => s.hydrateError);
  const hydrate = useOrqStore((s) => s.hydrate);
  const lastHandoffs = useOrqStore((s) => s.lastHandoffs);

  const [showForm, setShowForm] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);

  if (!snapshot) {
    if (hydrateError) return <ErrorPanel message={hydrateError} onRetry={hydrate} />;
    if (hydrating) return <Placeholder text="carregando demandas…" />;
    return <ErrorPanel message="estado indisponível" onRetry={hydrate} />;
  }

  const agentName = (agentId: string | null) =>
    snapshot.agents.find((agent) => agent.id === agentId)?.name ?? agentId ?? "—";

  async function runTaskAction(taskId: string, action: string, body?: unknown) {
    setBusyTaskId(taskId);
    setActionError(null);
    try {
      await postJson(`/api/tasks/${taskId}/${action}`, body);
      await hydrate();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyTaskId(null);
    }
  }

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Demandas</h2>
          <p className="text-sm text-slate-400">
            {snapshot.demands.length} demanda(s) · {snapshot.tasks.length} task(s)
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowForm((current) => !current)}
            className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
          >
            {showForm ? "fechar formulário" : "Nova demanda"}
          </button>
          <button
            type="button"
            onClick={hydrate}
            className="rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
          >
            Atualizar
          </button>
        </div>
      </header>

      {showForm && (
        <NewDemandForm
          onCreated={() => {
            setShowForm(false);
            void hydrate();
          }}
        />
      )}

      {actionError && (
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {actionError}
        </p>
      )}

      {lastHandoffs.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-3">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Handoffs recentes
          </p>
          <ul className="mt-2 space-y-1">
            {lastHandoffs.slice(0, 5).map((handoff, index) => (
              <li key={`${handoff.taskId}-${handoff.at}-${index}`} className="text-[11px] text-slate-400">
                <span className="text-indigo-300">{agentName(handoff.fromAgentId)}</span> →{" "}
                <span className="text-indigo-300">{agentName(handoff.toAgentId)}</span>
                {handoff.summary ? `: ${handoff.summary.slice(0, 120)}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      {snapshot.demands.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-700 p-8 text-center text-sm text-slate-500">
          Nenhuma demanda ainda. Crie a primeira com “Nova demanda” — o pipeline
          produto → tech-lead → [back-end, front-end] → qa → devops roda sozinho,
          parando nos gates de aprovação.
        </div>
      ) : (
        <ul className="space-y-3">
          {snapshot.demands.map((demand) => {
            const tasks = snapshot.tasks
              .filter((task) => task.demandId === demand.id)
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
            return (
              <li key={demand.id} className="rounded-xl border border-slate-800 bg-slate-900 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">{demand.title}</p>
                    {demand.description && (
                      <p className="mt-0.5 text-xs text-slate-400">{demand.description}</p>
                    )}
                    {demand.repoPath && (
                      <p className="mt-0.5 text-[11px] text-slate-500">repo: {demand.repoPath}</p>
                    )}
                  </div>
                  <span
                    className={`shrink-0 rounded-full border px-3 py-1 text-xs ${
                      STATUS_STYLES[demand.status] ?? STATUS_STYLES.queued
                    }`}
                  >
                    {STATUS_LABELS[demand.status] ?? demand.status}
                  </span>
                </div>

                <ol className="mt-3 space-y-2">
                  {tasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      agentName={agentName(task.agentId)}
                      busy={busyTaskId === task.id}
                      onAction={runTaskAction}
                    />
                  ))}
                </ol>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function TaskRow({
  task,
  agentName,
  busy,
  onAction,
}: {
  task: Task;
  agentName: string;
  busy: boolean;
  onAction: (taskId: string, action: string, body?: unknown) => Promise<void>;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState("");

  return (
    <li className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs font-semibold text-slate-200">{task.stepKey}</span>
          <span className="truncate text-[11px] text-slate-500">{agentName}</span>
        </div>
        <span
          className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] ${
            STATUS_STYLES[task.status] ?? STATUS_STYLES.queued
          }`}
        >
          {STATUS_LABELS[task.status] ?? task.status}
        </span>
      </div>

      {task.errorMessage && (
        <p className="mt-1.5 text-[11px] text-red-300">{task.errorMessage}</p>
      )}
      {task.feedback && !rejecting && (
        <p className="mt-1.5 text-[11px] text-amber-300">feedback: {task.feedback}</p>
      )}
      {task.result && (
        <p className="mt-1.5 whitespace-pre-wrap break-words text-[11px] text-slate-400">
          {task.result.length > 400 ? `${task.result.slice(0, 400)}…` : task.result}
        </p>
      )}
      {(task.startedAt || task.finishedAt) && (
        <p className="mt-1 text-[10px] text-slate-600">
          {task.startedAt ? `início ${new Date(task.startedAt).toLocaleTimeString()}` : ""}
          {task.finishedAt ? ` · fim ${new Date(task.finishedAt).toLocaleTimeString()}` : ""}
        </p>
      )}

      {/* Ações conforme o status */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {task.status === "waiting_approval" && (
          <>
            <ActionButton
              label="Aprovar"
              tone="emerald"
              busy={busy}
              onClick={() => void onAction(task.id, "approve")}
            />
            <ActionButton
              label={rejecting ? "cancelar" : "Rejeitar"}
              tone="amber"
              busy={false}
              onClick={() => setRejecting((current) => !current)}
            />
          </>
        )}
        {(task.status === "blocked" || task.status === "error") && (
          <ActionButton
            label="Reexecutar"
            tone="indigo"
            busy={busy}
            onClick={() => void onAction(task.id, "retry")}
          />
        )}
        {(task.status === "queued" || task.status === "running" || task.status === "waiting_approval") && (
          <ActionButton
            label="Abortar"
            tone="red"
            busy={busy}
            onClick={() => void onAction(task.id, "abort")}
          />
        )}
      </div>

      {rejecting && task.status === "waiting_approval" && (
        <div className="mt-2 space-y-2">
          <textarea
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            rows={2}
            placeholder="Feedback para o rework (obrigatório)…"
            className="w-full resize-none rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
          />
          <ActionButton
            label="Confirmar rejeição"
            tone="amber"
            busy={busy}
            disabled={feedback.trim() === ""}
            onClick={() => {
              void onAction(task.id, "reject", { feedback: feedback.trim() }).then(() => {
                setRejecting(false);
                setFeedback("");
              });
            }}
          />
        </div>
      )}
    </li>
  );
}

function ActionButton({
  label,
  tone,
  busy,
  disabled,
  onClick,
}: {
  label: string;
  tone: "emerald" | "amber" | "red" | "indigo";
  busy: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const tones: Record<string, string> = {
    emerald: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20",
    amber: "border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20",
    red: "border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20",
    indigo: "border-indigo-500/40 bg-indigo-500/10 text-indigo-300 hover:bg-indigo-500/20",
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy || disabled}
      className={`rounded-md border px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50 ${tones[tone]}`}
    >
      {busy ? "…" : label}
    </button>
  );
}

function NewDemandForm({ onCreated }: { onCreated: () => void }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setSaving(true);
    setError(null);
    try {
      await postJson("/api/demands", {
        title: title.trim(),
        description: description.trim(),
        ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
      });
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="space-y-3 rounded-xl border border-slate-700 bg-slate-900 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="block text-xs text-slate-400">
          Título *
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            required
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          />
        </label>
        <label className="block text-xs text-slate-400">
          Repo path (opcional — diretório do repositório alvo)
          <input
            value={repoPath}
            onChange={(event) => setRepoPath(event.target.value)}
            placeholder="vazio = workspace isolado do side-car"
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          />
        </label>
      </div>
      <label className="block text-xs text-slate-400">
        Descrição
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          rows={3}
          className="mt-1 w-full resize-none rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
        />
      </label>
      {error && (
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving || title.trim() === ""}
          className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {saving ? "criando…" : "Criar demanda"}
        </button>
      </div>
    </form>
  );
}
