import { Fragment, useEffect, useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { toast } from "sonner";
import { ChevronLeft, ChevronRight, GripVertical, Plus, Shield, X } from "lucide-react";
import type { AgentConfig } from "@orq-open/shared";
import {
  RECOMMENDED_WORKFLOW_STEPS,
  generateStepKey,
  stagesToSteps,
  stepsToStages,
  type Workflow,
  type WorkflowStage,
  type WorkflowStageItem,
  type WorkflowStep,
} from "@orq-open/shared";
import { getJson } from "../api";
import { useApi } from "../hooks";
import { useOrqStore } from "../store/useOrqStore";
import { Alert, Badge, Spinner } from "./ui";
import { BTN_GHOST, INPUT_CLASS } from "./models/shared";

// Editor visual do GUIA DE FLUXO DO TECH LEAD (Seção 3 de Configurações):
// banda horizontal de colunas estreitas (Etapa 1, 2, …) ligadas por "→";
// agentes na MESMA coluna rodam em paralelo; uma coluna depende de todas as
// anteriores (helpers puros do shared: stepsToStages/stagesToSteps).
// - dnd-kit: soltar um chip sobre outra coluna = paralelo; sobre a zona entre
//   colunas (ou no fim) = nova etapa sequencial; ←/→ no foco/seleção movem
//   entre colunas (KeyboardSensor + ativação por Space/Enter);
// - clique no chip seleciona -> barra compacta abaixo da banda (objetivo curto
//   ≤60 + "Pedir aprovação antes"); o chip mostra escudo quando pede aprovação;
// - salvar cria uma NOVA versão via PUT /api/workflows/default (versões antigas
//   preservadas — demandas em andamento mantêm o snapshot).
// Linguagem 100% livre de termos internos do motor.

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

function cloneStages(stages: WorkflowStage[]): WorkflowStage[] {
  return stages.map((stage) => ({ ...stage, items: [...stage.items] }));
}

// Colisão: chip (alvo mais específico — reordena/move para a coluna do chip) >
// coluna da etapa (padding — move para o fim da coluna) > zona entre colunas
// (nova etapa sequencial). pointerWithin com ponteiro; closestCorners no teclado.
const guideCollision: CollisionDetection = (args) => {
  const collisions = args.pointerCoordinates ? pointerWithin(args) : closestCorners(args);
  const isZone = (id: unknown) => {
    const text = String(id);
    return text.startsWith("stage:") || text.startsWith("gap:");
  };
  const chip = collisions.find((collision) => !isZone(collision.id));
  if (chip) return [chip];
  const stage = collisions.find(
    (collision) => isZone(collision.id) && String(collision.id).startsWith("stage:"),
  );
  if (stage) return [stage];
  const gap = collisions.find((collision) => String(collision.id).startsWith("gap:"));
  return gap ? [gap] : [];
};

// ---------------------------------------------------------------- chip (corpo)

// Corpo visual do chip — compartilhado entre o chip sortable e o DragOverlay.
function ChipCore({ item, agentName }: { item: WorkflowStageItem; agentName: string }) {
  return (
    <>
      <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-slate-600" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-slate-200">
        {agentName}
      </span>
      {item.requiresApproval && (
        <Shield
          className="h-3 w-3 shrink-0 text-amber-300/90"
          aria-label="Pedir aprovação antes de rodar"
        />
      )}
    </>
  );
}

type MoveStageFn = (stageIndex: number, itemIndex: number, direction: -1 | 1) => void;

// Chip sortable: arrastável (alça = o próprio chip), clicável (seleciona) e
// navegável por teclado (←/→ movem entre colunas; Space/Enter ativam o drag do
// dnd-kit — o handler mescla as duas coisas). Controles (←/→/×) discretos:
// aparecem em hover/foco/seleção.
function SortableGuideChip({
  item,
  stageIndex,
  itemIndex,
  agents,
  selectedKey,
  canRemove,
  onSelect,
  onRemove,
  onMoveStage,
}: {
  item: WorkflowStageItem;
  stageIndex: number;
  itemIndex: number;
  agents: AgentConfig[];
  selectedKey: string | null;
  canRemove: boolean;
  onSelect: (stepKey: string) => void;
  onRemove: (stepKey: string) => void;
  onMoveStage: MoveStageFn;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.stepKey,
  });
  const selected = selectedKey === item.stepKey;
  const agentName =
    agents.find((agent) => agent.id === item.agentId)?.name ?? (item.agentId || "agente");

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.35 : undefined,
      }}
      {...attributes}
      {...listeners}
      onClick={() => onSelect(item.stepKey)}
      onKeyDown={(event) => {
        if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !isDragging) {
          event.preventDefault();
          onMoveStage(stageIndex, itemIndex, event.key === "ArrowLeft" ? -1 : 1);
          return;
        }
        // Space/Enter seguem para o ativador do dnd-kit (drag pelo teclado).
        listeners?.onKeyDown?.(event);
      }}
      title="Clique para editar · arraste para reposicionar"
      className={`group flex cursor-grab select-none items-center gap-1.5 rounded-md border px-2 py-1.5 transition-colors active:cursor-grabbing ${
        selected
          ? "border-indigo-400/50 bg-indigo-400/10"
          : "border-slate-700/60 bg-slate-900 hover:border-slate-600"
      }`}
    >
      <ChipCore item={item} agentName={agentName} />
      <span
        className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
          selected
            ? "opacity-100"
            : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onMoveStage(stageIndex, itemIndex, -1);
          }}
          onPointerDown={(event) => event.stopPropagation()}
          disabled={stageIndex === 0}
          title="Mover para a coluna anterior"
          aria-label="Mover para a coluna anterior"
          className="rounded p-0.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-slate-200 disabled:opacity-30"
        >
          <ChevronLeft className="h-3 w-3" aria-hidden />
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onMoveStage(stageIndex, itemIndex, 1);
          }}
          onPointerDown={(event) => event.stopPropagation()}
          title="Mover para a próxima coluna"
          aria-label="Mover para a próxima coluna"
          className="rounded p-0.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-slate-200"
        >
          <ChevronRight className="h-3 w-3" aria-hidden />
        </button>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onRemove(item.stepKey);
          }}
          onPointerDown={(event) => event.stopPropagation()}
          disabled={!canRemove}
          title="Remover da etapa"
          aria-label="Remover da etapa"
          className="rounded p-0.5 text-slate-500 transition-colors hover:bg-rose-400/10 hover:text-rose-300 disabled:opacity-30"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      </span>
    </div>
  );
}

