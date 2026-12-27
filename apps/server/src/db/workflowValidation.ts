import type { WorkflowStep } from "@orq-open/shared";

// Validação estrutural dos steps de um workflow ANTES de persistir uma nova
// versão do fluxo padrão: agentes existentes, chaves únicas, dependências
// apontando para steps existentes e ausência de ciclos. Limites de tamanho
// (1–30 steps, label ≤ 60) já ficam no schema Zod (saveWorkflowInputSchema).

export type WorkflowValidationIssue = {
  stepKey?: string;
  message: string;
};

export function validateWorkflowSteps(
  steps: WorkflowStep[],
  validAgentIds: string[],
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const agents = new Set(validAgentIds);
  const keys = new Set<string>();

  for (const step of steps) {
    if (!agents.has(step.agentId)) {
      issues.push({ stepKey: step.stepKey, message: `agente '${step.agentId}' não existe` });
    }
    if (keys.has(step.stepKey)) {
      issues.push({ stepKey: step.stepKey, message: "chave de etapa duplicada" });
    }
    keys.add(step.stepKey);
  }

  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!keys.has(dep)) {
        issues.push({
          stepKey: step.stepKey,
          message: `depende de etapa inexistente '${dep}'`,
        });
      } else if (dep === step.stepKey) {
        issues.push({ stepKey: step.stepKey, message: "não pode depender de si mesma" });
      }
    }
  }

  // Ciclo: DFS com marcação (em visita / concluído). Deps inexistentes já
  // foram reportadas acima e não participam do grafo; auto-dependência também
  // (mensagem específica) — caso contrário seria contada como ciclo também.
  const state = new Map<string, "visiting" | "done">();
  const visitsInCycle = (key: string): boolean => {
    const mark = state.get(key);
    if (mark === "done") return false;
    if (mark === "visiting") return true;
    state.set(key, "visiting");
    const step = steps.find((candidate) => candidate.stepKey === key);
    for (const dep of step?.dependsOn ?? []) {
      if (dep === key) continue;
      if (visitsInCycle(dep)) return true;
    }
    state.set(key, "done");
    return false;
  };
  for (const step of steps) {
    if (!state.has(step.stepKey) && visitsInCycle(step.stepKey)) {
      issues.push({ stepKey: step.stepKey, message: "ciclo de dependências detectado" });
      break;
    }
  }

  return issues;
}
