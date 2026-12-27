import test from "node:test";
import assert from "node:assert/strict";
import type { WorkflowStep } from "@orq-open/shared";
import { validateWorkflowSteps } from "./workflowValidation.js";

// Validação estrutural de steps antes de persistir uma versão de workflow.
// Agentes válidos do cenário: os 6 do seed.
const AGENTS = ["produto", "tech-lead", "back-end", "front-end", "qa", "devops"];

function step(overrides: Partial<WorkflowStep> & { stepKey: string }): WorkflowStep {
  return {
    agentId: "produto",
    dependsOn: [],
    requiresApproval: false,
    ...overrides,
  };
}

test("fluxo linear válido: nenhum issue", () => {
  const steps: WorkflowStep[] = [
    step({ stepKey: "a", agentId: "produto" }),
    step({ stepKey: "b", agentId: "tech-lead", dependsOn: ["a"] }),
    step({ stepKey: "c", agentId: "qa", dependsOn: ["b"], requiresApproval: true }),
  ];
  assert.deepEqual(validateWorkflowSteps(steps, AGENTS), []);
});

test("lista vazia passa na validação estrutural (contagem fica no schema)", () => {
  assert.deepEqual(validateWorkflowSteps([], AGENTS), []);
});

test("agente inexistente é reportado", () => {
  const issues = validateWorkflowSteps([step({ stepKey: "a", agentId: "fantasma" })], AGENTS);
  assert.equal(issues.length, 1);
  assert.match(issues[0]?.message ?? "", /fantasma/);
  assert.equal(issues[0]?.stepKey, "a");
});

test("chave de etapa duplicada é reportada", () => {
  const issues = validateWorkflowSteps(
    [step({ stepKey: "a", agentId: "produto" }), step({ stepKey: "a", agentId: "qa" })],
    AGENTS,
  );
  assert.equal(issues.length, 1);
  assert.match(issues[0]?.message ?? "", /duplicada/);
});

test("dependência de etapa inexistente é reportada", () => {
  const issues = validateWorkflowSteps(
    [step({ stepKey: "a", agentId: "produto", dependsOn: ["nao-existe"] })],
    AGENTS,
  );
  assert.equal(issues.length, 1);
  assert.match(issues[0]?.message ?? "", /inexistente/);
});

test("auto-dependência é reportada", () => {
  const issues = validateWorkflowSteps(
    [step({ stepKey: "a", agentId: "produto", dependsOn: ["a"] })],
    AGENTS,
  );
  assert.equal(issues.length, 1);
  assert.match(issues[0]?.message ?? "", /si mesma/);
});

test("ciclo direto (a -> b -> a) é reportado", () => {
  const issues = validateWorkflowSteps(
    [
      step({ stepKey: "a", agentId: "produto", dependsOn: ["b"] }),
      step({ stepKey: "b", agentId: "qa", dependsOn: ["a"] }),
    ],
    AGENTS,
  );
  assert.ok(issues.some((issue) => /ciclo/.test(issue.message)));
});

test("ciclo longo (a -> b -> c -> a) é reportado uma única vez", () => {
  const issues = validateWorkflowSteps(
    [
      step({ stepKey: "a", agentId: "produto", dependsOn: ["c"] }),
      step({ stepKey: "b", agentId: "qa", dependsOn: ["a"] }),
      step({ stepKey: "c", agentId: "devops", dependsOn: ["b"] }),
    ],
    AGENTS,
  );
  const cycles = issues.filter((issue) => /ciclo/.test(issue.message));
  assert.equal(cycles.length, 1);
});

test("losango (a -> [b, c] -> d) não é ciclo", () => {
  const steps: WorkflowStep[] = [
    step({ stepKey: "a", agentId: "produto" }),
    step({ stepKey: "b", agentId: "back-end", dependsOn: ["a"] }),
    step({ stepKey: "c", agentId: "front-end", dependsOn: ["a"] }),
    step({ stepKey: "d", agentId: "qa", dependsOn: ["b", "c"] }),
  ];
  assert.deepEqual(validateWorkflowSteps(steps, AGENTS), []);
});
