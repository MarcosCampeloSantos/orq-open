import { useState } from "react";
import type {
  CatalogIntegration,
  ModelProviderCard,
  ModelsListResult,
  ProviderModel,
  ProviderTestResult,
} from "@orq-open/shared";
import { deleteJson, getJson, patchJson, postJson } from "../api";
import { useApi } from "../hooks";
import { useOrqStore } from "../store/useOrqStore";
import { ErrorPanel, Placeholder } from "./OfficeTab";

// Aba Modelos: cards derivados da fonte única (config isolada do projeto +
// catálogo do motor + metadados próprios). Ações: testar, editar, remover
// (custom) e desconectar (integrações). Toda mutação termina com
// useOrqStore.getState().hydrate() + refresh dos cards; o motor aplica a
// config em ~2s (hot-reload) — nada aqui reinicia o motor.

type TestState = { loading: boolean; result: ProviderTestResult | null; error: string | null };

const EMPTY_TEST: TestState = { loading: false, result: null, error: null };

const INPUT_CLASS =
  "mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100";
const BTN_GHOST =
  "rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40";
const BTN_DANGER =
  "rounded-md border border-red-500/40 px-2 py-1 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-40";

function formatTokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}K` : String(value);
}

// Origem nunca expõe o literal interno: custom vs integração.
function sourceLabel(card: ModelProviderCard): string {
  return card.source === "custom" ? "custom" : "integração";
}

export function ModelsTab() {
  const models = useApi(() => getJson<ModelsListResult>("/api/models"));
  const [notice, setNotice] = useState<string | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [editProvider, setEditProvider] = useState<ModelProviderCard | null>(null);
  const [editModel, setEditModel] = useState<{ provider: ModelProviderCard; model: ProviderModel } | null>(
    null,
  );

  // Toda mutação: hidrata o snapshot global + atualiza os cards.
  function afterMutation(message: string) {
    setNotice(message);
    void useOrqStore.getState().hydrate();
    models.refresh();
  }

  function setTestState(providerId: string, state: TestState) {
    setTestStates((current) => ({ ...current, [providerId]: state }));
  }

  async function runTest(providerId: string) {
    setTestState(providerId, { loading: true, result: null, error: null });
    try {
      const result = await postJson<ProviderTestResult>("/api/models/test", { providerId });
      setTestState(providerId, { loading: false, result, error: null });
    } catch (err) {
      setTestState(providerId, {
        loading: false,
        result: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function patchProvider(card: ModelProviderCard, body: Record<string, unknown>, message: string) {
    try {
      await patchJson(`/api/models/${encodeURIComponent(card.id)}`, body);
      afterMutation(message);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function removeModel(provider: ModelProviderCard, model: ProviderModel) {
    const confirmed = window.confirm(
      `Remover o modelo '${model.id}' de '${provider.name}'?\nAgentes que o usarem ficarão sem modelo.`,
    );
    if (!confirmed) return;
    try {
      const result = await deleteJson<{ removed: true; providerRemoved: boolean; affectedAgents: number }>(
        `/api/models/${encodeURIComponent(provider.id)}/${encodeURIComponent(model.id)}`,
      );
      const extras = [
        result.providerRemoved ? "provider removido (era o último modelo)" : null,
        result.affectedAgents > 0 ? `${result.affectedAgents} agente(s) atualizados` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      afterMutation(`modelo removido${extras ? ` — ${extras}` : ""}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function removeProvider(card: ModelProviderCard) {
    const confirmed = window.confirm(`Remover o provider '${card.id}' e todos os seus modelos?`);
    if (!confirmed) return;
    try {
      const result = await deleteJson<{ deleted: true; affectedAgents: number }>(
        `/api/models/${encodeURIComponent(card.id)}`,
      );
      afterMutation(
        `provider removido${
          result.affectedAgents > 0 ? ` — ${result.affectedAgents} agente(s) atualizados` : ""
        }`,
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  async function disconnectIntegration(card: ModelProviderCard) {
    if (!card.integrationId) return;
    const confirmed = window.confirm(
      `Desconectar a integração '${card.integrationId}'? As credenciais conectadas serão removidas.`,
    );
    if (!confirmed) return;
    try {
      const result = await deleteJson<{ ok: true; removed: number }>(
        `/api/models/disconnect/${encodeURIComponent(card.integrationId)}`,
      );
      afterMutation(`credenciais removidas (${result.removed})`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  const data = models.data;

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Modelos</h2>
          <p className="text-sm text-slate-400">
            Modelos disponíveis para os agentes — fonte única do projeto
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={models.refresh} className={BTN_GHOST}>
            Atualizar
          </button>
          <button
            type="button"
            onClick={() => setRegisterOpen(true)}
            className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
          >
            + Cadastrar modelo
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

      {data && !data.engineOnline && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          Motor de execução indisponível no momento — exibindo o último estado conhecido.
        </div>
      )}

      {models.loading && <Placeholder text="carregando modelos…" />}
      {models.error && <ErrorPanel message={models.error} onRetry={models.refresh} />}

      {data && (
        <div className="space-y-3">
          {data.providers.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-700 p-8 text-center text-sm text-slate-500">
              Nenhum modelo visível. Use "+ Cadastrar modelo" para adicionar um endpoint custom ou
              conectar uma integração por chave de API.
            </div>
          )}
          {data.providers.map((card) => (
            <ProviderCard
              key={card.id}
              card={card}
              test={testStates[card.id] ?? EMPTY_TEST}
              onTest={() => void runTest(card.id)}
              onToggleEnabled={(enabled) =>
                void patchProvider(
                  card,
                  { enabled },
                  enabled ? `provider '${card.id}' ativado` : `provider '${card.id}' desabilitado`,
                )
              }
              onConcurrency={(value) =>
                void patchProvider(card, { maxConcurrency: value }, `concorrência de '${card.id}' = ${value}`)
              }
              onEditProvider={() => setEditProvider(card)}
              onEditModel={(model) => setEditModel({ provider: card, model })}
              onRemoveModel={(model) => void removeModel(card, model)}
              onRemoveProvider={() => void removeProvider(card)}
              onDisconnect={() => void disconnectIntegration(card)}
            />
          ))}
        </div>
      )}

      {registerOpen && (
        <RegisterModelModal
          onClose={() => setRegisterOpen(false)}
          onDone={(message) => {
            setRegisterOpen(false);
            afterMutation(message);
          }}
        />
      )}

      {editProvider && (
        <EditProviderModal
          card={editProvider}
          onClose={() => setEditProvider(null)}
          onSaved={(message) => {
            setEditProvider(null);
            afterMutation(message);
          }}
        />
      )}

      {editModel && (
        <EditModelModal
          provider={editModel.provider}
          model={editModel.model}
          onClose={() => setEditModel(null)}
          onSaved={(message) => {
            setEditModel(null);
            afterMutation(message);
          }}
        />
      )}
    </section>
  );
}

function ProviderCard({
  card,
  test,
  onTest,
  onToggleEnabled,
  onConcurrency,
  onEditProvider,
  onEditModel,
  onRemoveModel,
  onRemoveProvider,
  onDisconnect,
}: {
  card: ModelProviderCard;
  test: TestState;
  onTest: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onConcurrency: (value: number) => void;
  onEditProvider: () => void;
  onEditModel: (model: ProviderModel) => void;
  onRemoveModel: (model: ProviderModel) => void;
  onRemoveProvider: () => void;
  onDisconnect: () => void;
}) {
  const [concurrencyDraft, setConcurrencyDraft] = useState(String(card.maxConcurrency));

  function commitConcurrency() {
    const value = Number(concurrencyDraft);
    if (!Number.isInteger(value) || value < 1) {
      setConcurrencyDraft(String(card.maxConcurrency));
      return;
    }
    if (value !== card.maxConcurrency) onConcurrency(value);
  }

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-semibold">{card.name}</p>
          <span className="font-mono text-[10px] text-slate-500">{card.id}</span>
          <span className="rounded-full bg-slate-700/40 px-2 py-0.5 text-[10px] text-slate-300">
            {sourceLabel(card)}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] ${
              card.kind === "local" ? "bg-cyan-500/15 text-cyan-300" : "bg-violet-500/15 text-violet-300"
            }`}
          >
            {card.kind === "local" ? "Local" : "Nuvem"}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] ${
              card.hasApiKey ? "bg-emerald-500/15 text-emerald-300" : "bg-slate-700/40 text-slate-400"
            }`}
          >
            {card.hasApiKey ? "chave definida" : "sem chave"}
          </span>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-300">
            <input
              type="checkbox"
              checked={card.enabled}
              onChange={(event) => onToggleEnabled(event.target.checked)}
            />
            ativo
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
            máx. concorrente
            <input
              type="number"
              min={1}
              value={concurrencyDraft}
              onChange={(event) => setConcurrencyDraft(event.target.value)}
              onBlur={commitConcurrency}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitConcurrency();
              }}
              className="w-16 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
            />
          </label>
        </div>
      </div>

      <p className="mt-1 font-mono text-[11px] text-slate-500">{card.group ?? card.baseUrl ?? "—"}</p>

      <div className="mt-3 space-y-1.5">
        {card.models.length === 0 && (
          <p className="text-[11px] text-slate-500">nenhum modelo carregado ainda</p>
        )}
        {card.models.map((model) => (
          <div
            key={model.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-slate-200">{model.id}</span>
                <span className="text-[11px] text-slate-400">{model.name}</span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-slate-500">
                <span>ctx {formatTokens(model.contextLimit)}</span>
                <span>saída {formatTokens(model.outputLimit)}</span>
                {model.supportsImages && <span className="text-emerald-400">imagem ✓</span>}
                {model.reasoningEfforts.length > 0 && (
                  <span>reasoning: {model.reasoningEfforts.join(", ")}</span>
                )}
              </div>
            </div>
            {card.editable && (
              <div className="flex items-center gap-1.5">
                <button type="button" onClick={() => onEditModel(model)} className={BTN_GHOST}>
                  editar
                </button>
                <button type="button" onClick={() => onRemoveModel(model)} className={BTN_DANGER}>
                  remover
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button type="button" onClick={onTest} disabled={test.loading} className={BTN_GHOST}>
            {test.loading ? "testando…" : "Testar"}
          </button>
          {test.error && <span className="truncate text-[11px] text-red-300">{test.error}</span>}
          {test.result && (
            <span
              className={`truncate text-[11px] ${test.result.ok ? "text-emerald-300" : "text-red-300"}`}
            >
              {test.result.ok
                ? `ok · ${test.result.latencyMs}ms · ${test.result.discoveredModels.length} modelo(s) descoberto(s)`
                : (test.result.error ?? "falhou")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {card.editable && (
            <button type="button" onClick={onEditProvider} className={BTN_GHOST}>
              Editar provider
            </button>
          )}
          {card.removable && (
            <button type="button" onClick={onRemoveProvider} className={BTN_DANGER}>
              Remover
            </button>
          )}
          {!card.editable && card.hasApiKey && card.integrationId && (
            <button type="button" onClick={onDisconnect} className={BTN_DANGER}>
              Desconectar
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- cadastro --

type RegisterMode = "custom" | "integracao";

function RegisterModelModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (message: string) => void;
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
          <h3 className="text-sm font-semibold text-indigo-300">Cadastrar modelo</h3>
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
          Login em contas de nuvem pelo navegador chega em versão futura — por enquanto, conecte
          integrações de nuvem por chave de API.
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
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runTest() {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const result = await postJson<ProviderTestResult>("/api/models/test", {
        baseUrl,
        apiKey: apiKey === "" ? null : apiKey,
        protocol,
      });
      setTestResult(result);
      if (result.ok) setSelected(result.discoveredModels);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }

  async function register() {
    setSaving(true);
    setError(null);
    try {
      const result = await postJson<{ ok: true; id: string; models: string[] }>("/api/models/custom", {
        name: name.trim() === "" ? undefined : name.trim(),
        baseUrl,
        apiKey: apiKey === "" ? null : apiKey,
        protocol,
        modelIds: testResult?.ok && selected.length > 0 ? selected : undefined,
      });
      onDone(
        `modelo cadastrado em '${result.id}' — o motor aplica a config em ~2s (${result.models.length} modelo(s))`,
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

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void runTest()}
          disabled={testing || baseUrl.trim() === ""}
          className="rounded-md border border-indigo-500/40 bg-indigo-500/10 px-3 py-1.5 text-xs font-semibold text-indigo-300 hover:bg-indigo-500/20 disabled:opacity-40"
        >
          {testing ? "testando…" : "Testar e descobrir modelos"}
        </button>
        {testError && <span className="text-[11px] text-red-300">{testError}</span>}
        {testResult?.ok && (
          <span className="text-[11px] text-emerald-300">
            ok · {testResult.latencyMs}ms · {testResult.discoveredModels.length} descoberto(s)
          </span>
        )}
        {testResult && !testResult.ok && !testError && (
          <span className="text-[11px] text-red-300">{testResult.error ?? "falhou"}</span>
        )}
      </div>

      {testResult?.ok && testResult.discoveredModels.length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <p className="mb-2 text-[11px] text-slate-400">modelos descobertos (marque os que entram):</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {testResult.discoveredModels.map((modelId) => (
              <label key={modelId} className="flex items-center gap-1.5 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={selected.includes(modelId)}
                  onChange={(event) =>
                    setSelected((current) =>
                      event.target.checked
                        ? [...current, modelId]
                        : current.filter((id) => id !== modelId),
                    )
                  }
                />
                <span className="font-mono">{modelId}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      {error && (
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void register()}
          disabled={saving || baseUrl.trim() === ""}
          className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {saving ? "cadastrando…" : "Cadastrar"}
        </button>
      </div>
    </div>
  );
}

function IntegrationRegisterForm({ onDone }: { onDone: (message: string) => void }) {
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
    const key = window.prompt(`Chave de API para '${integration.name}':`);
    if (!key) return;
    setBusyId(integration.id);
    setError(null);
    try {
      await postJson(`/api/models/connect/${encodeURIComponent(integration.id)}`, { key });
      onDone(`integração '${integration.id}' conectada — os modelos aparecem em ~2s`);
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
        <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      {catalog.loading && <Placeholder text="carregando catálogo…" />}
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
                    {integration.connected && (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">
                        conectada
                      </span>
                    )}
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
                    {busyId === integration.id ? "..." : "desconectar"}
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
                    {busyId === integration.id ? "..." : "conectar"}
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

// ------------------------------------------------------------------ edições --

function EditProviderModal({
  card,
  onClose,
  onSaved,
}: {
  card: ModelProviderCard;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [name, setName] = useState(card.name);
  const [baseUrl, setBaseUrl] = useState(card.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await patchJson(`/api/models/${encodeURIComponent(card.id)}`, {
        name,
        baseUrl,
        // undefined preserva a chave atual; null remove.
        apiKey: clearKey ? null : apiKey === "" ? undefined : apiKey,
      });
      onSaved(`provider '${card.id}' atualizado — o motor aplica a config em ~2s`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">Editar provider — {card.id}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="space-y-3">
          <label className="block text-xs text-slate-400">
            Nome
            <input value={name} onChange={(event) => setName(event.target.value)} className={INPUT_CLASS} />
          </label>
          <label className="block text-xs text-slate-400">
            URL base
            <input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="block text-xs text-slate-400">
            Chave de API
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              disabled={clearKey}
              placeholder={card.hasApiKey ? "definida — deixe vazio para manter" : "opcional"}
              className={`${INPUT_CLASS} disabled:opacity-50`}
            />
          </label>
          {card.hasApiKey && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={clearKey}
                onChange={(event) => setClearKey(event.target.checked)}
              />
              remover a chave atual
            </label>
          )}
        </div>

        {error && (
          <p className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </p>
        )}

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || name.trim() === "" || baseUrl.trim() === ""}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : "Salvar alterações"}
          </button>
        </div>
      </div>
    </div>
  );
}

function EditModelModal({
  provider,
  model,
  onClose,
  onSaved,
}: {
  provider: ModelProviderCard;
  model: ProviderModel;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [name, setName] = useState(model.name);
  const [contextLimit, setContextLimit] = useState(String(model.contextLimit));
  const [outputLimit, setOutputLimit] = useState(String(model.outputLimit));
  const [supportsImages, setSupportsImages] = useState(model.supportsImages);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const contextValue = Number(contextLimit);
  const outputValue = Number(outputLimit);
  const limitsValid =
    Number.isInteger(contextValue) &&
    contextValue > 0 &&
    Number.isInteger(outputValue) &&
    outputValue > 0;

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await patchJson(
        `/api/models/${encodeURIComponent(provider.id)}/${encodeURIComponent(model.id)}`,
        {
          name,
          limit: { context: contextValue, output: outputValue },
          capabilities: { input: supportsImages ? ["image"] : [] },
        },
      );
      onSaved(`modelo '${model.id}' atualizado — o motor aplica a config em ~2s`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">
            Editar modelo — <span className="font-mono">{model.id}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="space-y-3">
          <label className="block text-xs text-slate-400">
            Nome
            <input value={name} onChange={(event) => setName(event.target.value)} className={INPUT_CLASS} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs text-slate-400">
              Limite de contexto (tokens)
              <input
                type="number"
                min={1}
                value={contextLimit}
                onChange={(event) => setContextLimit(event.target.value)}
                className={INPUT_CLASS}
              />
            </label>
            <label className="block text-xs text-slate-400">
              Limite de saída (tokens)
              <input
                type="number"
                min={1}
                value={outputLimit}
                onChange={(event) => setOutputLimit(event.target.value)}
                className={INPUT_CLASS}
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={supportsImages}
              onChange={(event) => setSupportsImages(event.target.checked)}
            />
            aceita entrada de imagem
          </label>
        </div>

        {error && (
          <p className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </p>
        )}

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || name.trim() === "" || !limitsValid}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : "Salvar alterações"}
          </button>
        </div>
      </div>
    </div>
  );
}