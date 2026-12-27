import { randomBytes } from "node:crypto";
import type { AgentConfig, Demand } from "@orq-open/shared";
import type { FastifyInstance } from "fastify";
import type { Scheduler } from "../scheduler/Scheduler.js";

// Servidor MCP HTTP `office` (Bloco 1 — delegação/aprovações via chat):
// Streamable HTTP handcraft (SEM SDK) no Fastify — POST /mcp/office recebe
// JSON-RPC 2.0 stateless (initialize/ping/tools/list/tools/call +
// notificações com 202). O servidor NÃO emite Mcp-Session-Id (stateless: o
// cliente opera sem sessão); GET -> 405 (a spec permite; validação ao vivo
// com o motor decide se SSE mínimo é necessário) e DELETE -> 200
// (idempotente: não há sessão para encerrar).
//
// Auth: Bearer com token EFÊMMERO em memória (gerado no boot, nunca persistido
// em disco/SQLite/log). O motor conecta como cliente remoto via config
// isolada — sidecar/configGenerator.syncOfficeMcpConfig escreve
// Authorization: Bearer <token> na seção "mcp"; a permissão das tools chega
// como action "office_<tool>" (regra office_* allow — permissions.ts).
//
// Tools (4):
// - listar_agentes: quem existe na equipe (id/nome/papel/habilitado);
// - delegar: passa tarefa a outro agente (origem = id do caller, validado);
// - pedir_aprovacao: pede aprovação humana — responde na hora com approvalId
//   (o agente encerra o turno; a vaga do provider fica livre — suspensão de
//   vaga em scheduler/Scheduler.requestApproval);
// - listar_demandas: demandas existentes (id/título/status).
//
// Identificação do caller: a config do motor é ÚNICA e o protocolo MCP não
// carrega id de agente — `delegar`/`pedir_aprovacao` levam o parâmetro
// explícito `origem`, validado contra os agentes conhecidos (deps.getAgent).
// Detalhes inventados documentados no relatório do bloco.
//
// _deps injetados_ (officeMcp NÃO importa db/ — testes herméticos via
// Fastify .inject() + fakes; o wiring real é no index.ts).

const JSONRPC_VERSION = "2.0";
// Versão do protocolo MCP devolvida no initialize quando o cliente não
// informa (negociação: ecoamos a do cliente quando presente).
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "orq-office";
const SERVER_VERSION = "1.0.0";

// ------------------------------------------------------------------- token --

let officeMcpToken: string | null = null;

// Token Bearer efêmero (singleton preguiçoso): boot (registro das rotas) e
// start do side-car (sync da config isolada) pedem o MESMO valor.
export function getOfficeMcpToken(): string {
  if (officeMcpToken === null) officeMcpToken = randomBytes(24).toString("base64url");
  return officeMcpToken;
}

// -------------------------------------------------------------------- deps --

export type OfficeMcpDeps = {
  scheduler: Pick<Scheduler, "delegateMessage" | "requestApproval">;
  // Fontes de dados (SQLite via index.ts; fakes nos testes).
  listAgents: () => AgentConfig[];
  listDemands: () => Demand[];
  getAgent: (id: string) => AgentConfig | undefined;
};

// ------------------------------------------------------------- ferramentas --

