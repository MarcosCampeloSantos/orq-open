import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { GripVertical, Trash2 } from "lucide-react";
import {
  RECOMMENDED_WORKFLOW_STEPS,
  generateStepKey,
  stagesToSteps,
  stepsToStages,
  type Workflow,
  type WorkflowStage,
  type WorkflowStep,
} from "@orq-open/shared";
import { getJson } from "../api";
import { useApi } from "../hooks";
import { useOrqStore } from "../store/useOrqStore";
import { Alert, Badge, Spinner } from "./ui";
import { BTN_GHOST, INPUT_CLASS } from "./models/shared";

// Editor visual do fluxo de trabalho padrão (Seção 3 de Configurações):
// - stages ordenados; etapas do MESMO estágio rodam em paralelo; uma etapa
//   depende de todas as etapas do estágio anterior (helpers puros do shared);
// - reordenação: Drag & Drop nativo (alça dedicated) + botões ←/→ (acessível);
// - gates de aprovação por etapa (checkbox) + rótulo curto (opcional, ≤60);
// - salvar cria uma NOVA versão via PUT /api/workflows/default (versões
//   antigas são preservadas — demandas em andamento mantêm o snapshot).
// Linguagem 100% livre de termos internos do motor.

type DragSource = { stageIndex: number; stepKey: string } | null;

type SaveErrorBody = {
  error?: string;
  issues?: { path: string; message: string }[];
};

// Comparação semântica (ordem dos campos do JSON não importa).
function stepsEqual(a: WorkflowStep[], b: WorkflowStep[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((step, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      step.stepKey === other.stepKey &&
      (step.label ?? "") === (other.label ?? "") &&
      step.agentId === other.agentId &&
      step.requiresApproval === other.requiresApproval &&
      step.dependsOn.join("\u0000") === other.dependsOn.join("\u0000")
    );
  });
}

function renumber(stages: WorkflowStage[]): WorkflowStage[] {
  return stages.map((stage, index) => ({ ...stage, index }));
}

