import {
  approvalReplyInputSchema,
  chatInputSchema,
  formReplyInputSchema,
  permissionReplyInputSchema,
} from "@orq-open/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getAgentById } from "../db/agents.js";
import { createUserChatMessage, listChatMessages } from "../db/chat.js";
import { listModelLimits } from "../db/modelLimits.js";
import { checkAgentRunnable, type Scheduler } from "../scheduler/Scheduler.js";
import { computeUsedTokens } from "../services/contextUsage.js";
import { readConfigSafe } from "../services/modelShared.js";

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

// Limite efetivo de contexto do modelo do agente: override manual
// (model_limits — "manual vence") tem prioridade; depois a config isolada do
// motor (providers.<id>.models.<id>.limit.context). null = sem limite
// cadastrado: a UI omite a barra (nunca inventar default).
function resolveContextLimit(providerId: string | null, modelId: string | null): number | null {
  if (!providerId || !modelId) return null;
  const manual = listModelLimits(providerId).find((row) => row.model_id === modelId)?.context_limit;
  if (typeof manual === "number" && Number.isFinite(manual) && manual > 0) {
    return Math.floor(manual);
  }
  const encoded = readConfigSafe()?.providers?.[providerId]?.models?.[modelId];
  const ctx = encoded?.limit?.context;
  return typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0 ? Math.floor(ctx) : null;
}

// Chat direto 2D por agente:
// - GET  /api/agents/:id/chat      -> histórico persistido (chat_messages) +
//   estado vivo do agente + subagentes rastreados (hidratação do drawer) +
//   uso de contexto da barra (Fase 3: tokens do último turno após o último
//   marcador "— Nova sessão —" vs limite do modelo) + interações ao vivo
//   pendentes do agente (pendingPermissions/pendingForms — interactionTracker).
// - POST /api/agents/:id/chat      -> enfileira mensagem manual (prioridade 1);
//   agente inválido (desabilitado/sem provider/modelo/provider off) -> 409 com
//   mensagem clara e NADA persistido.
// - POST /api/agents/:id/abort     -> interrompe o turno de chat em andamento.
// - POST /api/agents/:id/new-session -> Fase 3: nova sessão de chat — histórico
//   preservado + marcador "— Nova sessão —" + rotação do activeSessionId (o
//   próximo turno cria sessão limpa); 409 se há turno em andamento ou mensagem
//   na fila do agente.
// - POST /api/agents/:id/permissions/:requestId/reply -> responde uma demanda
//   de permissão do motor (once/always/reject; posse validada no tracker).
// - POST /api/agents/:id/forms/:formId/reply -> responde uma pergunta (form)
//   do motor (answer = Record<key, Form.Value>).
// - POST /api/agents/:id/approvals/:approvalId/reply -> responde uma aprovação
//   inline (tool `pedir_aprovacao` do MCP office; aprovada/rejeitada +
//   feedback) — resolve + grava a decisão como mensagem + enfileira novo
//   turno na MESMA sessão do agente.
export function registerChatRoutes(app: FastifyInstance, scheduler: Scheduler): void {
  app.get<{ Params: { id: string } }>("/api/agents/:id/chat", async (request, reply) => {
    const agent = getAgentById(request.params.id);
    if (!agent) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    // status: estado/mensagem/espera ao vivo (vista do scheduler); subagents:
    // sessões filhas rastreadas via parentID (lista recolhível do drawer);
    // interações ao vivo FILTRADAS por agente (listas — o snapshot global usa
    // Record<agentId,[]>; o drawer de um agente só consome as dele).
    const messages = listChatMessages(request.params.id);
    const interactions = scheduler.listPendingInteractions(request.params.id);
    return {
      messages,
      status: scheduler.getAgentStatus(request.params.id),
      subagents: scheduler.listSubagents(request.params.id),
      pendingPermissions: interactions.permissions,
      pendingForms: interactions.forms,
      pendingApprovals: interactions.approvals,
      context: {
        usedTokens: computeUsedTokens(messages),
        limit: resolveContextLimit(agent.providerId, agent.modelId),
      },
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

  app.post<{ Params: { id: string } }>("/api/agents/:id/new-session", async (request, reply) => {
    const agent = getAgentById(request.params.id);
    if (!agent) {
      return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
    }
    const result = scheduler.startNewSession(request.params.id);
    if (!result.ok) {
      return reply.code(409).send({ error: result.error ?? "falha ao iniciar nova sessão" });
    }
    // O marcador volta no corpo para o drawer anexar na hora; o chat.done
    // publicado pelo scheduler re-sincroniza o histórico de qualquer drawer
    // aberto (inclusive com a barra de contexto zerada).
    const messages = listChatMessages(request.params.id);
    return {
      ok: true,
      message: result.message,
      context: {
        usedTokens: computeUsedTokens(messages),
        limit: resolveContextLimit(agent.providerId, agent.modelId),
      },
    };
  });

  // Resposta de permissão pendente (interaction.permission.asked): decision
  // once/always/reject + message opcional. Posse (requestId pertence ao agente
  // E está pendente no tracker) validada pelo scheduler -> 404 limpo; motor
  // offline -> 409; motor já sem a demanda -> 404 limpo (nunca 500).
  app.post<{ Params: { id: string; requestId: string } }>(
    "/api/agents/:id/permissions/:requestId/reply",
    async (request, reply) => {
      const agent = getAgentById(request.params.id);
      if (!agent) {
        return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
      }
      const parsed = permissionReplyInputSchema.safeParse(request.body);
      if (!parsed.success) return invalidPayload(reply, parsed.error);

      const result = await scheduler.replyPermission(
        request.params.id,
        request.params.requestId,
        parsed.data,
      );
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return { ok: true };
    },
  );

  // Resposta de pergunta (form) pendente (interaction.form.created): answer =
  // Record<key, Form.Value> (string|number|boolean|string[]). Mesma semântica
  // de posse/idempotência da permissão.
  app.post<{ Params: { id: string; formId: string } }>(
    "/api/agents/:id/forms/:formId/reply",
    async (request, reply) => {
      const agent = getAgentById(request.params.id);
      if (!agent) {
        return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
      }
      const parsed = formReplyInputSchema.safeParse(request.body);
      if (!parsed.success) return invalidPayload(reply, parsed.error);

      const result = await scheduler.replyForm(request.params.id, request.params.formId, parsed.data);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return { ok: true };
    },
  );

  // Resposta de aprovação inline (approval.requested — tool `pedir_aprovacao`
  // do servidor MCP office): decisão aprovada/rejeitada + feedback opcional
  // (vira contexto do novo turno). Posse validada pelo scheduler -> 404
  // limpo. Resolve + grava a decisão como mensagem de chat + enfileira novo
  // turno na MESMA sessão do agente (sem chamada ao motor — nunca 409/502).
  app.post<{ Params: { id: string; approvalId: string } }>(
    "/api/agents/:id/approvals/:approvalId/reply",
    async (request, reply) => {
      const agent = getAgentById(request.params.id);
      if (!agent) {
        return reply.code(404).send({ error: `Agente '${request.params.id}' não encontrado` });
      }
      const parsed = approvalReplyInputSchema.safeParse(request.body);
      if (!parsed.success) return invalidPayload(reply, parsed.error);

      const result = scheduler.replyApproval(request.params.id, request.params.approvalId, parsed.data);
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return { ok: true };
    },
  );
}