// ------------------------------------------------------------- zona de soltura

// Zona fina entre colunas (ou no fim): soltar aqui cria uma NOVA etapa
// sequencial. Sutil "→" quando ociosa; vira alvo destacável durante o drag.
function GapZone({ index, dragActive }: { index: number; dragActive: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: `gap:${index}` });
  return (
    <div
      ref={setNodeRef}
      aria-hidden
      className={`flex w-7 shrink-0 select-none items-center justify-center rounded-md text-sm transition-colors ${
        isOver
          ? "bg-indigo-400/10 text-indigo-300"
          : dragActive
            ? "border border-dashed border-slate-700 text-slate-600"
            : "text-slate-700"
      }`}
    >
      {isOver ? <Plus className="h-4 w-4" /> : "→"}
    </div>
  );
}

// ------------------------------------------------------------ coluna (estágio)

// Coluna estreita da banda: cabeçalho "Etapa N" (+ contagem de paralelo),
// chips empilhados (SortableContext) e destaque ao receber um drag.
function StageColumn({
  stage,
  stageIndex,
  agents,
  selectedKey,
  canRemove,
  onSelect,
  onRemove,
  onMoveStage,
}: {
  stage: WorkflowStage;
  stageIndex: number;
  agents: AgentConfig[];
  selectedKey: string | null;
  canRemove: boolean;
  onSelect: (stepKey: string) => void;
  onRemove: (stepKey: string) => void;
  onMoveStage: MoveStageFn;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `stage:${stage.index}` });
  return (
    <div
      ref={setNodeRef}
      className={`flex min-h-24 w-44 shrink-0 flex-col rounded-lg border p-2 transition-colors ${
        isOver ? "border-indigo-400/60 bg-indigo-400/5" : "border-slate-800 bg-slate-950/60"
      }`}
    >
      <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
        Etapa {stageIndex + 1}
        {stage.items.length > 1 && (
          <span className="ml-1.5 normal-case tracking-normal text-slate-600">
            {stage.items.length} em paralelo
          </span>
        )}
      </p>
      <SortableContext
        items={stage.items.map((item) => item.stepKey)}
        strategy={verticalListSortingStrategy}
      >
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {stage.items.map((item, itemIndex) => (
            <li key={item.stepKey}>
              <SortableGuideChip
                item={item}
                stageIndex={stageIndex}
                itemIndex={itemIndex}
                agents={agents}
                selectedKey={selectedKey}
                canRemove={canRemove}
                onSelect={onSelect}
                onRemove={onRemove}
                onMoveStage={onMoveStage}
              />
            </li>
          ))}
        </ul>
      </SortableContext>
      {stage.items.length === 0 && (
        <p className="mt-1.5 text-[10px] text-slate-600">solte um agente aqui</p>
      )}
    </div>
  );
}

