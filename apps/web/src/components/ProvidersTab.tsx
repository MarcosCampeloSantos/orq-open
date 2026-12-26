import { useState } from "react";
import type { CatalogIntegration, ProviderPublic } from "@orq-open/shared";
import { deleteJson, getJson, postJson } from "../api";
import { useApi } from "../hooks";
import { DeleteProviderButton, ProviderModal } from "./ProviderModal";
import { ErrorPanel, Placeholder } from "./OfficeTab";

type SubTab = "ativos" | "catalogo";

// Provedores: abas Ativos (providers do projeto) e Catálogo OpenCode
// (integrações nativas do side-car com busca).
export function ProvidersTab() {
  const [subTab, setSubTab] = useState<SubTab>("ativos");
  const providers = useApi(() => getJson<ProviderPublic[]>("/api/providers"));
  const [notice, setNotice] = useState<string | null>(null);
  const [modalInitial, setModalInitial] = useState<ProviderPublic | null | undefined>(undefined);
  // undefined = modal fechado; null = modal de criação; objeto = modal de edição.

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Provedores</h2>
          <p className="text-sm text-slate-400">
            Provedores do projeto + catálogo de integrações nativas do OpenCode
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSubTab("ativos")}
            className={`rounded-md px-3 py-1.5 text-xs ${
              subTab === "ativos"
                ? "bg-indigo-500/20 text-indigo-300"
                : "text-slate-400 hover:bg-slate-800"
            }`}
          >
            Ativos
          </button>
          <button
            type="button"
            onClick={() => setSubTab("catalogo")}
            className={`rounded-md px-3 py-1.5 text-xs ${
              subTab === "catalogo"
                ? "bg-indigo-500/20 text-indigo-300"
                : "text-slate-400 hover:bg-slate-800"
            }`}
          >
            Catálogo OpenCode
          </button>
          <button
            type="button"
            onClick={() => setModalInitial(null)}
            className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
          >
            + Novo provider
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

      {subTab === "ativos" ? (
        <ActiveProviders
          data={providers.data}
          loading={providers.loading}
          error={providers.error}
          onRetry={providers.refresh}
          onEdit={setModalInitial}
          onDeleted={(message) => {
            setNotice(message);
            providers.refresh();
          }}
        />
      ) : (
        <CatalogPanel onNotice={setNotice} />
      )}

      {modalInitial !== undefined && (
        <ProviderModal
          initial={modalInitial}
          onClose={() => setModalInitial(undefined)}
          onSaved={() => {
            providers.refresh();
            setNotice("provider salvo — side-car reiniciado com a nova config");
          }}
        />
      )}
    </section>
  );
}

