import { rejectTaskInputSchema } from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { Orchestrator, OrchestratorError } from "../orchestrator/Orchestrator.js";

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

// Ações das tasks do pipeline:
// - approve: waiting_approval -> queued (gate liberado).
// - reject:  waiting_approval -> queued + feedback gravado (rework loop).
// - retry:   blocked/error -> queued.
// - abort:   interrompe turno em andamento ou marca task da fila como blocked.
export function registerTaskRoutes(app: FastifyInstance, orchestrator: Orchestrator): void {
  app.post<{ Params: { id: string } }>("/api/tasks/:id/approve", async (request, reply) => {
    try {
      return orchestrator.approveTask(request.params.id);
    } catch (error) {
      return sendOrchestratorError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/reject", async (request, reply) => {
    const parsed = rejectTaskInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    try {
      return orchestrator.rejectTask(request.params.id, parsed.data.feedback);
    } catch (error) {
      return sendOrchestratorError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/retry", async (request, reply) => {
    try {
      return orchestrator.retryTask(request.params.id);
    } catch (error) {
      return sendOrchestratorError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/abort", async (request, reply) => {
    try {
      const task = await orchestrator.abortTask(request.params.id);
      return { ok: true, task };
    } catch (error) {
      return sendOrchestratorError(reply, error);
    }
  });
}

function sendOrchestratorError(reply: FastifyReply, error: unknown) {
  if (error instanceof OrchestratorError) {
    return reply.code(error.status).send({ error: error.message });
  }
  throw error;
}
