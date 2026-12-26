import { z } from "zod";
import { providerKindSchema, providerModelSchema, providerSourceSchema } from "./providers.js";

// ---- Aba Modelos: cards derivados da fonte única (config isolada + motor) ----

// Card de provider com seus modelos. `editable`/`removable` distinguem custom
// (editável/removível no app) de builtin (gerenciado pelo motor/integrações).
export const modelProviderCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: providerSourceSchema,
  kind: providerKindSchema,
  baseUrl: z.string().nullable(),
  // Rótulo de grupo exibido no card (URL para custom; null para builtin).
  group: z.string().nullable(),
  hasApiKey: z.boolean(),
  configured: z.boolean(),
  enabled: z.boolean(),
  maxConcurrency: z.number().int().positive(),
  editable: z.boolean(),
  removable: z.boolean(),
  // Provider de integração: integração de origem (permite desconectar
  // credenciais direto do card). Provider custom: null.
  integrationId: z.string().nullable(),
  models: z.array(providerModelSchema),
});
export type ModelProviderCard = z.infer<typeof modelProviderCardSchema>;

export const modelsListResultSchema = z.object({
  // false = motor offline: providers vem do último snapshot bom (ou vazio).
  engineOnline: z.boolean(),
  providers: z.array(modelProviderCardSchema),
});
export type ModelsListResult = z.infer<typeof modelsListResultSchema>;

// POST /api/models/custom — cadastro de modelo custom (URL + chave opcional).
// modelIds: ids descobertos no teste de connectivity; ausente => descobrir.
export const createCustomModelInputSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, "id deve ser um slug (letras, números, '.', '_', '-')")
    .optional(),
  name: z.string().min(1).optional(),
  baseUrl: z.string().min(1),
  apiKey: z.string().min(1).nullable().optional(),
  protocol: z.enum(["openai-compatible", "anthropic-compatible"]).optional(),
  modelIds: z.array(z.string().min(1)).optional(),
});
export type CreateCustomModelInput = z.infer<typeof createCustomModelInputSchema>;

// PATCH /api/models/:providerId — metadados (SQLite) + campos de config (custom).
export const updateModelProviderInputSchema = z.object({
  name: z.string().min(1).optional(),
  baseUrl: z.string().min(1).optional(),
  // undefined preserva; null limpa. Nunca volta para a resposta (só hasApiKey).
  apiKey: z.string().min(1).nullable().optional(),
  protocol: z.enum(["openai-compatible", "anthropic-compatible"]).optional(),
  maxConcurrency: z.number().int().positive().optional(),
  enabled: z.boolean().optional(),
});
export type UpdateModelProviderInput = z.infer<typeof updateModelProviderInputSchema>;

// PATCH /api/models/:providerId/:modelId — edição de um modelo custom.
export const updateModelInputSchema = z.object({
  name: z.string().min(1).optional(),
  limit: z
    .object({
      context: z.number().int().positive().optional(),
      output: z.number().int().positive().optional(),
    })
    .optional(),
  capabilities: z
    .object({
      input: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});
export type UpdateModelInput = z.infer<typeof updateModelInputSchema>;

// POST /api/models/test — corpo livre: {} | { providerId } | { baseUrl, apiKey? }.
export const testModelInputSchema = z
  .object({
    providerId: z.string().min(1).optional(),
    baseUrl: z.string().min(1).optional(),
    apiKey: z.string().min(1).nullable().optional(),
    protocol: z.enum(["openai-compatible", "anthropic-compatible"]).optional(),
  })
  .refine((input) => input.providerId === undefined || input.baseUrl === undefined, {
    message: "informe 'providerId' OU 'baseUrl', não ambos",
  });
export type TestModelInput = z.infer<typeof testModelInputSchema>;

// DELETE /api/models/:providerId/:modelId — remoção de um modelo.
// providerRemoved: era o último modelo do provider (provider saiu do arquivo).
// affectedAgents: agentes com provider/model/effort limpos.
export const deleteModelResultSchema = z.object({
  removed: z.literal(true),
  providerRemoved: z.boolean(),
  affectedAgents: z.number().int().nonnegative(),
});
export type DeleteModelResult = z.infer<typeof deleteModelResultSchema>;

// POST /api/models/connect/:integrationId — chave de API de integração.
export const connectIntegrationInputSchema = z.object({
  apiKey: z.string().min(1).optional(),
  key: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
});
export type ConnectIntegrationInput = z.infer<typeof connectIntegrationInputSchema>;

export const disconnectIntegrationResultSchema = z.object({
  ok: z.literal(true),
  removed: z.number().int().nonnegative(),
});
export type DisconnectIntegrationResult = z.infer<typeof disconnectIntegrationResultSchema>;
