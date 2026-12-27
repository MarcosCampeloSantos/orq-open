import test from "node:test";
import assert from "node:assert/strict";
import {
  RECOMMENDED_WORKFLOW_STEPS,
  generateStepKey,
  stagesToSteps,
  stepsToStages,
  type WorkflowStep,
} from "@orq-open/shared";

// Helpers puros de estágios (editor visual): layering do DAG, achata-regenera
// e chaves únicas. Mesmo shape do seed: produto -> tech-lead -> [back-end,
// front-end] -> qa -> devops.
const SEED_STEPS: WorkflowStep[] = [
  { stepKey: "produto", agentId: "produto", dependsOn: [], requiresApproval: false },
  { stepKey: "tech-lead", agentId: "tech-lead", dependsOn: ["produto"], requiresApproval: false },
  { stepKey: "back-end", agentId: "back-end", dependsOn: ["tech-lead"], requiresApproval: true },
  { stepKey: "front-end", agentId: "front-end", dependsOn: ["tech-lead"], requiresApproval: true },
  {
    stepKey: "qa",
    agentId: "qa",
    dependsOn: ["back-end", "front-end"],
    requiresApproval: false,
  },
  { stepKey: "devops", agentId: "devops", dependsOn: ["qa"], requiresApproval: true },
];

test("stepsToStages: paralelos no mesmo estágio, ordenação por profundidade", () => {
  const stages = stepsToStages(SEED_STEPS);
  assert.deepEqual(
    stages.map((stage) => stage.items.map((item) => item.stepKey)),
    [["produto"], ["tech-lead"], ["back-end", "front-end"], ["qa"], ["devops"]],
  );
  assert.deepEqual(stages.map((stage) => stage.index), [0, 1, 2, 3, 4]);
});

test("stepsToStages preserva label e gate de cada step", () => {
  const stages = stepsToStages(SEED_STEPS);
  const gate = stages[2]?.items.find((item) => item.stepKey === "back-end");
  assert.equal(gate?.requiresApproval, true);
  const semLabel = stages[0]?.items[0];
  assert.equal(semLabel?.label, undefined);
});

test("round-trip: stagesToSteps(stepsToStages(seed)) preserva dependsOn original", () => {
  assert.deepEqual(stagesToSteps(stepsToStages(SEED_STEPS)), SEED_STEPS);
});

test("stagesToSteps: dependsOn = todos os keys do estágio anterior", () => {
  const stages = stepsToStages(SEED_STEPS);
  const steps = stagesToSteps(stages);
  const qa = steps.find((step) => step.stepKey === "qa");
  assert.deepEqual(qa?.dependsOn, ["back-end", "front-end"]);
  const primeiro = steps[0];
  assert.deepEqual(primeiro?.dependsOn, []);
});

test("preset recomendado: 8 steps em 7 estágios", () => {
  assert.equal(RECOMMENDED_WORKFLOW_STEPS.length, 8);
  const stages = stepsToStages(RECOMMENDED_WORKFLOW_STEPS);
  assert.equal(stages.length, 7);
  // Estágio com parallelismo: back-end + front-end.
  const paralelo = stages.find((stage) => stage.items.length === 2);
  assert.deepEqual(
    paralelo?.items.map((item) => item.stepKey).sort(),
    ["back-end", "front-end"],
  );
});

test("preset recomendado: gates na 3ª e 7ª etapas (1-based)", () => {
  const gates = RECOMMENDED_WORKFLOW_STEPS.filter((step) => step.requiresApproval);
  assert.equal(gates.length, 2);
  const terceiro = RECOMMENDED_WORKFLOW_STEPS[2];
  const setimo = RECOMMENDED_WORKFLOW_STEPS[6];
  assert.equal(terceiro?.stepKey, "devops");
  assert.equal(terceiro?.agentId, "devops");
  assert.equal(terceiro?.label, "Criar branch");
  assert.equal(setimo?.stepKey, "devops-2");
  assert.equal(setimo?.agentId, "devops");
  assert.equal(setimo?.label, "Commit e push");
});

test("preset recomendado: round-trip preserva steps", () => {
  assert.deepEqual(
    stagesToSteps(stepsToStages(RECOMMENDED_WORKFLOW_STEPS)),
    RECOMMENDED_WORKFLOW_STEPS,
  );
});

test("generateStepKey: base única e sufixos -2, -3…", () => {
  assert.equal(generateStepKey("devops", []), "devops");
  assert.equal(generateStepKey("devops", ["devops"]), "devops-2");
  assert.equal(generateStepKey("devops", ["devops", "devops-2"]), "devops-3");
  assert.equal(generateStepKey("", ["step"]), "step-2");
});
