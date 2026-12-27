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
// fila (semáforo do provider), dependência (etapa upstream), aprovação (gate),
// subagentes (sessões filhas em execução), permissão (demanda de permissão do
// motor), pergunta (formulário pendente) ou delegação (mensagem criada pela
// tool `delegar` ainda não processada pelo alvo — o resultado volta como nova
// mensagem no chat da origem quando o turno do alvo termina). Em memória —
// sem coluna SQLite (a espera por delegação é re-derivada de chat_messages).
export const waitingReasonSchema = z.enum([
  "queue",
  "dependency",
  "approval",
  "subagent",
  "permission",
  "question",
  "delegation",
]);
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
  // Fase 3: quando waitingReason === 'approval', o id da task em gate — o chat
  // expõe Aprovar/Rejeitar direto no banner via POST /api/tasks/:id/*.
  waitingTaskId: z.string().nullable().optional(),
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

// Atividade detalhada do turno de chat (Fase 1): cada tool call do turno
// (ler/escrever arquivo, comando, busca, delegação...). Persistida em
// chat_messages.activities_json (v7) e ao vivo via SSE chat.activity.
// summary/output já nascem truncados (~1.5 KB) e com segredos redigidos no
// servidor — nunca transportam credenciais.
export const chatActivitySchema = z.object({
  id: z.string(),
  kind: z.enum(["tool", "subagent"]),
  name: z.string(),
  status: z.enum(["running", "completed", "error"]),
  summary: z.string().nullable(),
  output: z.string().nullable(),
});
export type ChatActivityItem = z.infer<typeof chatActivitySchema>;

// Mensagem de chat direto (2D) por agente — persistida em chat_messages.
// reasoning/tokens_* são opcionais: só mensagens assistant de turnos com o
// motor reportando usam (partes content[{type:"reasoning"}] + tokens do turno).
// activities/durationMs/queueWaitMs (v7, Fase 1): só assistant — atividades
// detalhadas do turno e tempos em ms (fila = tempo esperando o turno começar;
// duração = tempo do turno). Ausentes em mensagens antigas/usuário.
// role 'system' (Fase 3): divisores de sessão ("— Nova sessão —",
// "— Contexto compactado —") — a UI renderiza como divisor, nunca bolha.
export const chatMessageSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  role: z.enum(["user", "assistant", "system"]),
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
  activities: z.array(chatActivitySchema).optional(),
  durationMs: z.number().nullable().optional(),
  queueWaitMs: z.number().nullable().optional(),
  // Origem: originAgentId (migration v9 — coluna chat_messages.origin_agent_id)
  // vem quando a mensagem nasceu de uma delegação de outro agente (servidor
  // MCP office, tool `delegar`) — a UI exibe badge discreto só quando existir;
  // chat humano direto não traz (fica limpo). taskId/demandId/stepKey (Fase 2,
  // opcionais) seguem disponíveis para emissores futuros: turnos de tarefa não
  // passam por chat_messages e o banco não grava esses três.
  taskId: z.string().optional(),
  demandId: z.string().optional(),
  stepKey: z.string().optional(),
  originAgentId: z.string().optional(),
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
