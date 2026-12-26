import { useState } from "react";
import type { CatalogIntegration } from "@orq-open/shared";
import { deleteJson, getJson, postJson } from "../../api";
import { useApi } from "../../hooks";
import { promptAction } from "../confirm";
import { Alert, Badge } from "../ui";
import { BTN_DANGER, BTN_GHOST, INPUT_CLASS, LoadingLine } from "./shared";

// ---------------------------------------------------------------- cadastro --

type RegisterMode = "custom" | "integracao";

export function RegisterProviderModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (message: string, meta?: { integrationId?: string }) => void;
}) {
  const [mode, setMode] = useState<RegisterMode>("custom");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">Cadastrar provider</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="mb-4 flex items-center gap-2">
          {(
            [
              ["custom", "Endpoint custom (URL)"],
              ["integracao", "Integração (API key)"],
            ] as [RegisterMode, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              className={`rounded-md px-3 py-1.5 text-xs ${
                mode === value
                  ? "bg-indigo-500/20 text-indigo-300"
                  : "text-slate-400 hover:bg-slate-800"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {mode === "custom" ? (
          <CustomRegisterForm onDone={onDone} />
        ) : (
          <IntegrationRegisterForm onDone={onDone} />
        )}

        <p className="mt-4 text-[10px] text-slate-500">
          Providers de integração também podem ser autenticados direto no card (botão
          "Autenticar") — conta pelo navegador ou chave de API.
        </p>
      </div>
    </div>
  );
}

function CustomRegisterForm({ onDone }: { onDone: (message: string) => void }) {
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [protocol, setProtocol] = useState<"openai-compatible" | "anthropic-compatible">(
    "openai-compatible",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Cadastro 100% automático: o servidor testa a connectivity, descobre os
  // modelos do endpoint e registra TODOS com os detalhes reais — sem seleção
  // nem edição manual.
  async function register() {
    setSaving(true);
    setError(null);
    try {
      const result = await postJson<{ ok: true; id: string; models: string[] }>("/api/models/custom", {
        name: name.trim() === "" ? undefined : name.trim(),
        baseUrl,
        apiKey: apiKey === "" ? null : apiKey,
        protocol,
      });
      onDone(
        `endpoint '${result.id}' cadastrado — ${result.models.length} modelo(s) descoberto(s) automaticamente; o motor aplica a config em ~2s`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="block text-xs text-slate-400">
          Nome (opcional)
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="ex.: Meu endpoint local"
            className={INPUT_CLASS}
          />
        </label>
        <label className="block text-xs text-slate-400">
          Protocolo
          <select
            value={protocol}
            onChange={(event) => setProtocol(event.target.value as typeof protocol)}
            className={INPUT_CLASS}
          >
            <option value="openai-compatible">openai-compatible</option>
            <option value="anthropic-compatible">anthropic-compatible</option>
          </select>
        </label>
      </div>
      <label className="block text-xs text-slate-400">
        URL base *
        <input
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder="http://127.0.0.1:8080/v1"
          className={INPUT_CLASS}
        />
      </label>
      <label className="block text-xs text-slate-400">
        Chave de API (opcional)
        <input
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="deixe vazio se o endpoint não exigir"
          className={INPUT_CLASS}
        />
      </label>

      <p className="text-[11px] text-slate-500">
        Cadastro automático: o endpoint é testado e todos os modelos descobertos entram com os
        detalhes reais (nome, saída, imagens, reasoning). Depois, cada modelo pode ter o contexto e
        a saída configurados à mão (botão "editar") — o manual vence o refresh; sem configuração
        manual, o contexto é renovado pelo botão "Atualizar".
      </p>

      {error && (
        <Alert tone="danger">{error}</Alert>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void register()}
          disabled={saving || baseUrl.trim() === ""}
          className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {saving ? "cadastrando…" : "Cadastrar endpoint"}
        </button>
      </div>
    </div>
  );
}

function IntegrationRegisterForm({
  onDone,
}: {
  onDone: (message: string, meta?: { integrationId?: string }) => void;
}) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const catalog = useApi(
    () =>
      getJson<{ total: number; data: CatalogIntegration[] }>(
        `/api/models/catalog?q=${encodeURIComponent(term)}&limit=50`,
      ),
    [term],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function connect(integration: CatalogIntegration) {
    const key = await promptAction({
      title: `Chave de API para '${integration.name}'`,
      type: "password",
      placeholder: "cole a chave de API",
      confirmLabel: "Conectar",
    });
    if (!key) return;
    setBusyId(integration.id);
    setError(null);
    try {
      await postJson(`/api/models/connect/${encodeURIComponent(integration.id)}`, { key });
      onDone(`integração '${integration.id}' conectada`, { integrationId: integration.id });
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
      const result = await deleteJson<{ ok: true; removed: number }>(
        `/api/models/disconnect/${encodeURIComponent(integration.id)}`,
      );
      onDone(`integração '${integration.id}' desconectada (${result.removed} credencial(is) removida(s))`);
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
          className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
        />
        <button
          type="submit"
          className="rounded-md border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
        >
          Buscar
        </button>
      </form>

      {error && (
        <Alert tone="danger">{error}</Alert>
      )}

      {catalog.loading && <LoadingLine text="carregando catálogo…" />}
      {catalog.error && <p className="text-xs text-red-300">{catalog.error}</p>}

      {catalog.data && (
        <>
          <p className="text-xs text-slate-500">
            exibindo {catalog.data.data.length} de {catalog.data.total} integração(ões)
          </p>
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {catalog.data.data.map((integration) => (
              <div
                key={integration.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-xs font-semibold text-slate-200">{integration.name}</p>
                    <span className="font-mono text-[10px] text-slate-500">{integration.id}</span>
                    {integration.connected && <Badge tone="success">conectada</Badge>}
                  </div>
                  <p className="mt-0.5 text-[10px] text-slate-500">
                    métodos: {integration.methods.join(", ") || "—"}
                  </p>
                </div>
                {integration.connected ? (
                  <button
                    type="button"
                    disabled={busyId === integration.id}
                    onClick={() => void disconnect(integration)}
                    className={BTN_DANGER}
                  >
                    {busyId === integration.id ? "desconectando…" : "desconectar"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyId === integration.id || !integration.supportsKey}
                    onClick={() => void connect(integration)}
                    className={BTN_GHOST}
                    title={
                      integration.supportsKey
                        ? "conectar com chave de API"
                        : "integração sem suporte a chave de API"
                    }
                  >
                    {busyId === integration.id ? "conectando…" : "conectar"}
                  </button>
                )}
              </div>
            ))}
            {catalog.data.data.length === 0 && (
              <p className="rounded-lg border border-dashed border-slate-700 p-4 text-center text-xs text-slate-500">
                Nenhuma integração encontrada para "{term}".
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
