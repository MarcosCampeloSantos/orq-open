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
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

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