// Definições expostas no tools/list (inputSchema = JSON Schema; o motor
// valida/encaminha — aqui a validação efetiva é manual, ver callTool).
const OFFICE_TOOLS = [
  {
    name: "listar_agentes",
    description:
      "Lista os agentes da equipe (id, nome, papel e se está habilitado). Use antes de delegar para conferir o id do destinatário.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "delegar",
    description:
      "Delega uma tarefa a outro agente da equipe: o destinatário recebe a mensagem e trabalha nela como um chat normal. Em seguida ENCERRE o seu turno — o resultado volta como nova mensagem no seu chat quando o destinatário terminar (ou falhar). 'origem' é sempre o SEU próprio id.",
    inputSchema: {
      type: "object",
      properties: {
        agente: { type: "string", description: "id do agente destinatário (veja listar_agentes)" },
        mensagem: { type: "string", description: "tarefa/mensagem para o destinatário" },
        origem: { type: "string", description: "SEU id (agente que chama a tool)" },
      },
      required: ["agente", "mensagem", "origem"],
      additionalProperties: false,
    },
  },
  {
    name: "pedir_aprovacao",
    description:
      "Pede aprovação humana antes de seguir. Retorna na hora com approvalId; em seguida ENCERRE o turno (não espere nem faça polling) — a resposta humana chega como nova mensagem na mesma sessão. 'origem' é sempre o SEU próprio id.",
    inputSchema: {
      type: "object",
      properties: {
        origem: { type: "string", description: "SEU id (agente que chama a tool)" },
        pergunta: { type: "string", description: "o que precisa de aprovação" },
        contexto: { type: "string", description: "contexto adicional (opcional)" },
      },
      required: ["origem", "pergunta"],
      additionalProperties: false,
    },
  },
  {
    name: "listar_demandas",
    description: "Lista as demandas existentes (id, título e status).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function toolJson(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

// Erro de tool (convenção MCP): isError + mensagem — NÃO é erro JSON-RPC
// (o turno do agente continua; o modelo lê a mensagem e age).
function toolError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function parseDelegar(args: unknown): { agente: string; mensagem: string; origem: string } | null {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  const agente = readNonEmptyString(record.agente);
  const mensagem = readNonEmptyString(record.mensagem);
  const origem = readNonEmptyString(record.origem);
  if (!agente || !mensagem || !origem) return null;
  return { agente, mensagem, origem };
}

function parsePedirAprovacao(
  args: unknown,
): { origem: string; pergunta: string; contexto: string | null } | null {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  const origem = readNonEmptyString(record.origem);
  const pergunta = readNonEmptyString(record.pergunta);
  if (!origem || !pergunta) return null;
  const contexto = typeof record.contexto === "string" ? record.contexto.trim() : "";
  return { origem, pergunta, contexto: contexto === "" ? null : contexto };
}

// Dispatch das tools. `origem` é validado contra os agentes conhecidos antes
// de qualquer mutação (requestApproval/delegateMessage assumem ids válidos).
function callTool(name: string, args: unknown, deps: OfficeMcpDeps): ToolResult {
  switch (name) {
    case "listar_agentes": {
      const agents = deps.listAgents().map((agent) => ({
        id: agent.id,
        name: agent.name,
        roleTitle: agent.roleTitle,
        enabled: agent.enabled,
      }));
      return toolJson({ agents });
    }
    case "delegar": {
      const parsed = parseDelegar(args);
      if (!parsed) {
        return toolError("parâmetros inválidos: informe 'agente', 'mensagem' e 'origem' (strings não vazias)");
      }
      const origin = deps.getAgent(parsed.origem);
      if (!origin) {
        return toolError(`agente origem '${parsed.origem}' não existe — confira em listar_agentes`);
      }
      const target = deps.getAgent(parsed.agente);
      if (!target) {
        return toolError(`agente destino '${parsed.agente}' não existe — confira em listar_agentes`);
      }
      const result = deps.scheduler.delegateMessage({
        originAgentId: parsed.origem,
        targetAgentId: parsed.agente,
        content: parsed.mensagem,
      });
      if (!result.ok) return toolError(result.error ?? "falha ao delegar");
      return toolJson({ ok: true, messageId: result.messageId ?? null, agente: parsed.agente });
    }
    case "pedir_aprovacao": {
      const parsed = parsePedirAprovacao(args);
      if (!parsed) {
        return toolError("parâmetros inválidos: informe 'origem' e 'pergunta' (strings não vazias)");
      }
      const origin = deps.getAgent(parsed.origem);
      if (!origin) {
        return toolError(`agente origem '${parsed.origem}' não existe — confira em listar_agentes`);
      }
      const approval = deps.scheduler.requestApproval({
        agentId: parsed.origem,
        pergunta: parsed.pergunta,
        contexto: parsed.contexto,
      });
      return toolJson({
        ok: true,
        approvalId: approval.id,
        status: "pendente",
        instrucao:
          "Encerre este turno agora: não espere, não pergunte de novo, não faça polling. A resposta humana chega como nova mensagem na mesma sessão.",
      });
    }
    case "listar_demandas": {
      const demands = deps
        .listDemands()
        .map((demand) => ({ id: demand.id, title: demand.title, status: demand.status }));
      return toolJson({ demands });
    }
    default:
      return toolError(`tool desconhecida '${name}'`);
  }
}

// --------------------------------------------------------------- JSON-RPC --

type JsonRpcId = string | number | null;

function jsonRpcResult(id: JsonRpcId, result: unknown): unknown {
  return { jsonrpc: JSONRPC_VERSION, id, result };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): unknown {
  return { jsonrpc: JSONRPC_VERSION, id, error: { code, message } };
}

function bodyId(body: unknown): JsonRpcId {
  if (typeof body === "object" && body !== null) {
    const id = (body as { id?: unknown }).id;
    if (typeof id === "string" || typeof id === "number") return id;
  }
  return null;
}

// ------------------------------------------------------------------ rotas --

export function registerOfficeMcpRoutes(
  app: FastifyInstance,
  deps: OfficeMcpDeps,
  token: string = getOfficeMcpToken(),
): void {
  // Guard Bearer: TODOS os métodos exigem o token efêmero (Authorization:
  // Bearer <token>) — 401 + WWW-Authenticate caso contrário.
  const authorized = (authorization: string | undefined): boolean => {
    if (typeof authorization !== "string") return false;
    const prefix = "Bearer ";
    if (!authorization.startsWith(prefix)) return false;
    return authorization.slice(prefix.length) === token;
  };

  app.post("/mcp/office", async (request, reply) => {
    if (!authorized(request.headers.authorization)) {
      return reply
        .code(401)
        .header("WWW-Authenticate", "Bearer")
        .send(jsonRpcError(null, -32000, "Bearer token ausente ou inválido"));
    }

    const body = request.body as unknown;
    // Batch (array): o JSON-RPC 2.0 removo-o na revisão 2025-03 — recusado.
    if (Array.isArray(body)) {
      return reply.send(jsonRpcError(null, -32600, "Invalid Request: batch não suportado"));
    }
    if (typeof body !== "object" || body === null || typeof (body as { method?: unknown }).method !== "string") {
      return reply.send(jsonRpcError(bodyId(body), -32600, "Invalid Request"));
    }

    const { method, params } = body as { method: string; params?: unknown };
    const rawId = (body as { id?: unknown }).id;
    const id: JsonRpcId =
      typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    const paramsRecord = (typeof params === "object" && params !== null ? params : {}) as Record<
      string,
      unknown
    >;

    switch (method) {
      case "initialize": {
        // Negociação pragmática: ecoa a versão do cliente quando string; senão
        // default. O servidor é stateless (não guarda versão por sessão).
        const requestedVersion = readNonEmptyString(paramsRecord.protocolVersion);
        return reply.send(
          jsonRpcResult(id, {
            protocolVersion: requestedVersion ?? DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions:
              "Servidor office da equipe orq-open: delegação de tarefas e aprovação humana entre agentes.",
          }),
        );
      }
      case "ping":
        return reply.send(jsonRpcResult(id, {}));
      case "tools/list":
        return reply.send(jsonRpcResult(id, { tools: OFFICE_TOOLS }));
      case "tools/call": {
        const name = typeof paramsRecord.name === "string" ? paramsRecord.name : "";
        if (name === "") {
          return reply.send(jsonRpcError(id, -32602, "Invalid params: 'name' é obrigatório"));
        }
        try {
          return reply.send(jsonRpcResult(id, callTool(name, paramsRecord.arguments, deps)));
        } catch (error) {
          // Falha inesperada vira isError da tool (o agente lê e age), não
          // derruba a conversa JSON-RPC.
          return reply.send(jsonRpcResult(id, toolError(String(error))));
        }
      }
      default: {
        // Notificações (notifications/initialized, notifications/cancelled,
        // desconhecidas SEM id): 202 Accepted sem corpo (spec). Com id e
        // método desconhecido: erro JSON-RPC -32601.
        if (method.startsWith("notifications/") || id === null) {
          return reply.code(202).send();
        }
        return reply.send(jsonRpcError(id, -32601, `Method not found: ${method}`));
      }
    }
  });

  // Streamable HTTP stateless: sem canal SSE via GET (nem Mcp-Session-Id).
  // 405 é permitido pela spec; a validação ao vivo com o motor (v2.6.7)
  // confirma se o cliente remoto aceita (fallback: SSE mínimo).
  app.get("/mcp/office", async (request, reply) => {
    if (!authorized(request.headers.authorization)) {
      return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "Bearer token ausente ou inválido" });
    }
    return reply.code(405).send({ error: "MCP office é POST (Streamable HTTP stateless)" });
  });

  // Encerramento de sessão: stateless não tem sessão — 200 idempotente.
  app.delete("/mcp/office", async (request, reply) => {
    if (!authorized(request.headers.authorization)) {
      return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "Bearer token ausente ou inválido" });
    }
    return reply.code(200).send();
  });
}