export function WorkflowEditor() {
  const snapshot = useOrqStore((s) => s.snapshot);
  const hydrate = useOrqStore((s) => s.hydrate);
  const defaultWorkflow = snapshot?.workflows.find((wf) => wf.isDefault);
  const agents = snapshot?.agents ?? [];

  // Histórico de versões (somente leitura; atualizado após salvar).
  const versions = useApi(() => getJson<Workflow[]>("/api/workflows"));

  // --- rascunho editável ---
  const [stages, setStages] = useState<WorkflowStage[] | null>(null);
  const [name, setName] = useState("");
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [dragSource, setDragSource] = useState<DragSource>(null);
  const [dragOverStage, setDragOverStage] = useState<number | null>(null);

  // Hidrata o rascunho a cada NOVA versão padrão (id mudou); edições não
  // salvas da versão atual são preservadas (mesmo id).
  useEffect(() => {
    if (!defaultWorkflow || loadedId === defaultWorkflow.id) return;
    setStages(stepsToStages(defaultWorkflow.steps));
    setName(defaultWorkflow.name);
    setLoadedId(defaultWorkflow.id);
    setSaveErrors([]);
  }, [defaultWorkflow, loadedId]);

  const draftSteps = useMemo(() => (stages ? stagesToSteps(stages) : []), [stages]);
  const totalItems = stages?.reduce((sum, stage) => sum + stage.items.length, 0) ?? 0;
  const dirty =
    defaultWorkflow !== undefined &&
    stages !== null &&
    (name.trim() !== defaultWorkflow.name.trim() ||
      !stepsEqual(draftSteps, defaultWorkflow.steps));

  // --- mutações do rascunho ---
  const updateStages = (mutate: (draft: WorkflowStage[]) => void): void => {
    setStages((current) => {
      if (!current) return current;
      const draft = current.map((stage) => ({ ...stage, items: [...stage.items] }));
      mutate(draft);
      return draft;
    });
  };

  const allKeysExcept = (excludeStepKey: string): string[] =>
    (stages ?? [])
      .flatMap((stage) => stage.items.map((item) => item.stepKey))
      .filter((key) => key !== excludeStepKey);

  const newItem = (excludeStepKey?: string) => {
    const agentId = agents[0]?.id ?? "";
    return {
      agentId,
      label: "",
      requiresApproval: false,
      stepKey: generateStepKey(agentId, allKeysExcept(excludeStepKey ?? "")),
    };
  };

  const addStage = (): void => {
    updateStages((draft) => {
      draft.push({ index: draft.length, items: [newItem()] });
    });
  };

  const addParallel = (stageIndex: number): void => {
    updateStages((draft) => {
      draft[stageIndex]?.items.push(newItem());
    });
  };

  const removeItem = (stageIndex: number, stepKey: string): void => {
    if (totalItems <= 1) return;
    updateStages((draft) => {
      const stage = draft[stageIndex];
      if (!stage) return;
      stage.items = stage.items.filter((item) => item.stepKey !== stepKey);
      // Remove estágios vazios, mantendo ao menos um estágio.
      const withItems = draft.filter((item) => item.items.length > 0);
      const next = withItems.length > 0 ? withItems : draft.slice(0, 1);
      draft.length = 0;
      draft.push(...renumber(next));
    });
  };

  const setLabel = (stageIndex: number, stepKey: string, label: string): void => {
    updateStages((draft) => {
      const item = draft[stageIndex]?.items.find((candidate) => candidate.stepKey === stepKey);
      if (item) item.label = label.slice(0, 60);
    });
  };

  const setAgent = (stageIndex: number, stepKey: string, agentId: string): void => {
    updateStages((draft) => {
      const item = draft[stageIndex]?.items.find((candidate) => candidate.stepKey === stepKey);
      if (!item) return;
      item.agentId = agentId;
      // Key acompanha o agente (dependências são regeneradas no save a
      // partir dos estágios — trocar a key não quebra referências).
      item.stepKey = generateStepKey(agentId, allKeysExcept(stepKey));
    });
  };

  const toggleGate = (stageIndex: number, stepKey: string): void => {
    updateStages((draft) => {
      const item = draft[stageIndex]?.items.find((candidate) => candidate.stepKey === stepKey);
      if (item) item.requiresApproval = !item.requiresApproval;
    });
  };

  // Move um item para (toStage, toIndex); remove o estágio de origem se
  // ficar vazio (mantendo ≥1 estágio).
  const moveItem = (from: DragSource, toStage: number, toIndex: number): void => {
    if (!from || !stages) return;
    updateStages((draft) => {
      const source = draft[from.stageIndex];
      const target = draft[toStage];
      if (!source || !target) return;
      const itemIndex = source.items.findIndex((item) => item.stepKey === from.stepKey);
      if (itemIndex < 0) return;
      const [item] = source.items.splice(itemIndex, 1);
      if (!item) return;
      let insertAt = toIndex;
      if (from.stageIndex === toStage && itemIndex < toIndex) insertAt -= 1;
      insertAt = Math.max(0, Math.min(insertAt, target.items.length));
      target.items.splice(insertAt, 0, item);
      const withItems = draft.filter((stage) => stage.items.length > 0);
      const next = withItems.length > 0 ? withItems : draft.slice(0, 1);
      draft.length = 0;
      draft.push(...renumber(next));
    });
  };

  // Botões de acessibilidade: ←/→ movem entre estágios (→ no último cria um
  // novo estágio no fim).
  const moveByButton = (stageIndex: number, itemIndex: number, direction: -1 | 1): void => {
    if (!stages) return;
    const from: DragSource = {
      stageIndex,
      stepKey: stages[stageIndex]?.items[itemIndex]?.stepKey ?? "",
    };
    if (from.stepKey === "") return;
    if (direction === -1) {
      if (stageIndex === 0) return;
      moveItem(from, stageIndex - 1, itemIndex);
      return;
    }
    if (stageIndex === stages.length - 1) {
      updateStages((draft) => {
        draft.push({ index: draft.length, items: [] });
      });
      moveItem(from, stageIndex + 1, 0);
      return;
    }
    moveItem(from, stageIndex + 1, itemIndex);
  };

  const loadRecommended = (): void => {
    setStages(stepsToStages(RECOMMENDED_WORKFLOW_STEPS));
    setSaveErrors([]);
  };

  // --- drag & drop nativo ---
  const onDragStart = (event: React.DragEvent, stageIndex: number, stepKey: string): void => {
    setDragSource({ stageIndex, stepKey });
    event.dataTransfer.setData("text/plain", stepKey);
    event.dataTransfer.effectAllowed = "move";
  };

  const onDragEnd = (): void => {
    setDragSource(null);
    setDragOverStage(null);
  };

  const onStageDragOver = (event: React.DragEvent, stageIndex: number): void => {
    if (!dragSource) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDragOverStage(stageIndex);
  };

  const onStageDrop = (event: React.DragEvent, stageIndex: number, itemIndex?: number): void => {
    event.preventDefault();
    event.stopPropagation();
    if (!dragSource) return;
    const target = stages?.[stageIndex];
    const to = itemIndex ?? target?.items.length ?? stageIndex;
    moveItem(dragSource, stageIndex, to);
    setDragSource(null);
    setDragOverStage(null);
  };

  // --- salvar (PUT local para extrair os issues do 400) ---
  const save = async (): Promise<void> => {
    if (!stages || saving) return;
    setSaving(true);
    setSaveErrors([]);
    try {
      const payload = {
        ...(name.trim() === "" ? {} : { name: name.trim() }),
        steps: stagesToSteps(stages),
      };
      const res = await fetch("/api/workflows/default", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        let body: SaveErrorBody = {};
        try {
          body = (await res.json()) as SaveErrorBody;
        } catch {
          // corpo não-JSON: mantém o status genérico.
        }
        const messages =
          body.issues?.map((issue) =>
            issue.path === "steps" ? issue.message : `${issue.path}: ${issue.message}`,
          ) ?? [body.error ?? `HTTP ${res.status}`];
        setSaveErrors(messages);
        toast.error("não foi possível salvar o fluxo");
        return;
      }
      toast.success("nova versão do fluxo salva");
      versions.refresh();
      await hydrate();
    } catch (err) {
      setSaveErrors([err instanceof Error ? err.message : String(err)]);
      toast.error("não foi possível salvar o fluxo");
    } finally {
      setSaving(false);
    }
  };

  if (!defaultWorkflow || stages === null) {
    return <p className="text-sm text-slate-400">carregando fluxo…</p>;
  }

  return (
    <div className="space-y-4">
      {/* Nome + ações */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-52 flex-1 text-xs text-slate-400">
          Nome do fluxo
          <input
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            className={`${INPUT_CLASS} mt-1`}
            placeholder="Fluxo padrão"
          />
        </label>
        <button
          type="button"
          onClick={loadRecommended}
          disabled={saving}
          className={BTN_GHOST}
          title="Substitui o rascunho pelo preset de 8 etapas com 2 gates de aprovação"
        >
          Usar fluxo recomendado
        </button>
        <button
          type="button"
          onClick={addStage}
          disabled={saving}
          className={BTN_GHOST}
        >
          + Etapa
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || !dirty || totalItems === 0}
          className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 disabled:opacity-50"
        >
          {saving ? (
            <span className="flex items-center gap-2">
              <Spinner /> salvando…
            </span>
          ) : (
            "Salvar nova versão"
          )}
        </button>
        {!dirty && (
          <span className="text-[11px] text-slate-500">sem alterações</span>
        )}
      </div>

      {saveErrors.length > 0 && (
        <Alert tone="danger">
          <ul className="list-disc space-y-0.5 pl-4">
            {saveErrors.map((message, index) => (
              <li key={`${index}-${message}`}>{message}</li>
            ))}
          </ul>
        </Alert>
      )}

      {/* Estágios */}
      <ol className="space-y-2">
        {stages.map((stage, stageIndex) => (
          <li
            key={stage.index}
            onDragOver={(event) => onStageDragOver(event, stageIndex)}
            onDragLeave={() => setDragOverStage((current) => (current === stageIndex ? null : current))}
            onDrop={(event) => onStageDrop(event, stageIndex)}
            className={`rounded-lg border p-2.5 transition-colors ${
              dragOverStage === stageIndex && dragSource !== null
                ? "border-indigo-400/60 bg-indigo-400/5"
                : "border-slate-800 bg-slate-950/60"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Estágio {stageIndex + 1}
                {stage.items.length > 1 && (
                  <span className="ml-1.5 normal-case tracking-normal text-slate-600">
                    {stage.items.length} em paralelo
                  </span>
                )}
              </p>
              <button
                type="button"
                onClick={() => addParallel(stageIndex)}
                disabled={saving}
                className="text-[11px] text-slate-500 transition-colors hover:text-slate-300 disabled:opacity-40"
              >
                + paralelo
              </button>
            </div>

            <ul className="mt-2 space-y-1.5">
              {stage.items.map((item, itemIndex) => (
                <li
                  key={item.stepKey}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (dragSource) setDragOverStage(stageIndex);
                  }}
                  onDrop={(event) => onStageDrop(event, stageIndex, itemIndex)}
                  className="rounded-md border border-slate-800 bg-slate-900 p-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      draggable
                      onDragStart={(event) => onDragStart(event, stageIndex, item.stepKey)}
                      onDragEnd={onDragEnd}
                      className="cursor-grab text-slate-600 hover:text-slate-400 active:cursor-grabbing"
                      title="arrastar para reorganizar"
                      aria-hidden
                    >
                      <GripVertical className="h-4 w-4" />
                    </span>

                    <input
                      value={item.label ?? ""}
                      maxLength={60}
                      onChange={(event) => setLabel(stageIndex, item.stepKey, event.target.value)}
                      placeholder="Rótulo da etapa (opcional)"
                      aria-label={`Rótulo da etapa ${itemIndex + 1} do estágio ${stageIndex + 1}`}
                      className={`${INPUT_CLASS} min-w-40 flex-1 py-1 text-xs`}
                    />

                    <select
                      value={item.agentId}
                      onChange={(event) => setAgent(stageIndex, item.stepKey, event.target.value)}
                      aria-label={`Agente da etapa ${itemIndex + 1} do estágio ${stageIndex + 1}`}
                      className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                    >
                      {!agents.some((agent) => agent.id === item.agentId) && item.agentId !== "" && (
                        <option value={item.agentId}>{item.agentId} (não encontrado)</option>
                      )}
                      {agents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.name}
                        </option>
                      ))}
                    </select>

                    <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
                      <input
                        type="checkbox"
                        checked={item.requiresApproval}
                        onChange={() => toggleGate(stageIndex, item.stepKey)}
                        className="h-3.5 w-3.5 accent-amber-400"
                      />
                      exige aprovação
                    </label>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => moveByButton(stageIndex, itemIndex, -1)}
                        disabled={saving || stageIndex === 0}
                        aria-label="Mover etapa para o estágio anterior"
                        className="rounded border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-200 disabled:opacity-30"
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        onClick={() => moveByButton(stageIndex, itemIndex, 1)}
                        disabled={saving}
                        aria-label="Mover etapa para o próximo estágio"
                        className="rounded border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-200 disabled:opacity-30"
                      >
                        →
                      </button>
                      <button
                        type="button"
                        onClick={() => removeItem(stageIndex, item.stepKey)}
                        disabled={saving || totalItems <= 1}
                        aria-label="Remover etapa"
                        className="rounded border border-slate-700 px-1.5 py-0.5 text-slate-500 transition-colors hover:border-rose-400/40 hover:text-rose-300 disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>

      <p className="text-[11px] leading-relaxed text-slate-500">
        Estágios rodam em sequência; etapas do mesmo estágio rodam em paralelo. Etapas
        com “exige aprovação” param o fluxo até sua decisão. Arraste pela alça ou use
        ←/→ para reposicionar. Salvar cria uma nova versão — demandas em andamento
        mantêm o fluxo original.
      </p>

      {/* Histórico de versões (somente leitura) */}
      {versions.data && versions.data.length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
            Versões salvas
          </p>
          <ul className="mt-2 space-y-1">
            {versions.data.map((version) => (
              <li key={version.id} className="flex items-center gap-2 text-[11px] text-slate-400">
                {version.isDefault && (
                  <Badge tone="accent" dot>
                    atual
                  </Badge>
                )}
                <span className={version.isDefault ? "text-slate-200" : undefined}>
                  {version.name}
                </span>
                <span className="text-slate-600">
                  {version.steps.length} etapas · {new Date(version.updatedAt).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {versions.error && (
        <Alert tone="danger">histórico de versões indisponível: {versions.error}</Alert>
      )}
    </div>
  );
}
