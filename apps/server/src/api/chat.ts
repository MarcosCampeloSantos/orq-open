import { chatInputSchema } from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getAgentById } from "../db/agents.js";
import { createUserChatMessage, listChatMessages } from "../db/chat.js";
import { checkAgentRunnable, type Scheduler } from "../scheduler/Scheduler.js";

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

// Chat direto 2D por agente:
// - GET  /api/agents/:id/chat      -> histórico persistido (chat_messages) +
//   estado vivo do agente + subagentes rastreados (hidratação do drawer).
// - POST /api/agents/:id/chat      -> enfileira mensagem manual (prioridade 1);
//   agente inválido (desabilitado/sem provider/modelo/provider off) -> 409 com
//   mensagem clara e NADA persistido.
// - POST /api/agents/:id/abort     -> interrompe o turno de chat em andamento.
export function registerChatRoutes(app: FastifyInstance, scheduler: Scheduler): void {
  app.get<{ Params: { id: string } }>("/api/agents/:id/chat", async (request, reply) => {
    const agent = getAgentById(request.params.id);
    if (!agent) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    // status: estado/mensagem/espera ao vivo (vista do scheduler); subagents:
    // sessões filhas rastreadas via parentID (lista recolhível do drawer).
    return {
      messages: listChatMessages(request.params.id),
      status: scheduler.getAgentStatus(request.params.id),
      subagents: scheduler.listSubagents(request.params.id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/agents/:id/chat", async (request, reply) => {
    const agent = getAgentById(request.params.id);
    if (!agent) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }

    const parsed = chatInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    // Validação ANTES de persistir: fila nunca recebe mensagem impossível.
    const gate = checkAgentRunnable(agent);
    if (gate) {
      return reply.code(409).send({ error: gate });
    }

    const message = createUserChatMessage(
      request.params.id,
      parsed.data.content,
      parsed.data.directory ?? null,
    );
    scheduler.notify(); // wake imediato: não espera o próximo tick
    return reply.code(201).send({ message });
  });

  app.post<{ Params: { id: string } }>("/api/agents/:id/abort", async (request, reply) => {
    const agent = getAgentById(request.params.id);
    if (!agent) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    const result = await scheduler.abortAgentChat(request.params.id);
    if (!result.ok) {
      return reply.code(409).send({ error: result.error ?? "falha ao abortar chat" });
    }
    return { ok: true };
  });
}
