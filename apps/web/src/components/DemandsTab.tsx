import type { AppStateSnapshot } from "@orq-open/shared";
import { getJson } from "../api";
import { useApi } from "../hooks";
import { ErrorPanel, Placeholder } from "./OfficeTab";

const STATUS_STYLES: Record<string, string> = {
  queued: "border-slate-500/40 bg-slate-500/10 text-slate-300",
  running: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300",
  waiting_approval: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  done: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  blocked: "border-orange-500/40 bg-orange-500/10 text-orange-300",
  error: "border-red-500/40 bg-red-500/10 text-red-300",
};

// Demandas: lista simples (o fluxo completo de execução chega em etapas futuras).
export function DemandsTab() {
  const { data, error, loading, refresh } = useApi(() => getJson<AppStateSnapshot>("/api/state"));

  if (loading) return <Placeholder text="carregando demandas…" />;
  if (error) return <ErrorPanel message={error} onRetry={refresh} />;
  if (!data) return null;

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Demandas</h2>
          <p className="text-sm text-slate-400">
            {data.demands.length} demanda(s) · {data.tasks.length} task(s)
          </p>
        </div>
        <button
          type="button"
          onClick={refresh}
          className="rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
        >
          Atualizar
        </button>
      </header>

      {data.demands.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-700 p-8 text-center text-sm text-slate-500">
          Nenhuma demanda ainda. A criação de demandas e a execução dos workflows
          chegam nas próximas etapas.
        </div>
      ) : (
        <ul className="space-y-2">
          {data.demands.map((demand) => (
            <li
              key={demand.id}
              className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 p-4"
            >
              <div>
                <p className="text-sm font-semibold">{demand.title}</p>
                <p className="text-xs text-slate-400">{demand.description}</p>
              </div>
              <span
                className={`rounded-full border px-3 py-1 text-xs ${
                  STATUS_STYLES[demand.status] ?? STATUS_STYLES.queued
                }`}
              >
                {demand.status}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
