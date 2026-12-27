import { saveWorkflowInputSchema } from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { listAgents } from "../db/agents.js";
import { validateWorkflowSteps } from "../db/workflowValidation.js";
import { getDefaultWorkflow, listWorkflows, saveDefaultWorkflowVersion } from "../db/workflows.js";

type ZodIssuesShape = {
  issues: { path: (string | number | symbol)[]; message: string }[];
};

function invalidPayload(reply: FastifyReply, error: ZodIssuesShape) {
  return reply.code(400).send({
    error: "Payload inválido",
    issues: error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  });
}

export const DEFAULT_WORKFLOW_NAME = "Fluxo padrão";

// Workflows: histórico de versões + versão padrão + gravação de nova versão
// padrão (editor visual). Gravar NUNCA sobrescreve versões antigas.
export function registerWorkflowRoutes(app: FastifyInstance): void {
  app.get("/api/workflows", async () => listWorkflows());

  app.get("/api/workflows/default", async (_request, reply) => {
    const workflow = getDefaultWorkflow();
    if (!workflow) {
      return reply.code(404).send({ error: "nenhum workflow padrão definido" });
    }
    return workflow;
  });

  app.put("/api/workflows/default", async (request, reply) => {
    const parsed = saveWorkflowInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    const issues = validateWorkflowSteps(
      parsed.data.steps,
      listAgents().map((agent) => agent.id),
    );
    if (issues.length > 0) {
      return reply.code(400).send({
        error: "Payload inválido",
        issues: issues.map((issue) => ({
          path: issue.stepKey ?? "steps",
          message: issue.message,
        })),
      });
    }

    return saveDefaultWorkflowVersion(
      parsed.data.name ?? DEFAULT_WORKFLOW_NAME,
      parsed.data.steps,
    );
  });
}
