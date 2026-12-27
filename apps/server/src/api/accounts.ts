import type { FastifyInstance, FastifyReply } from "fastify";
import { connectGithubTokenInputSchema } from "@orq-open/shared";
import type { Scheduler } from "../scheduler/Scheduler.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import {
  AccountsError,
  applyGithubRestart,
  cancelGithubOauth,
  connectGithubToken,
  disconnectGithub,
  getGithubConnectorInfo,
  getGithubOauthStatus,
  startGithubOauth,
  testGithubConnection,
} from "../services/githubAuth.js";

// Rotas de contas conectadas (aba Configurações) — conector GitHub.
//
// REGRA DE OURO: nenhuma resposta carrega token/segredo — só AccountConnectorInfo
// e GithubOauthAttempt (schemas do pacote shared, sem campo de segredo). Erros
// genéricos nunca vazam detalhe interno (poderia conter fragmento de token);
// mensagens amigáveis vêm de AccountsError com status HTTP mapeado.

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

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof AccountsError) {
    return reply.code(error.httpStatus).send({ error: error.message });
  }
  // 500 genérico: detalhe interno nunca vaza (poderia conter fragmento de token).
  return reply.code(500).send({ error: "falha inesperada ao gerenciar a conexão do GitHub." });
}

export function registerAccountRoutes(
  app: FastifyInstance,
  sidecar: SidecarManager,
  scheduler: Scheduler,
): void {
  const homeDir = (): string => sidecar.status().homeDir;

  // 100% passivo: lê metadados (SQLite) + detecção do gh no PATH; nunca toca
  // no cofre DPAPI nem reinicia nada.
  app.get("/api/accounts", async () => {
    return { connectors: [getGithubConnectorInfo(homeDir())] };
  });

  // Conectar via token de acesso pessoal (PAT): valida no GitHub ANTES de
  // gravar qualquer coisa; 401/400 token recusado; 409 com agentes rodando.
  app.post("/api/accounts/github/token", async (request, reply) => {
    const parsed = connectGithubTokenInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    try {
      const connector = await connectGithubToken(
        homeDir(),
        parsed.data.token,
        sidecar,
        scheduler,
      );
      return { connector };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Inicia o login pelo navegador (device flow do GitHub CLI). Responde já
  // com o snapshot "starting"; a UI faz polling do código em /oauth/:attemptId.
  // 400 gh ausente (sugere modo Token); 409 cancelamento da tentativa anterior
  // falhou.
  app.post("/api/accounts/github/oauth/start", async (_request, reply) => {
    try {
      const attempt = await startGithubOauth(homeDir(), sidecar, scheduler);
      return { attempt };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Polling da tentativa: código + URI de verificação + status.
  app.get("/api/accounts/github/oauth/:attemptId", async (request, reply) => {
    const { attemptId } = request.params as { attemptId: string };
    const attempt = getGithubOauthStatus(attemptId);
    if (attempt === null) {
      return reply.code(404).send({ error: "tentativa de login não encontrada." });
    }
    return { attempt };
  });

  // Cancela a tentativa (mata o gh, apaga a pasta temp, marca "cancelled").
  app.delete("/api/accounts/github/oauth/:attemptId", async (request, reply) => {
    const { attemptId } = request.params as { attemptId: string };
    const cancelled = await cancelGithubOauth(attemptId);
    if (!cancelled) {
      return reply.code(404).send({ error: "tentativa de login não encontrada." });
    }
    return { ok: true };
  });

  // Testar conexão: revalida o token salvo e reflete no conector (status
  // connected/error). 404 desconectado.
  app.post("/api/accounts/github/test", async (_request, reply) => {
    try {
      const connector = await testGithubConnection(homeDir());
      return { connector };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Aplicar agora: liga o restartRequired (token salvo, motor ainda sem o
  // token no env) sem agentes rodando. 409 com turnos ativos.
  app.post("/api/accounts/github/apply", async (_request, reply) => {
    try {
      const connector = await applyGithubRestart(homeDir(), sidecar, scheduler);
      return { connector };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Desconectar: apaga o cofre DPAPI + resíduos do gh, limpa metadados,
  // remove [user] do .gitconfig isolado e reinicia o motor. 409 rodando.
  app.delete("/api/accounts/github", async (_request, reply) => {
    try {
      const connector = await disconnectGithub(homeDir(), sidecar, scheduler);
      return { connector };
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
