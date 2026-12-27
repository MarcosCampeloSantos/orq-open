import {
  createAgentInputSchema,
  updateAgentInputSchema,
} from "@orq-open/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  agentIdExists,
  createAgent,
  deleteAgent,
  getAgentById,
  listAgents,
  updateAgent,
} from "../db/agents.js";
import { syncAgentsSection } from "../sidecar/configGenerator.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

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

export function registerAgentRoutes(app: FastifyInstance, sidecar: SidecarManager): void {
  // CRUD de agentes espelha a seção "agents" da config isolada do motor na
  // HORA (read-modify-write em opencode.json; hot-reload ~1,5s). false =
  // config isolada ainda não existe (motor sem home) — apenas avisa.
  const syncAgents = (request: FastifyRequest): void => {
    const synced = syncAgentsSection(
      sidecar.status().homeDir,
      sidecar.getRuntimeGuardrailContext(),
    );
    if (!synced) {
      request.log.warn("config isolada ausente: agentes não sincronizados");
    }
  };

  app.get("/api/agents", async () => listAgents());

  app.get<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const agent = getAgentById(request.params.id);
    if (!agent) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    return agent;
  });

  app.post("/api/agents", async (request, reply) => {
    const parsed = createAgentInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    if (agentIdExists(parsed.data.id)) {
      return reply.code(409).send({ error: `Agente '${parsed.data.id}' já existe` });
    }

    const created = createAgent(parsed.data);
    syncAgents(request);
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const parsed = updateAgentInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    const updated = updateAgent(request.params.id, parsed.data);
    if (!updated) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    syncAgents(request);
    return updated;
  });

  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const deleted = deleteAgent(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    syncAgents(request);
    return reply.code(204).send();
  });
}
