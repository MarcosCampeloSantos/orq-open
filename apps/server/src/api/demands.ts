import { createDemandInputSchema } from "@orq-open/shared";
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

function sendOrchestratorError(reply: FastifyReply, error: unknown) {
  if (error instanceof OrchestratorError) {
    return reply.code(error.status).send({ error: error.message });
  }
  throw error;
}

// Demandas: criação materializa o pipeline de tasks do workflow
// (produto -> tech-lead -> [back-end, front-end] -> qa -> devops).
export function registerDemandRoutes(app: FastifyInstance, orchestrator: Orchestrator): void {
  app.get("/api/demands", async () => {
    const demands = orchestrator.listDemands();
    return { demands };
  });

  app.post("/api/demands", async (request, reply) => {
    const parsed = createDemandInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    try {
      const result = orchestrator.createDemand(parsed.data);
      return reply.code(201).send(result);
    } catch (error) {
      return sendOrchestratorError(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>("/api/demands/:id", async (request, reply) => {
    const detail = orchestrator.getDemandDetail(request.params.id);
    if (!detail) {
      return reply.code(404).send({ error: `Demanda '${request.params.id}' não encontrada` });
    }
    return detail;
  });
}
