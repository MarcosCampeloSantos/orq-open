import type { WorkflowStep } from "@orq-open/shared";
import { countTable, queryRun } from "./index.js";

type DefaultAgent = {
  id: string;
  name: string;
  roleTitle: string;
  systemPrompt: string;
  canWriteMemory: boolean;
  deskPosition: { x: number; y: number; z: number };
};

// 2 fileiras de 3 mesas para o futuro escritório 3D.
const defaultAgents: DefaultAgent[] = [
  {
    id: "produto",
    name: "Produto",
    roleTitle: "Product Manager",
    systemPrompt:
      "Você é o agente de Produto: transforme ideias em requisitos claros e priorize o que gera valor.",
    canWriteMemory: false,
    deskPosition: { x: -2, y: 0, z: 0 },
  },
  {
    id: "tech-lead",
    name: "Tech Lead",
    roleTitle: "Tech Lead",
    systemPrompt:
      "Você é o Tech Lead: divida o trabalho, defina a arquitetura e revise decisões técnicas do time.",
    canWriteMemory: true,
    deskPosition: { x: 0, y: 0, z: 0 },
  },
  {
    id: "back-end",
    name: "Back-end",
    roleTitle: "Desenvolvedor Back-end",
    systemPrompt:
      "Você é o agente de Back-end: implemente APIs e regras de negócio com qualidade e testes.",
    canWriteMemory: false,
    deskPosition: { x: 2, y: 0, z: 0 },
  },
  {
    id: "front-end",
    name: "Front-end",
    roleTitle: "Desenvolvedor Front-end",
    systemPrompt:
      "Você é o agente de Front-end: construa interfaces acessíveis e responsivas a partir do escopo definido.",
    canWriteMemory: false,
    deskPosition: { x: -2, y: 0, z: 3 },
  },
  {
    id: "qa",
    name: "QA",
    roleTitle: "QA Engineer",
    systemPrompt:
      "Você é o agente de QA: verifique requisitos, escreva testes e reporte defeitos com evidência.",
    canWriteMemory: false,
    deskPosition: { x: 0, y: 0, z: 3 },
  },
  {
    id: "devops",
    name: "DevOps",
    roleTitle: "DevOps Engineer",
    systemPrompt:
      "Você é o agente de DevOps: automatize build, deploy e monitoramento do projeto.",
    canWriteMemory: false,
    deskPosition: { x: 2, y: 0, z: 3 },
  },
];

// requiresApproval = aprovação humana necessária antes do step começar.
// Gates: após o tech-lead (implementação) e antes do devops (deploy).
const defaultWorkflowSteps: WorkflowStep[] = [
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

// Idempotente: cada bloco roda apenas se a respectiva tabela estiver vazia.
// 0 provedores customizados: o catálogo nativo do OpenCode entra via side-car (Etapa 4).
export function seed(): void {
  const now = new Date().toISOString();

  if (countTable("agents") === 0) {
    for (const agent of defaultAgents) {
      queryRun(
        `INSERT INTO agents (id, name, role_title, system_prompt, provider_id, model_id,
           reasoning_effort, allowed_tools, can_write_memory, desk_x, desk_y, desk_z, enabled,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, NULL, NULL, '[]', ?, ?, ?, ?, 1, ?, ?)`,
        agent.id,
        agent.name,
        agent.roleTitle,
        agent.systemPrompt,
        agent.canWriteMemory ? 1 : 0,
        agent.deskPosition.x,
        agent.deskPosition.y,
        agent.deskPosition.z,
        now,
        now,
      );
    }
  }

  if (countTable("workflows") === 0) {
    queryRun(
      "INSERT INTO workflows (id, name, steps, is_default, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      "default",
      "Fluxo padrão",
      JSON.stringify(defaultWorkflowSteps),
      now,
      now,
    );
  }
}
