import type { AgentConfig, AppStateSnapshot } from "@orq-open/shared";
import { getJson } from "../api";
import { useApi } from "../hooks";

// Escritório: placeholder da visão 3D. Por enquanto mostra as mesas (desk
// position) dos agentes em um grid 2D derivado de (x, z).
export function OfficeTab() {
  const { data, error, loading, refresh } = useApi(() => getJson<AppStateSnapshot>("/api/state"));

  if (loading) return <Placeholder text="carregando escritório…" />;
  if (error) return <ErrorPanel message={error} onRetry={refresh} />;
  if (!data) return null;

  const agents = data.agents;
  const rows = Array.from(new Set(agents.map((agent) => agent.deskPosition.z))).sort((a, b) => a - b);
  const cols = Array.from(new Set(agents.map((agent) => agent.deskPosition.x))).sort((a, b) => a - b);

  return (
    <section className="space-y-4">
      <header>
        <h2 className="text-xl font-semibold">Escritório</h2>
        <p className="text-sm text-slate-400">
          Vista 3D chega em etapa futura; abaixo, o layout atual das mesas.
        </p>
      </header>

      <div className="rounded-xl border border-slate-800 bg-slate-900 p-6">
        {rows.length === 0 ? (
          <p className="text-sm text-slate-400">Nenhum agente no escritório.</p>
        ) : (
          <div className="space-y-8">
            {rows.map((z) => (
              <div key={z} className="flex gap-6">
                {cols.map((x) => {
                  const agent = agents.find(
                    (candidate) =>
                      candidate.deskPosition.x === x && candidate.deskPosition.z === z,
                  );
                  return <Desk key={`${x}:${z}`} agent={agent ?? null} x={x} z={z} />;
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Desk({ agent, x, z }: { agent: AgentConfig | null; x: number; z: number }) {
  if (!agent) {
    return (
      <div className="flex h-28 w-44 items-center justify-center rounded-lg border border-dashed border-slate-700 text-xs text-slate-600">
        mesa vazia ({x}, {z})
      </div>
    );
  }
  return (
    <div
      className={`flex h-28 w-44 flex-col justify-between rounded-lg border p-3 ${
        agent.enabled
          ? "border-indigo-500/40 bg-indigo-500/10"
          : "border-slate-700 bg-slate-800/40 opacity-60"
      }`}
    >
      <div>
        <p className="text-sm font-semibold">{agent.name}</p>
        <p className="text-xs text-slate-400">{agent.roleTitle}</p>
      </div>
      <p className="font-mono text-[10px] text-slate-500">
        ({agent.deskPosition.x}, {agent.deskPosition.y}, {agent.deskPosition.z})
      </p>
    </div>
  );
}

export function Placeholder({ text }: { text: string }) {
  return <p className="text-sm text-slate-400">{text}</p>;
}

export function ErrorPanel({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-300">
      <p>{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-2 rounded-md border border-red-500/40 px-3 py-1 text-xs hover:bg-red-500/20"
      >
        Tentar novamente
      </button>
    </div>
  );
}
