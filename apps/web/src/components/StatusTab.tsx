import { useState, type ReactNode } from "react";
import type { ServerStatus } from "@orq-open/shared";
import { getJson, postJson } from "../api";
import { useApi } from "../hooks";
import { ErrorPanel, Placeholder } from "./OfficeTab";

// Status: saúde do Fastify + side-car, com botões Reiniciar/Sincronizar.
export function StatusTab() {
  const status = useApi(() => getJson<ServerStatus>("/api/status"));
  const sidecar = useApi(() => getJson<unknown>("/api/sidecar/status"));
  const [busy, setBusy] = useState<"restart" | "sync" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function restart() {
    setBusy("restart");
    setError(null);
    setNotice(null);
    try {
      await postJson("/api/sidecar/restart");
      setNotice("side-car reiniciado");
      status.refresh();
      sidecar.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function syncProviders() {
    setBusy("sync");
    setError(null);
    setNotice(null);
    try {
      const result = await postJson<{
        providers: number;
        inserted: number;
        updated: number;
        removedStale: number;
        skippedCustom: string[];
        models: number;
      }>("/api/sidecar/sync-providers");
      setNotice(
        `sync ok: ${result.providers} provedor(es), ${result.inserted} novo(s), ${result.updated} atualizado(s), ${result.removedStale} removido(s)`,
      );
      status.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (status.loading) return <Placeholder text="carregando status…" />;
  if (status.error) return <ErrorPanel message={status.error} onRetry={status.refresh} />;
  if (!status.data) return null;

  const data = status.data;

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Status</h2>
          <p className="text-sm text-slate-400">
            {data.app.name} · schema v{data.app.schemaVersion}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={restart}
            disabled={busy !== null}
            className="rounded-md border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            {busy === "restart" ? "reiniciando…" : "Reiniciar side-car"}
          </button>
          <button
            type="button"
            onClick={syncProviders}
            disabled={busy !== null || !data.sidecar.ready}
            className="rounded-md border border-indigo-500/40 px-3 py-1.5 text-xs text-indigo-300 hover:bg-indigo-500/10 disabled:opacity-50"
            title={data.sidecar.ready ? "sincronizar builtins do side-car" : "side-car indisponível"}
          >
            {busy === "sync" ? "sincronizando…" : "Sincronizar"}
          </button>
        </div>
      </header>

      {notice && (
        <div className="flex items-center justify-between rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-emerald-400 hover:text-emerald-200"
          >
            ✕
          </button>
        </div>
      )}
      {error && (
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <h3 className="text-sm font-semibold text-slate-200">API local (Fastify)</h3>
          <dl className="mt-3 space-y-2 text-xs">
            <Row label="Status" value={<Badge ok={data.server.ok} label="online" />} />
            <Row label="Uptime" value={`${data.server.uptimeSec}s`} />
          </dl>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <h3 className="text-sm font-semibold text-slate-200">Side-car OpenCode</h3>
          <dl className="mt-3 space-y-2 text-xs">
            <Row
              label="Executando"
              value={<Badge ok={data.sidecar.running} label={data.sidecar.running ? "sim" : "não"} />}
            />
            <Row
              label="Pronto"
              value={<Badge ok={data.sidecar.ready} label={data.sidecar.ready ? "sim" : "não"} />}
            />
            <Row label="Versão" value={data.sidecar.version ?? "—"} />
            <Row label="PID" value={data.sidecar.pid ? String(data.sidecar.pid) : "—"} />
            {data.sidecar.lastError && (
              <Row
                label="Último erro"
                value={<span className="text-red-300">{data.sidecar.lastError}</span>}
              />
            )}
          </dl>
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
        <h3 className="text-sm font-semibold text-slate-200">Contagens</h3>
        <dl className="mt-3 grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
          <Count label="Provedores" value={data.counts.providers} />
          <Count label="Agentes" value={data.counts.agents} />
          <Count label="Demandas" value={data.counts.demands} />
          <Count label="Tasks" value={data.counts.tasks} />
        </dl>
      </div>
    </section>
  );
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <dt className="text-slate-400">{label}</dt>
      <dd className="font-mono text-slate-200">{value}</dd>
    </div>
  );
}

function Badge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 ${
        ok ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"
      }`}
    >
      {label}
    </span>
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p className="text-lg font-semibold text-slate-100">{value}</p>
      <p className="text-[11px] text-slate-500">{label}</p>
    </div>
  );
}