import Fastify from "fastify";
import test from "node:test";
import assert from "node:assert/strict";
import type { AgentConfig, Demand } from "@orq-open/shared";
import { getOfficeMcpToken, registerOfficeMcpRoutes, type OfficeMcpDeps } from "./officeMcp.js";

// Servidor MCP office (Streamable HTTP stateless, handcraft): guard Bearer,
// JSON-RPC (initialize/ping/tools/list/tools/call + notificações 202), as 4
// tools com validação manual e os métodos HTTP (GET 405 / DELETE 200).
// Fakes puros — o módulo NÃO importa db/ (hermético via .inject()).

const TOKEN = "tok_teste_office";

function agent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: "ag1",
    name: "Agente Um",
    roleTitle: "Tech Lead",
    systemPrompt: "prompt",
    providerId: null,
    modelId: null,
    reasoningEffort: null,
    allowedTools: [],
    canWriteMemory: false,
    deskPosition: { x: 0, y: 0, z: 0 },
    enabled: true,
    state: "idle",
    stateMessage: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function demand(overrides: Partial<Demand> = {}): Demand {
  return {
    id: "dem1",
    title: "Demanda um",
    description: "descrição",
    status: "queued",
    workflowId: null,
    repoPath: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

type FakeDeps = {
  deps: OfficeMcpDeps;
  delegateCalls: { originAgentId: string; targetAgentId: string; content: string }[];
  approvalCalls: { agentId: string; pergunta: string; contexto: string | null }[];
};

function makeDeps(overrides: { agents?: AgentConfig[] } = {}): FakeDeps {
  const agents =
    overrides.agents ??
    [agent(), agent({ id: "ag2", name: "Agente Dois", enabled: false })];
  const delegateCalls: FakeDeps["delegateCalls"] = [];
  const approvalCalls: FakeDeps["approvalCalls"] = [];
  const scheduler: OfficeMcpDeps["scheduler"] = {
    delegateMessage(input) {
      delegateCalls.push(input);
      return { ok: true, messageId: `chat_${delegateCalls.length}` };
    },
    requestApproval(input) {
      approvalCalls.push(input);
      return {
        id: `appr_${approvalCalls.length}`,
        agentId: input.agentId,
        sessionId: null,
        pergunta: input.pergunta,
        contexto: input.contexto,
        directory: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
    },
  };
  return {
    deps: {
      scheduler,
      listAgents: () => agents,
      listDemands: () => [demand()],
      getAgent: (id) => agents.find((a) => a.id === id),
    },
    delegateCalls,
    approvalCalls,
  };
}

async function buildApp(overrides: { agents?: AgentConfig[] } = {}) {
  const fake = makeDeps(overrides);
  const app = Fastify();
  registerOfficeMcpRoutes(app, fake.deps, TOKEN);
  await app.ready();
  return { app, fake };
}

function post(body: object, authorization: string | null = `Bearer ${TOKEN}`) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (authorization !== null) headers.authorization = authorization;
  return { method: "POST", url: "/mcp/office", headers, payload: body };
}

function callTool(name: string, args: unknown, id = 1) {
  return post({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
}

function authHeader(method: "GET" | "DELETE", authorization: string | null = `Bearer ${TOKEN}`) {
  const headers: Record<string, string> = {};
  if (authorization !== null) headers.authorization = authorization;
  return { method, url: "/mcp/office", headers };
}

test("getOfficeMcpToken: singleton estável e não vazio", () => {
  const first = getOfficeMcpToken();
  assert.equal(getOfficeMcpToken(), first);
  assert.ok(first.length >= 32);
});

test("guard Bearer: 401 + WWW-Authenticate sem/errado token (POST/GET/DELETE)", async () => {
  const { app } = await buildApp();
  try {
    const semToken = await app.inject(post({ jsonrpc: "2.0", id: 1, method: "ping" }, null));
    assert.equal(semToken.statusCode, 401);
    assert.equal(semToken.headers["www-authenticate"], "Bearer");
    const corpo = JSON.parse(semToken.body) as { error: { code: number } };
    assert.equal(corpo.error.code, -32000);

    const errado = await app.inject(post({ jsonrpc: "2.0", id: 1, method: "ping" }, "Bearer errado"));
    assert.equal(errado.statusCode, 401);

    assert.equal((await app.inject(authHeader("GET", null))).statusCode, 401);
    assert.equal((await app.inject(authHeader("DELETE", "Bearer x"))).statusCode, 401);
  } finally {
    await app.close();
  }
});

test("initialize: ecoa protocolVersion do cliente; default quando ausente", async () => {
  const { app } = await buildApp();
  try {
    const comVersao = await app.inject(
      post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    );
    const r1 = JSON.parse(comVersao.body).result;
    assert.equal(r1.protocolVersion, "2025-03-26");
    assert.equal(r1.serverInfo.name, "orq-office");
    assert.deepEqual(r1.capabilities, { tools: { listChanged: false } });

    const semVersao = await app.inject(post({ jsonrpc: "2.0", id: 2, method: "initialize" }));
    assert.equal(JSON.parse(semVersao.body).result.protocolVersion, "2025-06-18");
  } finally {
    await app.close();
  }
});

test("ping e tools/list: 4 tools com schemas", async () => {
  const { app } = await buildApp();
  try {
    const ping = await app.inject(post({ jsonrpc: "2.0", id: 1, method: "ping" }));
    assert.deepEqual(JSON.parse(ping.body).result, {});

    const list = await app.inject(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    const tools = JSON.parse(list.body).result.tools as {
      name: string;
      inputSchema: { required?: string[] };
    }[];
    assert.deepEqual(
      tools.map((t) => t.name),
      ["listar_agentes", "delegar", "pedir_aprovacao", "listar_demandas"],
    );
    const delegar = tools.find((t) => t.name === "delegar");
    assert.deepEqual(delegar?.inputSchema.required, ["agente", "mensagem", "origem"]);
  } finally {
    await app.close();
  }
});

test("delegar: mapeia args, valida origem/destino e propaga erro do scheduler", async () => {
  const { app, fake } = await buildApp();
  try {
    const ok = await app.inject(
      callTool("delegar", { agente: "ag2", mensagem: "Revise o PR", origem: "ag1" }),
    );
    assert.deepEqual(fake.delegateCalls, [
      { originAgentId: "ag1", targetAgentId: "ag2", content: "Revise o PR" },
    ]);
    const saida = JSON.parse(ok.body).result;
    assert.equal(saida.isError, undefined);
    assert.equal(JSON.parse(saida.content[0].text).messageId, "chat_1");

    // Parâmetros inválidos (mensagem vazia; origem ausente): nada mutado.
    const invalido = await app.inject(callTool("delegar", { agente: "ag2", mensagem: "  " }));
    assert.equal(JSON.parse(invalido.body).result.isError, true);
    assert.equal(fake.delegateCalls.length, 1);

    // Origem desconhecida.
    const origemErrada = await app.inject(
      callTool("delegar", { agente: "ag2", mensagem: "x", origem: "fantasma" }),
    );
    assert.match(JSON.parse(origemErrada.body).result.content[0].text, /origem 'fantasma'/);

    // Destino desconhecido.
    const destinoErrado = await app.inject(
      callTool("delegar", { agente: "fantasma", mensagem: "x", origem: "ag1" }),
    );
    assert.match(JSON.parse(destinoErrado.body).result.content[0].text, /destino 'fantasma'/);
    assert.equal(fake.delegateCalls.length, 1);
  } finally {
    await app.close();
  }
});

test("delegar: falha do scheduler vira isError (não erro JSON-RPC)", async () => {
  const app = Fastify();
  registerOfficeMcpRoutes(
    app,
    {
      scheduler: {
        delegateMessage: () => ({ ok: false, error: "agente 'ag2' está desabilitado" }),
        requestApproval: () => {
          throw new Error("não deveria ser chamada");
        },
      },
      listAgents: () => [],
      listDemands: () => [],
      getAgent: (id) => (id === "ag1" || id === "ag2" ? agent({ id }) : undefined),
    },
    TOKEN,
  );
  await app.ready();
  try {
    const res = await app.inject(callTool("delegar", { agente: "ag2", mensagem: "x", origem: "ag1" }));
    const result = JSON.parse(res.body).result;
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "agente 'ag2' está desabilitado");
  } finally {
    await app.close();
  }
});

test("pedir_aprovacao: responde na hora com approvalId + instrução de encerrar", async () => {
  const { app, fake } = await buildApp();
  try {
    const res = await app.inject(
      callTool("pedir_aprovacao", { origem: "ag1", pergunta: "Pode publicar?" }),
    );
    assert.deepEqual(fake.approvalCalls, [
      { agentId: "ag1", pergunta: "Pode publicar?", contexto: null },
    ]);
    const result = JSON.parse(res.body).result;
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.approvalId, "appr_1");
    assert.equal(payload.status, "pendente");
    assert.match(payload.instrucao, /Encerre este turno agora/);

    // contexto opcional: string -> trim; só espaços -> null.
    await app.inject(callTool("pedir_aprovacao", { origem: "ag1", pergunta: "p", contexto: "  ctx  " }));
    await app.inject(callTool("pedir_aprovacao", { origem: "ag1", pergunta: "p", contexto: "   " }));
    assert.deepEqual(
      fake.approvalCalls.map((c) => c.contexto),
      [null, "ctx", null],
    );

    // Inválidos / origem desconhecida: nada registrado.
    const invalido = await app.inject(callTool("pedir_aprovacao", { origem: "ag1" }));
    assert.equal(JSON.parse(invalido.body).result.isError, true);
    const fantasma = await app.inject(
      callTool("pedir_aprovacao", { origem: "fantasma", pergunta: "p" }),
    );
    assert.match(JSON.parse(fantasma.body).result.content[0].text, /origem 'fantasma'/);
    assert.equal(fake.approvalCalls.length, 3);
  } finally {
    await app.close();
  }
});

test("listar_agentes/listar_demandas: mapeiam campos públicos", async () => {
  const { app } = await buildApp();
  try {
    const res = await app.inject(callTool("listar_agentes", {}));
    const payload = JSON.parse(JSON.parse(res.body).result.content[0].text);
    assert.deepEqual(payload.agents, [
      { id: "ag1", name: "Agente Um", roleTitle: "Tech Lead", enabled: true },
      { id: "ag2", name: "Agente Dois", roleTitle: "Tech Lead", enabled: false },
    ]);

    const dem = await app.inject(callTool("listar_demandas", {}));
    const pd = JSON.parse(JSON.parse(dem.body).result.content[0].text);
    assert.deepEqual(pd.demands, [{ id: "dem1", title: "Demanda um", status: "queued" }]);
  } finally {
    await app.close();
  }
});

test("tool desconhecida: isError com mensagem clara", async () => {
  const { app } = await buildApp();
  try {
    const res = await app.inject(callTool("fazer_cafe", {}));
    const result = JSON.parse(res.body).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /tool desconhecida 'fazer_cafe'/);
  } finally {
    await app.close();
  }
});

test("JSON-RPC: batch, corpo sem method, método desconhecido e notificações", async () => {
  const { app } = await buildApp();
  try {
    // Batch (array): removido na revisão 2025-03 -> -32600.
    const batch = await app.inject(post([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    assert.equal(JSON.parse(batch.body).error.code, -32600);

    // Corpo sem method: -32600.
    const semMethod = await app.inject(post({ jsonrpc: "2.0", id: 1 }));
    assert.equal(JSON.parse(semMethod.body).error.code, -32600);

    // Método desconhecido COM id: -32601.
    const desconhecido = await app.inject(post({ jsonrpc: "2.0", id: 9, method: "resources/list" }));
    assert.equal(JSON.parse(desconhecido.body).error.code, -32601);

    // tools/call sem name: -32602.
    const semName = await app.inject(post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {} }));
    assert.equal(JSON.parse(semName.body).error.code, -32602);

    // Notificação (sem id): 202 sem corpo.
    const notif = await app.inject(post({ jsonrpc: "2.0", method: "notifications/initialized" }));
    assert.equal(notif.statusCode, 202);
    assert.equal(notif.body, "");

    // Método desconhecido SEM id (notificação-style): 202.
    const semId = await app.inject(post({ jsonrpc: "2.0", method: "algo/random" }));
    assert.equal(semId.statusCode, 202);
  } finally {
    await app.close();
  }
});

test("GET -> 405 e DELETE -> 200 (stateless, sem sessão; DELETE idempotente)", async () => {
  const { app } = await buildApp();
  try {
    const get = await app.inject(authHeader("GET"));
    assert.equal(get.statusCode, 405);
    const del = await app.inject(authHeader("DELETE"));
    assert.equal(del.statusCode, 200);
    const del2 = await app.inject(authHeader("DELETE"));
    assert.equal(del2.statusCode, 200);
  } finally {
    await app.close();
  }
});
