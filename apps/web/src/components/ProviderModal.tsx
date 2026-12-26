import { useState } from "react";
import type {
  ProviderModel,
  ProviderPublic,
  ProviderTestResult,
} from "@orq-open/shared";
import { deleteJson, patchJson, postJson } from "../api";

type ProtocolOption = "openai-compatible" | "anthropic-compatible";
type KindOption = "local" | "cloud";

// Modal de provider custom: criação/edição + teste de connectivity com
// descoberta de modelos ("Testar e descobrir modelos").
// Fluxo de criação: salvar (POST) -> testar -> adicionar modelos descobertos
// -> salvar de novo (PATCH). Todo save de custom reinicia o side-car no server.
export function ProviderModal({
  initial,
  onClose,
  onSaved,
}: {
  initial: ProviderPublic | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [id, setId] = useState(initial?.id ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [protocol, setProtocol] = useState<ProtocolOption>(
    initial?.protocol === "anthropic-compatible" ? "anthropic-compatible" : "openai-compatible",
  );
  const [kind, setKind] = useState<KindOption>(initial?.kind ?? "cloud");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [maxConcurrency, setMaxConcurrency] = useState(String(initial?.maxConcurrency ?? 1));
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [models, setModels] = useState<ProviderModel[]>(initial?.models ?? []);

  const [savedId, setSavedId] = useState<string | null>(initial?.id ?? null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [discoveredSelected, setDiscoveredSelected] = useState<Record<string, boolean>>({});

  async function save(): Promise<string | null> {
    const concurrency = Number(maxConcurrency);
    if (name.trim() === "" || baseUrl.trim() === "") {
      setError("name e baseUrl são obrigatórios");
      return null;
    }
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      setError("maxConcurrency deve ser um inteiro >= 1");
      return null;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (!savedId) {
        if (id.trim() === "") {
          setError("id é obrigatório na criação (slug)");
          return null;
        }
        const created = await postJson<ProviderPublic>("/api/providers", {
          id: id.trim(),
          name: name.trim(),
          source: "custom",
          protocol,
          kind,
          baseUrl: baseUrl.trim(),
          ...(apiKey !== "" ? { apiKey } : {}),
          models,
          maxConcurrency: concurrency,
          enabled,
        });
        setSavedId(created.id);
        setNotice(`provider '${created.id}' criado (side-car reiniciado com a nova config)`);
        onSaved();
        return created.id;
      }

      await patchJson<ProviderPublic>(`/api/providers/${savedId}`, {
        name: name.trim(),
        protocol,
        kind,
        baseUrl: baseUrl.trim(),
        ...(apiKey !== "" ? { apiKey } : {}),
        models,
        maxConcurrency: concurrency,
        enabled,
      });
      setNotice(`provider '${savedId}' atualizado (side-car reiniciado com a nova config)`);
      onSaved();
      return savedId;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function testAndDiscover() {
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      const targetId = await save();
      if (!targetId) return;
      setTestResult(null);
      const result = await postJson<ProviderTestResult>(`/api/providers/${targetId}/test`);
      setTestResult(result);
      const selected: Record<string, boolean> = {};
      for (const modelId of result.discoveredModels) selected[modelId] = true;
      setDiscoveredSelected(selected);
      if (!result.ok) setError(result.error ?? "teste falhou");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  }

  function addDiscoveredModels() {
    const chosen = (testResult?.discoveredModels ?? []).filter(
      (modelId) => discoveredSelected[modelId] && !models.some((model) => model.id === modelId),
    );
    if (chosen.length === 0) return;
    setModels([
      ...models,
      ...chosen.map<ProviderModel>((modelId) => ({
        id: modelId,
        name: modelId,
        contextLimit: 128_000,
        outputLimit: 8_192,
        supportsImages: false,
        reasoningEfforts: [],
      })),
    ]);
    setNotice(`${chosen.length} modelo(s) adicionado(s) — salve para gravar`);
  }

  function updateModel(index: number, patch: Partial<ProviderModel>) {
    setModels(models.map((model, i) => (i === index ? { ...model, ...patch } : model)));
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-6">
      <div className="w-full max-w-3xl rounded-xl border border-slate-700 bg-slate-900 p-5">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">
            {initial ? `Editar provider — ${initial.id}` : "Novo provider custom"}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <label className="block text-xs text-slate-400">
            id (slug)
            <input
              value={id}
              onChange={(event) => setId(event.target.value)}
              disabled={savedId !== null}
              placeholder="ex.: meu-llm-local"
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 disabled:opacity-50"
            />
          </label>
          <label className="block text-xs text-slate-400">
            Nome
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            />
          </label>
          <label className="block text-xs text-slate-400">
            Protocolo
            <select
              value={protocol}
              onChange={(event) => setProtocol(event.target.value as ProtocolOption)}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            >
              <option value="openai-compatible">openai-compatible</option>
              <option value="anthropic-compatible">anthropic-compatible</option>
            </select>
          </label>
          <label className="block text-xs text-slate-400">
            Tipo
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as KindOption)}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            >
              <option value="cloud">cloud</option>
              <option value="local">local</option>
            </select>
          </label>
          <label className="block text-xs text-slate-400 md:col-span-2">
            baseUrl
            <input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="ex.: http://127.0.0.1:4000/v1"
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            />
          </label>
          <label className="block text-xs text-slate-400">
            apiKey {initial?.hasApiKey ? "(vazio mantém a atual)" : ""}
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            />
          </label>
          <div className="flex items-end gap-4">
            <label className="block flex-1 text-xs text-slate-400">
              maxConcurrency
              <input
                type="number"
                min={1}
                value={maxConcurrency}
                onChange={(event) => setMaxConcurrency(event.target.value)}
                className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              />
            </label>
            <label className="flex items-center gap-2 pb-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              habilitado
            </label>
          </div>
        </div>

        {/* Modelos */}
        <div className="mt-5">
          <div className="mb-2 flex items-center justify-between">
            <h4 className="text-xs font-semibold text-slate-300">
              Modelos ({models.length})
            </h4>
            <button
              type="button"
              onClick={() =>
                setModels([
                  ...models,
                  {
                    id: "",
                    name: "",
                    contextLimit: 128_000,
                    outputLimit: 8_192,
                    supportsImages: false,
                    reasoningEfforts: [],
                  },
                ])
              }
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
            >
              + modelo
            </button>
          </div>
          {models.length === 0 && (
            <p className="text-xs text-slate-500">
              Nenhum modelo. Adicione manualmente ou use "Testar e descobrir modelos".
            </p>
          )}
          <div className="space-y-2">
            {models.map((model, index) => (
              <div
                key={index}
                className="grid grid-cols-2 gap-2 rounded-lg border border-slate-800 bg-slate-950/60 p-2 md:grid-cols-6"
              >
                <input
                  value={model.id}
                  onChange={(event) => updateModel(index, { id: event.target.value })}
                  placeholder="id"
                  className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                />
                <input
                  value={model.name}
                  onChange={(event) => updateModel(index, { name: event.target.value })}
                  placeholder="nome"
                  className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                />
                <input
                  type="number"
                  value={model.contextLimit}
                  onChange={(event) =>
                    updateModel(index, { contextLimit: Number(event.target.value) || 0 })
                  }
                  placeholder="context"
                  className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                />
                <input
                  type="number"
                  value={model.outputLimit}
                  onChange={(event) =>
                    updateModel(index, { outputLimit: Number(event.target.value) || 0 })
                  }
                  placeholder="output"
                  className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                />
                <input
                  value={model.reasoningEfforts.join(", ")}
                  onChange={(event) =>
                    updateModel(index, {
                      reasoningEfforts: event.target.value
                        .split(",")
                        .map((part) => part.trim())
                        .filter((part) => part !== ""),
                    })
                  }
                  placeholder="reasoning (csv)"
                  className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                />
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1 text-[10px] text-slate-400">
                    <input
                      type="checkbox"
                      checked={model.supportsImages}
                      onChange={(event) =>
                        updateModel(index, { supportsImages: event.target.checked })
                      }
                    />
                    imagem
                  </label>
                  <button
                    type="button"
                    onClick={() => setModels(models.filter((_, i) => i !== index))}
                    className="rounded-md border border-red-500/40 px-2 py-1 text-[10px] text-red-300 hover:bg-red-500/10"
                  >
                    remover
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Resultado do teste */}
        {testResult && (
          <div className="mt-4 rounded-lg border border-slate-700 bg-slate-950/60 p-3">
            <p className="text-xs">
              {testResult.ok ? (
                <span className="text-emerald-300">
                  teste ok — {testResult.latencyMs}ms —{" "}
                  {testResult.discoveredModels.length} modelo(s) descoberto(s)
                </span>
              ) : (
                <span className="text-red-300">teste falhou — {testResult.error ?? "erro"}</span>
              )}
            </p>
            {testResult.ok && testResult.discoveredModels.length > 0 && (
              <div className="mt-2 space-y-1">
                {testResult.discoveredModels.map((modelId) => (
                  <label key={modelId} className="flex items-center gap-2 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={discoveredSelected[modelId] ?? false}
                      onChange={(event) =>
                        setDiscoveredSelected({
                          ...discoveredSelected,
                          [modelId]: event.target.checked,
                        })
                      }
                    />
                    <span className="font-mono">{modelId}</span>
                  </label>
                ))}
                <button
                  type="button"
                  onClick={addDiscoveredModels}
                  className="mt-1 rounded-md border border-indigo-500/40 px-3 py-1 text-xs text-indigo-300 hover:bg-indigo-500/10"
                >
                  Adicionar selecionados aos modelos
                </button>
              </div>
            )}
          </div>
        )}

        {error && (
          <p className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </p>
        )}
        {notice && (
          <p className="mt-3 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
            {notice}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={testAndDiscover}
            disabled={saving || testing}
            className="rounded-md border border-slate-600 px-4 py-2 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            {testing ? "testando…" : "Testar e descobrir modelos"}
          </button>
          <button
            type="button"
            onClick={save}
            disabled={saving || testing}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : savedId ? "Salvar alterações" : "Criar provider"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Confirmação de exclusão de provider custom (dois cliques, sem dialog nativo).
export function DeleteProviderButton({
  provider,
  onDeleted,
}: {
  provider: ProviderPublic;
  onDeleted: (message: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (error) {
    return (
      <span className="text-[10px] text-red-300" title={error}>
        erro ao excluir
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={async () => {
        if (!confirming) {
          setConfirming(true);
          return;
        }
        setBusy(true);
        try {
          const result = await deleteJson<{ deleted: boolean; affectedAgents: number }>(
            `/api/providers/${provider.id}`,
          );
          onDeleted(
            `provider '${provider.id}' excluído — ${result.affectedAgents} agente(s) afetado(s)`,
          );
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
      onBlur={() => setConfirming(false)}
      disabled={busy}
      className={`rounded-md px-2 py-1 text-xs disabled:opacity-50 ${
        confirming
          ? "border border-red-500/60 bg-red-500/20 text-red-200"
          : "border border-slate-700 text-slate-300 hover:bg-slate-800"
      }`}
    >
      {busy ? "..." : confirming ? "confirmar?" : "excluir"}
    </button>
  );
}


