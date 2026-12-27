import { z } from "zod";

// Contas conectadas (aba Configurações): registro extensível de conexões
// externas. Primeiro conector: GitHub — token de acesso pessoal (PAT) ou
// login pelo navegador (device flow do GitHub CLI).
//
// CONTRATO DE SEGURANÇA: nenhum schema abaixo carrega token — o segredo fica
// criptografado (DPAPI) em data/opencode-home/.secrets/ e nunca atravessa
// HTTP, logs, SQLite ou eventos.

export const accountProviderIdSchema = z.enum(["github"]);
export type AccountProviderId = z.infer<typeof accountProviderIdSchema>;

// Método de conexão: token colado pelo usuário ou OAuth do navegador.
export const accountMethodSchema = z.enum(["token", "gh-oauth"]);
export type AccountMethod = z.infer<typeof accountMethodSchema>;

export const accountConnectorStatusSchema = z.enum(["disconnected", "connected", "error"]);
export type AccountConnectorStatus = z.infer<typeof accountConnectorStatusSchema>;

// Estado público de um conector (o que a UI e GET /api/accounts veem).
// SEM campo de token: segredo jamais sai do cofre criptografado.
export const accountConnectorInfoSchema = z.object({
  id: accountProviderIdSchema,
  name: z.string(),
  description: z.string(),
  available: z.boolean(),
  status: accountConnectorStatusSchema,
  username: z.string().nullable(),
  displayName: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  profileUrl: z.string().nullable(),
  method: accountMethodSchema.nullable(),
  scopes: z.array(z.string()),
  tokenType: z.enum(["classic", "fine-grained"]).nullable(),
  ghInstalled: z.boolean(),
  restartRequired: z.boolean(),
  error: z.string().nullable(),
  connectedAt: z.string().nullable(),
});
export type AccountConnectorInfo = z.infer<typeof accountConnectorInfoSchema>;

// Tentativa do device flow (login pelo navegador): código + URI de
// verificação expostos assim que o GitHub CLI os imprime; a UI faz polling.
export const githubOauthAttemptSchema = z.object({
  attemptId: z.string(),
  userCode: z.string().nullable(),
  verificationUri: z.string().nullable(),
  status: z.enum(["starting", "pending", "complete", "failed", "expired", "cancelled"]),
  restartRequired: z.boolean(),
  error: z.string().nullable(),
});
export type GithubOauthAttempt = z.infer<typeof githubOauthAttemptSchema>;

// Input do POST /api/accounts/github/token (token validado no GitHub antes
// de qualquer gravação; formato mínimo/máximo aqui é só uma primeira barreira).
export const connectGithubTokenInputSchema = z.object({
  token: z.string().trim().min(10).max(512),
});
export type ConnectGithubTokenInput = z.infer<typeof connectGithubTokenInputSchema>;
