import { useEffect, useState } from "react";
import type { AgentConfig, AppStateSnapshot, ProviderPublic } from "@orq-open/shared";
import { getJson, patchJson } from "../api";
import { useApi } from "../hooks";
import { ErrorPanel, Placeholder } from "./OfficeTab";

// Agentes: cards dos 6 agentes padrão + editor com seletores encadeados
// Provedor -> Modelo -> Reasoning.
export function AgentsTab() {
  const { data, error, loading, refresh } = useApi(() => getJson<AppStateSnapshot>("/api/state"));
  const [selectedId, setSelectedId] = useState<string | null>(null);

  if (loading) return <Placeholder text="carregando agentes…" />;
  if (error) return <ErrorPanel message={error} onRetry={refresh} />;
  if (!data) return null;

  const selected = data.agents.find((agent) => agent.id === selectedId) ?? null;

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Agentes</h2>
          <p className="text-sm text-slate-400">{data.agents.length} agente(s) no escritório</p>
        </div>
        <button
          type="button"
          onClick={refresh}
          className="rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
        >
          Atualizar
        </button>
      </header>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {data.agents.map((agent) => (
          <AgentCard
            key={agent.id}
            agent={agent}
            providers={data.providers}
            active={selectedId === agent.id}
            onSelect={() => setSelectedId(selectedId === agent.id ? null : agent.id)}
          />
        ))}
      </div>

      {selected && (
        <AgentEditor
          key={selected.id}
          agent={selected}
          providers={data.providers}
          onClose={() => setSelectedId(null)}
          onSaved={() => {
            setSelectedId(null);
            refresh();
          }}
        />
      )}
    </section>
  );
}

function AgentCard({
  agent,
  providers,
  active,
  onSelect,
}: {
  agent: AgentConfig;
  providers: ProviderPublic[];
  active: boolean;
  onSelect: () => void;
}) {
  const provider = providers.find((candidate) => candidate.id === agent.providerId);
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`rounded-xl border p-4 text-left transition-colors ${
        active
          ? "border-indigo-500/60 bg-indigo-500/10"
          : "border-slate-800 bg-slate-900 hover:border-slate-700"
      }`}
    >
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold">{agent.name}</p>
        <span
          className={`rounded-full px-2 py-0.5 text-[10px] ${
            agent.enabled ? "bg-emerald-500/15 text-emerald-300" : "bg-slate-700/40 text-slate-400"
          }`}
        >
          {agent.enabled ? "ativo" : "inativo"}
        </span>
      </div>
      <p className="text-xs text-slate-400">{agent.roleTitle}</p>
      <div className="mt-3 space-y-1 text-[11px] text-slate-500">
        <p>
          Provedor:{" "}
          <span className="text-slate-300">{provider ? provider.name : "— não definido —"}</span>
        </p>
        <p>
          Modelo: <span className="text-slate-300">{agent.modelId ?? "—"}</span>
          {agent.reasoningEffort ? (
            <>
              {" "}
              · reasoning: <span className="text-slate-300">{agent.reasoningEffort}</span>
            </>
          ) : null}
        </p>
      </div>
    </button>
  );
}

function AgentEditor({
  agent,
  providers,
  onClose,
  onSaved,
}: {
  agent: AgentConfig;
  providers: ProviderPublic[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(agent.name);
  const [roleTitle, setRoleTitle] = useState(agent.roleTitle);
  const [systemPrompt, setSystemPrompt] = useState(agent.systemPrompt);
  const [providerId, setProviderId] = useState(agent.providerId ?? "");
  const [modelId, setModelId] = useState(agent.modelId ?? "");
  const [reasoningEffort, setReasoningEffort] = useState(agent.reasoningEffort ?? "");
  const [enabled, setEnabled] = useState(agent.enabled);
  const [canWriteMemory, setCanWriteMemory] = useState(agent.canWriteMemory);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const provider = providers.find((candidate) => candidate.id === providerId) ?? null;
  const model = provider?.models.find((candidate) => candidate.id === modelId) ?? null;

  // Seletores encadeados: trocar de provedor limpa modelo/reasoning;
  // trocar de modelo limpa reasoning.
  useEffect(() => {
    setModelId("");
    setReasoningEffort("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId]);

  useEffect(() => {
    setReasoningEffort("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  async function save() {
    setSaving(true);
    setSaveError(null);
    try {
      await patchJson<AgentConfig>(`/api/agents/${agent.id}`, {
        name,
        roleTitle,
        systemPrompt,
        providerId: providerId === "" ? null : providerId,
        modelId: modelId === "" ? null : modelId,
        reasoningEffort: reasoningEffort === "" ? null : reasoningEffort,
        enabled,
        canWriteMemory,
      });
      onSaved();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-xl border border-slate-700 bg-slate-900 p-5">
      <div className="mb-4 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-indigo-300">Editor — {agent.id}</h3>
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
          Nome
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          />
        </label>
        <label className="block text-xs text-slate-400">
          Cargo
          <input
            value={roleTitle}
            onChange={(event) => setRoleTitle(event.target.value)}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          />
        </label>
      </div>

      <label className="mt-4 block text-xs text-slate-400">
        System prompt
        <textarea
          value={systemPrompt}
          onChange={(event) => setSystemPrompt(event.target.value)}
          rows={4}
          className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
        />
      </label>

      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
        <label className="block text-xs text-slate-400">
          Provedor
          <select
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          >
            <option value="">— nenhum —</option>
            {providers.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name} ({candidate.id})
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-slate-400">
          Modelo
          <select
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            disabled={!provider}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 disabled:opacity-50"
          >
            <option value="">— nenhum —</option>
            {(provider?.models ?? []).map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-slate-400">
          Reasoning effort
          <select
            value={reasoningEffort}
            onChange={(event) => setReasoningEffort(event.target.value)}
            disabled={!model}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 disabled:opacity-50"
          >
            <option value="">— nenhum —</option>
            {(model?.reasoningEfforts ?? []).map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-4 text-xs text-slate-300">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          ativo
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={canWriteMemory}
            onChange={(event) => setCanWriteMemory(event.target.checked)}
          />
          pode gravar memória
        </label>
      </div>

      {saveError && (
        <p className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {saveError}
        </p>
      )}

      <div className="mt-4 flex justify-end">
        <button
          type="button"
          onClick={save}
          disabled={saving || name.trim() === ""}
          className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {saving ? "salvando…" : "Salvar alterações"}
        </button>
      </div>
    </div>
  );
}
