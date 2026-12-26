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
  // Nome de exibição da integração de origem (catálogo do motor; fallback: o
  // próprio id). A UI agrupa os cards pela integração ("ramificação").
  // Provider custom: null.
  integrationName: z.string().nullable(),
  models: z.array(providerModelSchema),
});
export type ModelProviderCard = z.infer<typeof modelProviderCardSchema>;

export const modelsListResultSchema = z.object({
  // false = motor offline: providers vem do último snapshot bom (ou vazio).
  engineOnline: z.boolean(),
  providers: z.array(modelProviderCardSchema),
});
export type ModelsListResult = z.infer<typeof modelsListResultSchema>;

// POST /api/models/custom — cadastro de endpoint custom (URL + chave opcional).
// 100% automático: o servidor testa a connectivity, descobre os modelos em
// <baseUrl>/models e registra TODOS com os detalhes reais do endpoint
// (nome/saída/imagem/reasoning). Sem seleção nem detalhes manuais.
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

// POST /api/models/refresh — renovação dos providers custom locais (botão
// "Atualizar" da UI; ignora o cooldown de 20s): em modelo já cadastrado só o
// tamanho do contexto muda; modelos novos são registrados com os detalhes
// completos do endpoint.
export const modelsRefreshResultSchema = z.object({
  ok: z.literal(true),
  // Providers consultados de fato (cooldown/lock anti-concorrência descontados).
  probed: z.number().int().nonnegative(),
  // Providers reescritos no arquivo por diferença real.
  changed: z.array(z.string()),
  // Falhas transitórias (timeout/HTTP/lista vazia) — o arquivo nunca é apagado.
  failed: z.array(z.object({ id: z.string(), error: z.string() })),
});
export type ModelsRefreshResult = z.infer<typeof modelsRefreshResultSchema>;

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

// PATCH /api/models/:providerId/:modelId — configuração manual do tamanho do
// contexto e da saída. Manual vence: o refresh não sobrescreve o contexto de
// modelos configurados; modelos novos continuam sendo registrados com os
// defaults do endpoint.
export const updateModelLimitsInputSchema = z.object({
  contextLimit: z.number().int().positive(),
  outputLimit: z.number().int().positive(),
});
export type UpdateModelLimitsInput = z.infer<typeof updateModelLimitsInputSchema>;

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

// POST /api/models/:providerId/check-access — verificação de acesso dos modelos
// de um provider custom: o server sonda cada modelo com uma requisição mínima
// (max_tokens 1) e marca no SQLite os que a conta/credencial atual não pode
// usar (402 saldo, 429 cota, 401/403 permissão). A UI exibe informativo em
// vermelho. A listagem pública de modelos NÃO filtra por conta — só a
// requisição de uso revela o acesso.
export const modelAccessCheckStartResultSchema = z.object({
  started: z.literal(true),
  total: z.number().int().nonnegative(),
});
export type ModelAccessCheckStartResult = z.infer<typeof modelAccessCheckStartResultSchema>;

export const modelAccessSummarySchema = z.object({
  ok: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});
export type ModelAccessSummary = z.infer<typeof modelAccessSummarySchema>;

// GET /api/models/:providerId/check-access — progresso da sonda em voo.
export const modelAccessProgressSchema = z.object({
  running: z.boolean(),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  // Presente quando o job terminou (running=false e já houve execução).
  summary: modelAccessSummarySchema.optional(),
});
export type ModelAccessProgress = z.infer<typeof modelAccessProgressSchema>;
