import { z } from "zod";

export const agentStateSchema = z.enum([
  "idle",
  "queued",
  "thinking",
  "coding",
  "waiting_approval",
  "blocked",
  "error",
  "handoff",
]);
export type AgentState = z.infer<typeof agentStateSchema>;

export const deskPositionSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});
export type DeskPosition = z.infer<typeof deskPositionSchema>;

// Motivo pelo qual o agente está parado esperando (exibição ao vivo no chat):
// fila (semáforo do provider), dependência (etapa upstream), aprovação (gate)
// ou subagentes (sessões filhas em execução). Em memória — sem coluna SQLite.
export const waitingReasonSchema = z.enum(["queue", "dependency", "approval", "subagent"]);
export type WaitingReason = z.infer<typeof waitingReasonSchema>;

export const agentConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  roleTitle: z.string(),
  systemPrompt: z.string(),
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  allowedTools: z.array(z.string()),
  canWriteMemory: z.boolean(),
  deskPosition: deskPositionSchema,
  enabled: z.boolean(),
  // Estado vivo do agente no scheduler (persistido em agents.state).
  state: agentStateSchema,
  stateMessage: z.string().nullable(),
  // Espera ao vivo (memória do scheduler, não persistida): por que o agente
  // está parado e de quem/qué agente está esperando. Opcionais por contrato.
  waitingForAgentId: z.string().nullable().optional(),
  waitingReason: waitingReasonSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

// Subagente rastreado pelo scheduler: sessão do motor criada com parentID
// ligada à sessão ativa do agente (vínculo confirmado no OpenAPI v2.6.7).
export const subagentInfoSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["running", "idle", "done", "error"]),
  modelId: z.string().nullable().optional(),
});
export type SubagentInfo = z.infer<typeof subagentInfoSchema>;

// Mensagem de chat direto (2D) por agente — persistida em chat_messages.
// reasoning/tokens_* são opcionais: só mensagens assistant de turnos com o
// motor reportando usam (partes content[{type:"reasoning"}] + tokens do turno).
export const chatMessageSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  // user: pending|answered|failed|interrupted — assistant: done|failed.
  status: z.string(),
  directory: z.string().nullable(),
  createdAt: z.string(),
  reasoning: z.string().nullable().optional(),
  tokensInput: z.number().nullable().optional(),
  tokensOutput: z.number().nullable().optional(),
  tokensReasoning: z.number().nullable().optional(),
  tokensCacheRead: z.number().nullable().optional(),
  tokensTotal: z.number().nullable().optional(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

// Input do POST /api/agents/:id/chat (directory opcional: workspace do side-car).
export const chatInputSchema = z.object({
  content: z.string().min(1),
  directory: z.string().optional(),
});
export type ChatInput = z.infer<typeof chatInputSchema>;

export const createAgentInputSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  roleTitle: z.string().min(1),
  systemPrompt: z.string().min(1),
  providerId: z.string().nullable().optional(),
  modelId: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  allowedTools: z.array(z.string()).optional(),
  canWriteMemory: z.boolean().optional(),
  deskPosition: deskPositionSchema.optional(),
  enabled: z.boolean().optional(),
});
export type CreateAgentInput = z.infer<typeof createAgentInputSchema>;

export const updateAgentInputSchema = z
  .object({
    name: z.string().min(1).optional(),
    roleTitle: z.string().min(1).optional(),
    systemPrompt: z.string().min(1).optional(),
    providerId: z.string().nullable().optional(),
    modelId: z.string().nullable().optional(),
    reasoningEffort: z.string().nullable().optional(),
    allowedTools: z.array(z.string()).optional(),
    canWriteMemory: z.boolean().optional(),
    deskPosition: deskPositionSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((input) => Object.keys(input).length > 0, {
    message: "Informe ao menos um campo para atualizar",
  });
export type UpdateAgentInput = z.infer<typeof updateAgentInputSchema>;
