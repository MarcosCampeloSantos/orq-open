import { z } from "zod";

export const providerSourceSchema = z.enum(["opencode-builtin", "custom"]);
export type ProviderSource = z.infer<typeof providerSourceSchema>;

export const providerProtocolSchema = z.enum([
  "builtin",
  "openai-compatible",
  "anthropic-compatible",
]);
export type ProviderProtocol = z.infer<typeof providerProtocolSchema>;

export const providerKindSchema = z.enum(["local", "cloud"]);
export type ProviderKind = z.infer<typeof providerKindSchema>;

export const providerModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  contextLimit: z.number().int().positive(),
  outputLimit: z.number().int().positive(),
  supportsImages: z.boolean(),
  reasoningEfforts: z.array(z.string()),
  // false = o modelo existe no endpoint mas está bloqueado (o motor só expõe
  // os gratuitos até autenticar); a UI o mostra desabilitado. Ausente/true =
  // disponível. Consumidores de agente (state/providers) filtram os bloqueados.
  available: z.boolean().optional(),
  // Resultado da verificação de acesso (sonda mínima por modelo — a listagem
  // pública não filtra por conta): blocked = a conta/credencial atual não pode
  // usar o modelo (saldo/cota/permissão); a UI mostra informativo em vermelho.
  // Ausente = ainda não verificado. Só providers custom têm sonda disponível.
  access: z
    .object({
      status: z.enum(["ok", "blocked", "unknown"]),
      reason: z.string().optional(),
      detail: z.string().optional(),
      checkedAt: z.string(),
    })
    .optional(),
});
export type ProviderModel = z.infer<typeof providerModelSchema>;

// Resposta pública de provider: nunca inclui apiKey (apenas hasApiKey).
// createdAt/updatedAt são opcionais: providers vêm do motor de execução
// (fonte única), que não expõe timestamps de criação.
export const providerPublicSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: providerSourceSchema,
  protocol: providerProtocolSchema,
  kind: providerKindSchema,
  baseUrl: z.string().nullable(),
  hasApiKey: z.boolean(),
  configured: z.boolean(),
  models: z.array(providerModelSchema),
  maxConcurrency: z.number().int().positive(),
  enabled: z.boolean(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type ProviderPublic = z.infer<typeof providerPublicSchema>;

const providerInputBaseSchema = z.object({
  name: z.string().min(1),
  source: providerSourceSchema,
  protocol: providerProtocolSchema,
  kind: providerKindSchema,
  // Obrigatório quando source === "custom"; opcional/null quando "opencode-builtin".
  baseUrl: z.string().min(1).nullable().optional(),
  // Aceito apenas na escrita; nunca aparece em ProviderPublic.
  apiKey: z.string().min(1).nullable().optional(),
  models: z.array(providerModelSchema).optional(),
  maxConcurrency: z.number().int().positive().optional(),
  enabled: z.boolean().optional(),
});

export const createProviderInputSchema = providerInputBaseSchema
  .extend({
    // id é obrigatório na criação (slug estável; nunca muda depois).
    id: z
      .string()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9._-]*$/i, "id deve ser um slug (letras, números, '.', '_', '-')"),
  })
  .refine((input) => input.source !== "custom" || (input.baseUrl != null && input.baseUrl !== ""), {
    message: "baseUrl é obrigatório quando source === 'custom'",
  });
export type CreateProviderInput = z.infer<typeof createProviderInputSchema>;

export const updateProviderInputSchema = providerInputBaseSchema
  .partial()
  .refine((input) => input.source !== "custom" || input.baseUrl !== null, {
    message: "baseUrl não pode ser null quando source === 'custom'",
  });
export type UpdateProviderInput = z.infer<typeof updateProviderInputSchema>;

// Resultado de DELETE /api/providers/:id — affectedAgents conta quantos agentes
// tiveram providerId/modelId/reasoningEffort limpos.
export const deleteProviderResultSchema = z.object({
  deleted: z.literal(true),
  affectedAgents: z.number().int().nonnegative(),
});
export type DeleteProviderResult = z.infer<typeof deleteProviderResultSchema>;

// Entrada do catálogo OpenCode (GET /api/integration do side-car), já sem segredos.
export const catalogConnectionSchema = z.object({
  id: z.string().nullable(),
  label: z.string(),
  method: z.string().nullable(),
  status: z.string().nullable(),
});
export type CatalogConnection = z.infer<typeof catalogConnectionSchema>;

export const catalogIntegrationSchema = z.object({
  id: z.string(),
  name: z.string(),
  connected: z.boolean(),
  supportsKey: z.boolean(),
  methods: z.array(z.string()),
  connections: z.array(catalogConnectionSchema),
});
export type CatalogIntegration = z.infer<typeof catalogIntegrationSchema>;

// Resultado de POST /api/providers/:id/test (timeout interno de 5s).
// discoveredModelDetails: detalhes best-effort de cada modelo descoberto
// (nome/limites/imagem/reasoning) — opcional; ausente quando o endpoint não
// expõe nada além do id ou em respostas antigas.
export const providerTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  discoveredModels: z.array(z.string()),
  discoveredModelDetails: z.array(providerModelSchema).optional(),
  error: z.string().optional(),
});
export type ProviderTestResult = z.infer<typeof providerTestResultSchema>;

// Conectar/desconectar integração builtin no side-car.
export const builtinConnectResultSchema = z.object({ ok: z.literal(true) });
export type BuiltinConnectResult = z.infer<typeof builtinConnectResultSchema>;

// Login por conta (device flow) de integração: tentativa iniciada no motor
// (url + instruções para o usuário autorizar no navegador; o motor consulta o
// provedor sozinho — mode "auto") e status acompanhável pela UI até "complete".
export const oauthAttemptSchema = z.object({
  attemptID: z.string(),
  url: z.string(),
  instructions: z.string().optional(),
  mode: z.string().optional(),
  paste: z.boolean().optional(),
  notice: z.string().optional(),
  time: z
    .object({ created: z.number().optional(), expires: z.number().optional() })
    .optional(),
});
export type OauthAttempt = z.infer<typeof oauthAttemptSchema>;

export const oauthAttemptStatusSchema = z.object({
  status: z.enum(["pending", "complete", "failed", "expired"]),
  message: z.string().optional(),
  time: z
    .object({ created: z.number().optional(), expires: z.number().optional() })
    .optional(),
});
export type OauthAttemptStatus = z.infer<typeof oauthAttemptStatusSchema>;

export const builtinDisconnectResultSchema = z.object({
  ok: z.literal(true),
  removed: z.number().int().nonnegative(),
});
export type BuiltinDisconnectResult = z.infer<typeof builtinDisconnectResultSchema>;