function ActiveProviders({
  data,
  loading,
  error,
  onRetry,
  onEdit,
  onDeleted,
}: {
  data: ProviderPublic[] | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onEdit: (provider: ProviderPublic | null) => void;
  onDeleted: (message: string) => void;
}) {
  if (loading) return <Placeholder text="carregando provedores…" />;
  if (error) return <ErrorPanel message={error} onRetry={onRetry} />;
  if (!data) return null;

  return (
    <div className="space-y-2">
      {data.length === 0 && (
        <div className="rounded-xl border border-dashed border-slate-700 p-8 text-center text-sm text-slate-500">
          Nenhum provedor. Builtins chegam pelo sync do side-car; use "+ Novo provider"
          para adicionar um custom.
        </div>
      )}
      {data.map((provider) => (
        <div
          key={provider.id}
          className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 p-4"
        >
          <div>
            <div className="flex items-center gap-2">
              <p className="text-sm font-semibold">{provider.name}</p>
              <span className="rounded-full bg-slate-700/40 px-2 py-0.5 text-[10px] text-slate-300">
                {provider.source === "custom" ? "custom" : "builtin"}
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] ${
                  provider.enabled
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-slate-700/40 text-slate-400"
                }`}
              >
                {provider.enabled ? "ativo" : "desabilitado"}
              </span>
            </div>
            <p className="mt-1 font-mono text-[11px] text-slate-500">
              {provider.id} · {provider.protocol} · {provider.kind}
              {provider.baseUrl ? ` · ${provider.baseUrl}` : ""}
              {provider.hasApiKey ? " · apiKey definida" : " · sem apiKey"}
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              {provider.models.length} modelo(s)
              {provider.models.length > 0 && (
                <span className="text-slate-500">
                  {" "}
                  — {provider.models.map((model) => model.id).join(", ")}
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onEdit(provider)}
              disabled={provider.source !== "custom"}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
              title={
                provider.source !== "custom"
                  ? "builtins são gerenciados pelo sync do side-car"
                  : "editar provider custom"
              }
            >
              editar
            </button>
            {provider.source === "custom" && (
              <DeleteProviderButton provider={provider} onDeleted={onDeleted} />
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function CatalogPanel({ onNotice }: { onNotice: (message: string) => void }) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const catalog = useApi(
    () =>
      getJson<{ total: number; data: CatalogIntegration[] }>(
        `/api/providers/catalog?q=${encodeURIComponent(term)}&limit=50`,
      ),
    [term],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function connect(integration: CatalogIntegration) {
    const key = window.prompt(`Chave de API para '${integration.name}':`);
    if (!key) return;
    setBusyId(integration.id);
    setError(null);
    try {
      await postJson(`/api/providers/builtin/${encodeURIComponent(integration.id)}/connect`, {
        key,
      });
      onNotice(`integração '${integration.id}' conectada — use Sincronizar no Status`);
      catalog.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function disconnect(integration: CatalogIntegration) {
    setBusyId(integration.id);
    setError(null);
    try {
      await deleteJson(`/api/providers/builtin/${encodeURIComponent(integration.id)}/disconnect`);
      onNotice(`integração '${integration.id}' desconectada (credenciais removidas)`);
      catalog.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setTerm(query);
        }}
        className="flex gap-2"
      >
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="buscar integração (id ou nome)…"
          className="w-full max-w-sm rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
        />
        <button
          type="submit"
          className="rounded-md border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
        >
          Buscar
        </button>
      </form>

      {error && (
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      {catalog.loading && <Placeholder text="carregando catálogo…" />}
      {catalog.error && <ErrorPanel message={catalog.error} onRetry={catalog.refresh} />}

      {catalog.data && (
        <>
          <p className="text-xs text-slate-500">
            exibindo {catalog.data.data.length} de {catalog.data.total} integração(ões)
          </p>
          <div className="space-y-2">
            {catalog.data.data.map((integration) => (
              <div
                key={integration.id}
                className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-900 p-4"
              >
                <div>
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold">{integration.name}</p>
                    <span className="font-mono text-[10px] text-slate-500">
                      {integration.id}
                    </span>
                    {integration.connected && (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">
                        conectada
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">
                    métodos: {integration.methods.join(", ") || "—"}
                    {integration.connections.length > 0 && (
                      <>
                        {" · conexões: "}
                        {integration.connections
                          .map((connection) => connection.label || connection.id || "?")
                          .join(", ")}
                      </>
                    )}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {integration.connected ? (
                    <button
                      type="button"
                      disabled={busyId === integration.id}
                      onClick={() => disconnect(integration)}
                      className="rounded-md border border-red-500/40 px-2 py-1 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                    >
                      {busyId === integration.id ? "..." : "desconectar"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyId === integration.id || !integration.supportsKey}
                      onClick={() => connect(integration)}
                      className="rounded-md border border-indigo-500/40 px-2 py-1 text-xs text-indigo-300 hover:bg-indigo-500/10 disabled:opacity-50"
                      title={
                        integration.supportsKey
                          ? "conectar com chave de API"
                          : "integração sem suporte a chave de API"
                      }
                    >
                      {busyId === integration.id ? "..." : "conectar"}
                    </button>
                  )}
                </div>
              </div>
            ))}
            {catalog.data.data.length === 0 && (
              <p className="rounded-xl border border-dashed border-slate-700 p-6 text-center text-sm text-slate-500">
                Nenhuma integração encontrada para "{term}".
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

