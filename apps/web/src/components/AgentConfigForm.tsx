import { useState } from "react";
import { toast } from "sonner";
import type { AgentConfig, ProviderPublic } from "@orq-open/shared";
import { patchJson } from "../api";
import { useOrqStore } from "../store/useOrqStore";
import { Alert } from "./ui";

// Editor de configuração do agente — ex-aba Agentes (removida a pedido do
// usuário: configuração, visualização e comunicação concentram-se no
// escritório); renderizado pelo AgentChatDrawer no modo Configurar.
// Seletores encadeados Provedor -> Modelo -> Reasoning + avisos de valor
// órfão + toggles enabled/memória + salvar (PATCH /api/agents/:id).
// Layout em coluna única: o drawer é estreito (max-w-md).

export function AgentConfigForm({
  agent,
  providers,
  onSaved,
}: {
  agent: AgentConfig;
  providers: ProviderPublic[];
  onSaved: () => void;
}) {
  const hydrate = useOrqStore((s) => s.hydrate);
  const [name, setName] = useState(agent.name);
  const [roleTitle, setRoleTitle] = useState(agent.roleTitle);
  const [systemPrompt, setSystemPrompt] = useState(agent.systemPrompt);
  const [providerId, setProviderId] = useState(agent.providerId ?? "");
  const [modelId, setModelId] = useState(agent.modelId ?? "");
  const [reasoningEffort, setReasoningEffort] = useState(agent.reasoningEffort ?? "");
  const [enabled, setEnabled] = useState(agent.enabled);
  const [canWriteMemory, setCanWriteMemory] = useState(agent.canWriteMemory);
  const [saving, setSaving] = useState(false);

  const provider = providers.find((candidate) => candidate.id === providerId) ?? null;
  const availableModels = provider?.models ?? [];
  const model = availableModels.find((candidate) => candidate.id === modelId) ?? null;
  // Avisos: valor salvo que não existe mais na fonte única (provedor/modelo
  // removido). O select mantém o valor salvo como opção extra para não mascarar
  // a necessidade de correção.
  const providerMissing = providerId !== "" && !provider;
  const modelMissing = modelId !== "" && !model;
  // Esforços de raciocínio: o select mostra exatamente os reais do modelo
  // (variants da config isolada); aviso discreto se o valor salvo do agente
  // não está mais entre eles (modelo trocado ou endpoint mudou os suportados).
  const availableEfforts = model?.reasoningEfforts ?? [];
  const effortMissing =
    reasoningEffort !== "" && model !== null && !availableEfforts.includes(reasoningEffort);

  // Seletores encadeados: a limpeza é feita no onChange (nunca em efeito de
  // montagem — um efeito na montagem zerava o modelo/reasoning salvos do
  // agente ao abrir o editor).

  async function save() {
    setSaving(true);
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
      toast.success("alterações salvas");
      void hydrate();
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-semibold text-indigo-300">Configuração — {agent.id}</h3>

      <div className="grid grid-cols-1 gap-4">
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

      <label className="block text-xs text-slate-400">
        System prompt
        <textarea
          value={systemPrompt}
          onChange={(event) => setSystemPrompt(event.target.value)}
          rows={4}
          className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
        />
      </label>

      <div className="grid grid-cols-1 gap-4">
        <label className="block text-xs text-slate-400">
          Provedor
          <select
            value={providerId}
            onChange={(event) => {
              setProviderId(event.target.value);
              setModelId("");
              setReasoningEffort("");
            }}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          >
            <option value="">— nenhum —</option>
            {providerMissing && (
              <option value={providerId}>{providerId} (não existe mais)</option>
            )}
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
            onChange={(event) => {
              setModelId(event.target.value);
              setReasoningEffort("");
            }}
            disabled={!provider}
            className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 disabled:opacity-50"
          >
            <option value="">— nenhum —</option>
            {modelMissing && <option value={modelId}>{modelId} (não existe mais)</option>}
            {availableModels.map((candidate) => (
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
            {availableEfforts.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
        </label>
      </div>

      {effortMissing && (
        <p className="text-[11px] text-amber-300/80">
          O reasoning salvo ('{reasoningEffort}') não está mais entre os valores suportados pelo
          modelo — escolha outro ou salve como "nenhum".
        </p>
      )}

      {(providerMissing || modelMissing) && (
        <Alert tone="warning">
          <div className="space-y-1">
            {providerMissing && (
              <p>
                O provedor '{providerId}' não existe mais — escolha outro ou salve como "nenhum".
              </p>
            )}
            {modelMissing && (
              <p>
                O modelo '{modelId}' não existe mais — escolha outro ou salve como "nenhum".
              </p>
            )}
          </div>
        </Alert>
      )}

      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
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

      <div className="flex justify-end">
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