// -------------------------------------------------------------------- editor

export function WorkflowEditor() {
  const snapshot = useOrqStore((s) => s.snapshot);
  const hydrate = useOrqStore((s) => s.hydrate);
  const defaultWorkflow = snapshot?.workflows.find((wf) => wf.isDefault);
  const agents = snapshot?.agents ?? [];

  // Histórico de versões (somente leitura; atualizado após salvar).
  const versions = useApi(() => getJson<Workflow[]>("/api/workflows"));

  // --- rascunho editável ---
  const [stages, setStages] = useState<WorkflowStage[] | null>(null);
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [activeItem, setActiveItem] = useState<WorkflowStageItem | null>(null);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);

  // Hidrata o rascunho a cada NOVA versão padrão (id mudou); edições não
  // salvas da versão atual são preservadas (mesmo id).
  useEffect(() => {
    if (!defaultWorkflow || loadedId === defaultWorkflow.id) return;
    setStages(stepsToStages(defaultWorkflow.steps));
    setLoadedId(defaultWorkflow.id);
    setSaveErrors([]);
    setSelectedKey(null);
  }, [defaultWorkflow, loadedId]);

  const draftSteps = useMemo(() => (stages ? stagesToSteps(stages) : []), [stages]);
  const totalItems = stages?.reduce((sum, stage) => sum + stage.items.length, 0) ?? 0;
  const dirty =
    defaultWorkflow !== undefined &&
    stages !== null &&
    !stepsEqual(draftSteps, defaultWorkflow.steps);

  const selectedItem = useMemo(() => {
    if (!stages || !selectedKey) return null;
    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index];
      if (!stage) continue;
      const item = stage.items.find((candidate) => candidate.stepKey === selectedKey);
      if (item) return { stageIndex: index, item };
    }
    return null;
  }, [stages, selectedKey]);

  const agentNameFor = (agentId: string): string =>
    agents.find((agent) => agent.id === agentId)?.name ?? (agentId || "agente");

  // --- mutações do rascunho ---
  const updateStages = (mutate: (draft: WorkflowStage[]) => void): void => {
    setStages((current) => {
      if (!current) return current;
      const draft = cloneStages(current);
      mutate(draft);
      return draft;
    });
  };

  const allKeys = (): string[] =>
    (stages ?? []).flatMap((stage) => stage.items.map((item) => item.stepKey));

  const newItem = (agentId: string): WorkflowStageItem => ({
    agentId,
    label: "",
    requiresApproval: false,
    stepKey: generateStepKey(agentId, allKeys()),
  });

  // Remove estágios vazios (mantendo ao menos um) e renumera.
  const compactStages = (draft: WorkflowStage[]): WorkflowStage[] => {
    const kept = draft.filter((stage) => stage.items.length > 0);
    return renumber(kept.length > 0 ? kept : draft.slice(0, 1));
  };

  const addStage = (): void => {
    const item = newItem(agents[0]?.id ?? "");
    updateStages((draft) => {
      draft.push({ index: draft.length, items: [item] });
    });
    setSelectedKey(item.stepKey);
  };

  // "+ Agente": novo chip na coluna selecionada (ou na última, sem seleção).
  const addAgentChip = (agentId: string): void => {
    const item = newItem(agentId);
    updateStages((draft) => {
      const fromIndex = selectedKey
        ? draft.findIndex((stage) => stage.items.some((i) => i.stepKey === selectedKey))
        : -1;
      const target = draft[fromIndex >= 0 ? fromIndex : draft.length - 1];
      target?.items.push(item);
    });
    setSelectedKey(item.stepKey);
  };

  const removeItem = (stepKey: string): void => {
    if (totalItems <= 1) return;
    updateStages((draft) => {
      for (const stage of draft) {
        stage.items = stage.items.filter((item) => item.stepKey !== stepKey);
      }
      const next = compactStages(draft);
      draft.length = 0;
      draft.push(...next);
    });
    if (selectedKey === stepKey) setSelectedKey(null);
  };

  const setLabel = (stepKey: string, label: string): void => {
    updateStages((draft) => {
      for (const stage of draft) {
        const item = stage.items.find((candidate) => candidate.stepKey === stepKey);
        if (item) item.label = label.slice(0, 60);
      }
    });
  };

  const toggleGate = (stepKey: string): void => {
    updateStages((draft) => {
      for (const stage of draft) {
        const item = stage.items.find((candidate) => candidate.stepKey === stepKey);
        if (item) item.requiresApproval = !item.requiresApproval;
      }
    });
  };

  // Move um chip para (toStage, toIndex); origem esvaziada é removida.
  const moveItemTo = (stepKey: string, toStage: number, toIndex: number): void => {
    updateStages((draft) => {
      const fromIndex = draft.findIndex((stage) =>
        stage.items.some((item) => item.stepKey === stepKey),
      );
      const from = fromIndex >= 0 ? draft[fromIndex] : undefined;
      const target = draft[toStage];
      if (!from || !target || fromIndex === toStage) return;
      const itemIndex = from.items.findIndex((item) => item.stepKey === stepKey);
      const [item] = from.items.splice(itemIndex, 1);
      if (!item) return;
      // Cross-stage: o índice alvo é direto (a remoção saiu de OUTRO array).
      const insertAt = Math.max(0, Math.min(toIndex, target.items.length));
      target.items.splice(insertAt, 0, item);
      const next = compactStages(draft);
      draft.length = 0;
      draft.push(...next);
    });
  };

  // Soltar sobre a coluna (padding, fora de um chip): vai para o fim da coluna.
  const appendToStage = (stepKey: string, toStage: number): void => {
    updateStages((draft) => {
      const fromIndex = draft.findIndex((stage) =>
        stage.items.some((item) => item.stepKey === stepKey),
      );
      const from = fromIndex >= 0 ? draft[fromIndex] : undefined;
      const target = draft[toStage];
      if (!from || !target || fromIndex === toStage) return;
      const itemIndex = from.items.findIndex((item) => item.stepKey === stepKey);
      const [item] = from.items.splice(itemIndex, 1);
      if (!item) return;
      target.items.push(item);
      const next = compactStages(draft);
      draft.length = 0;
      draft.push(...next);
    });
  };

  // Soltar sobre a zona entre colunas/fim: nova etapa sequencial com o chip.
  // gapIndex k = posição antes da coluna original k (ou no fim, k = n); após
  // remover a origem, o índice encolhe um quando a origem vinha antes do gap.
  const insertAsNewStage = (stepKey: string, gapIndex: number): void => {
    updateStages((draft) => {
      const fromIndex = draft.findIndex((stage) =>
        stage.items.some((item) => item.stepKey === stepKey),
      );
      const from = fromIndex >= 0 ? draft[fromIndex] : undefined;
      if (!from) return;
      const itemIndex = from.items.findIndex((item) => item.stepKey === stepKey);
      const [item] = from.items.splice(itemIndex, 1);
      if (!item) return;
      const insertAt = Math.max(
        0,
        Math.min(gapIndex > fromIndex ? gapIndex - 1 : gapIndex, draft.length),
      );
      draft.splice(insertAt, 0, { index: 0, items: [item] });
      const next = compactStages(draft);
      draft.length = 0;
      draft.push(...next);
    });
  };

  // Após um drag concluído sobre chip/chips: limpa colunas vazias.
  const cleanupEmptyStages = (): void => {
    setStages((current) => {
      if (!current) return current;
      const kept = current.filter((stage) => stage.items.length > 0);
      if (kept.length === current.length) return current;
      return renumber(kept.length > 0 ? kept : current.slice(0, 1));
    });
  };

  // Botões/setas ←/→: movem entre colunas (→ na última cria nova coluna no fim).
  const moveByButton = (stageIndex: number, itemIndex: number, direction: -1 | 1): void => {
    if (!stages) return;
    const stepKey = stages[stageIndex]?.items[itemIndex]?.stepKey;
    if (!stepKey) return;
    if (direction === -1) {
      if (stageIndex === 0) return;
      moveItemTo(stepKey, stageIndex - 1, itemIndex);
      return;
    }
    if (stageIndex === stages.length - 1) {
      updateStages((draft) => {
        draft.push({ index: draft.length, items: [] });
      });
      moveItemTo(stepKey, stageIndex + 1, 0);
      return;
    }
    moveItemTo(stepKey, stageIndex + 1, itemIndex);
  };

  const loadRecommended = (): void => {
    setStages(stepsToStages(RECOMMENDED_WORKFLOW_STEPS));
    setSaveErrors([]);
    setSelectedKey(null);
  };

  const discard = (): void => {
    if (!defaultWorkflow) return;
    setStages(stepsToStages(defaultWorkflow.steps));
    setSaveErrors([]);
    setSelectedKey(null);
  };

  // --- dnd-kit ---
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function handleDragStart(event: DragStartEvent): void {
    const id = String(event.active.id);
    const item =
      stages?.flatMap((stage) => stage.items).find((candidate) => candidate.stepKey === id) ??
      null;
    setActiveItem(item);
  }

  // Move ao vivo durante o drag: sobre chip da MESMA coluna reordena (arrayMove);
  // sobre chip de OUTRA coluna move para a posição do chip alvo. Zonas (stage:/
  // gap:) são resolvidas no dragEnd.
  function handleDragOver(event: DragOverEvent): void {
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    if (overId.startsWith("stage:") || overId.startsWith("gap:")) return;
    setStages((current) => {
      if (!current) return current;
      const fromIndex = current.findIndex((stage) =>
        stage.items.some((item) => item.stepKey === activeId),
      );
      const toIndex = current.findIndex((stage) =>
        stage.items.some((item) => item.stepKey === overId),
      );
      if (fromIndex < 0 || toIndex < 0) return current;
      const draft = cloneStages(current);
      const from = draft[fromIndex];
      const to = draft[toIndex];
      if (!from || !to) return current;
      if (fromIndex === toIndex) {
        const items = from.items;
        const oldIndex = items.findIndex((item) => item.stepKey === activeId);
        const newIndex = items.findIndex((item) => item.stepKey === overId);
        if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return current;
        from.items = arrayMove(items, oldIndex, newIndex);
        return draft;
      }
      const oldIndex = from.items.findIndex((item) => item.stepKey === activeId);
      if (oldIndex < 0) return current;
      const [item] = from.items.splice(oldIndex, 1);
      if (!item) return current;
      const insertAt = to.items.findIndex((candidate) => candidate.stepKey === overId);
      to.items.splice(insertAt < 0 ? to.items.length : insertAt, 0, item);
      return draft;
    });
  }

  function handleDragEnd(event: DragEndEvent): void {
    const { active, over } = event;
    setActiveItem(null);
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    if (overId.startsWith("gap:")) {
      insertAsNewStage(activeId, Number(overId.slice(4)));
      return;
    }
    if (overId.startsWith("stage:")) {
      appendToStage(activeId, Number(overId.slice(6)));
      return;
    }
    // Sobre chip: o move já foi aplicado ao vivo — só limpa colunas vazias.
    cleanupEmptyStages();
  }

  // --- salvar (PUT local para extrair os issues do 400) ---
  const save = async (): Promise<void> => {
    if (!stages || !defaultWorkflow || saving) return;
    setSaving(true);
    setSaveErrors([]);
    try {
      // Nome preservado: o guia continua com o nome da versão padrão atual.
      const payload = { name: defaultWorkflow.name, steps: stagesToSteps(stages) };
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
        toast.error("não foi possível salvar o guia");
        return;
      }
      toast.success("Guia atualizado");
      versions.refresh();
      await hydrate();
    } catch (err) {
      setSaveErrors([err instanceof Error ? err.message : String(err)]);
      toast.error("não foi possível salvar o guia");
    } finally {
      setSaving(false);
    }
  };

  if (!defaultWorkflow || stages === null) {
    return <p className="text-sm text-slate-400">carregando guia…</p>;
  }

  return (
    <div className="space-y-3">
      {/* Banda horizontal de etapas (colunas estreitas ligadas por →) */}
      <DndContext
        sensors={sensors}
        collisionDetection={guideCollision}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragEnd={handleDragEnd}
      >
        <div className="flex items-stretch gap-1 overflow-x-auto pb-1">
          {stages.map((stage, stageIndex) => (
            <Fragment key={stage.index}>
              {stageIndex > 0 && <GapZone index={stageIndex} dragActive={activeItem !== null} />}
              <StageColumn
                stage={stage}
                stageIndex={stageIndex}
                agents={agents}
                selectedKey={selectedKey}
                canRemove={totalItems > 1}
                onSelect={setSelectedKey}
                onRemove={removeItem}
                onMoveStage={moveByButton}
              />
            </Fragment>
          ))}
          <GapZone index={stages.length} dragActive={activeItem !== null} />
        </div>
        <DragOverlay dropAnimation={null}>
          {activeItem && (
            <div className="flex w-40 items-center gap-1.5 rounded-md border border-indigo-400/50 bg-slate-900 px-2 py-1.5 shadow-xl">
              <ChipCore item={activeItem} agentName={agentNameFor(activeItem.agentId)} />
            </div>
          )}
        </DragOverlay>
      </DndContext>

      {/* Barra compacta do chip selecionado (objetivo + aprovação) */}
      {selectedItem && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2">
          <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
            Etapa {selectedItem.stageIndex + 1} ·{" "}
            {agentNameFor(selectedItem.item.agentId)}
          </span>
          <label className="flex min-w-52 flex-1 items-center gap-2 text-[11px] text-slate-400">
            Objetivo curto
            <input
              value={selectedItem.item.label ?? ""}
              maxLength={60}
              onChange={(event) => setLabel(selectedItem.item.stepKey, event.target.value)}
              placeholder="ex.: revisar o escopo"
              aria-label="Objetivo curto da etapa"
              className={`${INPUT_CLASS} py-1 text-xs`}
            />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
            <input
              type="checkbox"
              checked={selectedItem.item.requiresApproval}
              onChange={() => toggleGate(selectedItem.item.stepKey)}
              className="h-3.5 w-3.5 accent-amber-400"
            />
            Pedir aprovação antes
          </label>
        </div>
      )}

      {saveErrors.length > 0 && (
        <Alert tone="danger">
          <ul className="list-disc space-y-0.5 pl-4">
            {saveErrors.map((message, index) => (
              <li key={`${index}-${message}`}>{message}</li>
            ))}
          </ul>
        </Alert>
      )}

      {/* Barra inferior de ações */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={addStage}
          disabled={saving}
          className={`${BTN_GHOST} inline-flex items-center gap-1`}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
          + Etapa
        </button>
        <div className="relative">
          <button
            type="button"
            onClick={() => setAgentPickerOpen((value) => !value)}
            disabled={saving}
            aria-haspopup="listbox"
            aria-expanded={agentPickerOpen}
            className={`${BTN_GHOST} inline-flex items-center gap-1`}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            + Agente
          </button>
          {agentPickerOpen && (
            <>
              <button
                type="button"
                aria-label="fechar seletor de agente"
                tabIndex={-1}
                onClick={() => setAgentPickerOpen(false)}
                className="fixed inset-0 z-10 cursor-default"
              />
              <div
                role="listbox"
                aria-label="Escolher agente"
                tabIndex={-1}
                ref={(node) => node?.focus()}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setAgentPickerOpen(false);
                }}
                className="absolute left-0 top-full z-20 mt-1 w-48 rounded-lg border border-slate-700 bg-slate-900 p-1 shadow-xl"
              >
                {agents.map((agent) => (
                  <button
                    key={agent.id}
                    type="button"
                    role="option"
                    aria-selected={false}
                    onClick={() => {
                      addAgentChip(agent.id);
                      setAgentPickerOpen(false);
                    }}
                    className="flex w-full items-center rounded-md px-2 py-1.5 text-left text-[11px] text-slate-200 hover:bg-slate-800"
                  >
                    {agent.name}
                  </button>
                ))}
                {agents.length === 0 && (
                  <p className="px-2 py-1.5 text-[11px] text-slate-500">nenhum agente cadastrado</p>
                )}
              </div>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={loadRecommended}
          disabled={saving}
          className={BTN_GHOST}
          title="Substitui o rascunho pelo preset de 8 etapas com 2 gates de aprovação"
        >
          Usar recomendado
        </button>
        <button type="button" onClick={discard} disabled={saving || !dirty} className={BTN_GHOST}>
          Descartar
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
            "Salvar guia"
          )}
        </button>
        {dirty && <span className="text-[11px] text-slate-500">Alterações não salvas</span>}
      </div>

      <p className="text-[11px] leading-relaxed text-slate-500">
        Colunas rodam em sequência; agentes na mesma coluna rodam em paralelo. Etapas com
        “Pedir aprovação antes” param o fluxo até a sua decisão. Salvar cria uma nova versão —
        demandas em andamento mantêm o guia original.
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