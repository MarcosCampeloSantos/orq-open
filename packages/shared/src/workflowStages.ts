import type { WorkflowStep } from "./workflow.js";

// Estágios visuais do editor de workflow (helpers PUROS — sem DOM, sem node;
// usados pelo web e testáveis no servidor):
// - um workflow é exibido como estágios ordenados; steps no MESMO estágio
//   rodam em paralelo; um step depende de TODOS os steps do estágio anterior;
// - stepsToStages agrupa por profundidade de dependência (layering do DAG);
// - stagesToSteps achata de volta regenerando dependsOn a partir da adjacência
//   de estágios (modelo em que o editor opera);
// - generateStepKey cria chaves únicas (base, base-2, base-3, …).

export type WorkflowStageItem = {
  stepKey: string;
  label?: string;
  agentId: string;
  requiresApproval: boolean;
};

export type WorkflowStage = {
  index: number;
  items: WorkflowStageItem[];
};

// Camada de cada step = 1 + maior camada dos dependencies (no-dependencies = 0).
// Ciclo defensively retorna camada 0 (a validação estrutural rejeita ciclos
// antes de persistir; aqui só garantimos que o helper nunca entra em loop).
export function stepsToStages(steps: WorkflowStep[]): WorkflowStage[] {
  const byKey = new Map(steps.map((step) => [step.stepKey, step]));
  const layerOf = new Map<string, number>();

  const depth = (key: string, visiting: Set<string>): number => {
    const cached = layerOf.get(key);
    if (cached !== undefined) return cached;
    const step = byKey.get(key);
    if (!step || visiting.has(key)) return 0;
    visiting.add(key);
    let value = 0;
    for (const dep of step.dependsOn) {
      value = Math.max(value, depth(dep, visiting) + 1);
    }
    visiting.delete(key);
    layerOf.set(key, value);
    return value;
  };

  const stages: WorkflowStage[] = [];
  for (const step of steps) {
    const index = depth(step.stepKey, new Set());
    while (stages.length <= index) {
      stages.push({ index: stages.length, items: [] });
    }
    stages[index]?.items.push({
      stepKey: step.stepKey,
      label: step.label,
      agentId: step.agentId,
      requiresApproval: step.requiresApproval,
    });
  }
  return stages;
}

// Achata estágios de volta em steps: dependsOn de um step = todos os stepKeys
// do estágio anterior (estágio 0 depende de nada). Labels vazias viram
// ausentes (o schema trata label como opcional).
export function stagesToSteps(stages: WorkflowStage[]): WorkflowStep[] {
  const steps: WorkflowStep[] = [];
  stages.forEach((stage, index) => {
    const previousKeys =
      index > 0 ? (stages[index - 1]?.items ?? []).map((item) => item.stepKey) : [];
    for (const item of stage.items) {
      steps.push({
        stepKey: item.stepKey,
        ...(item.label !== undefined && item.label !== "" ? { label: item.label } : {}),
        agentId: item.agentId,
        dependsOn: [...previousKeys],
        requiresApproval: item.requiresApproval,
      });
    }
  });
  return steps;
}

// Chave de etapa única: "back-end"; se já existir, "back-end-2", "back-end-3"…
export function generateStepKey(agentId: string, existingKeys: string[]): string {
  const base = agentId.trim() === "" ? "step" : agentId.trim();
  if (!existingKeys.includes(base)) return base;
  let suffix = 2;
  while (existingKeys.includes(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

// Fluxo recomendado (preset do editor e da aplicação inicial): 8 steps em
// 7 estágios — back-end/front-end em paralelo — com 2 gates de aprovação
// humana: criar branch (antes de implementar) e commit e push (antes de
// fechar). Os agents referenciam os 6 agentes padrão do seed.
export const RECOMMENDED_WORKFLOW_STEPS: WorkflowStep[] = [
  {
    stepKey: "produto",
    label: "Entender a demanda",
    agentId: "produto",
    dependsOn: [],
    requiresApproval: false,
  },
  {
    stepKey: "tech-lead",
    label: "Dividir e planejar",
    agentId: "tech-lead",
    dependsOn: ["produto"],
    requiresApproval: false,
  },
  {
    stepKey: "devops",
    label: "Criar branch",
    agentId: "devops",
    dependsOn: ["tech-lead"],
    requiresApproval: true,
  },
  {
    stepKey: "back-end",
    label: "Implementar back-end",
    agentId: "back-end",
    dependsOn: ["devops"],
    requiresApproval: false,
  },
  {
    stepKey: "front-end",
    label: "Implementar front-end",
    agentId: "front-end",
    dependsOn: ["devops"],
    requiresApproval: false,
  },
  {
    stepKey: "qa",
    label: "Testar e validar",
    agentId: "qa",
    dependsOn: ["back-end", "front-end"],
    requiresApproval: false,
  },
  {
    stepKey: "devops-2",
    label: "Commit e push",
    agentId: "devops",
    dependsOn: ["qa"],
    requiresApproval: true,
  },
  {
    stepKey: "produto-2",
    label: "Fechar a demanda",
    agentId: "produto",
    dependsOn: ["devops-2"],
    requiresApproval: false,
  },
];
