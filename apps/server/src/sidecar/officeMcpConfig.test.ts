import test from "node:test";
import assert from "node:assert/strict";
import {
  OFFICE_MCP_EXECUTION_TIMEOUT_MS,
  applyOfficeMcpConfig,
  buildOfficeMcpEntry,
  officeMcpUrl,
} from "./officeMcpConfig.js";

// Seção "mcp" da config isolada (servidor remoto `office`): formato validado
// contra o binário OpenCode v2.6.7 (Mcp.RemoteConfig sob `mcp.servers`) +
// mutação PURA idempotente (roda a cada start do side-car). Sem fs — o
// wrapper de leitura/escrita é o configGenerator.syncOfficeMcpConfig.

test("officeMcpUrl: host fixo 127.0.0.1 + porta da API", () => {
  assert.equal(officeMcpUrl(3100), "http://127.0.0.1:3100/mcp/office");
  assert.equal(officeMcpUrl(1), "http://127.0.0.1:1/mcp/office");
});

test("buildOfficeMcpEntry: formato remoto, Bearer no header, sem 'protocol'", () => {
  const entry = buildOfficeMcpEntry("http://127.0.0.1:3100/mcp/office", "tok123");
  assert.deepEqual(entry, {
    type: "remote",
    url: "http://127.0.0.1:3100/mcp/office",
    headers: { Authorization: "Bearer tok123" },
    oauth: false,
    timeout: { execution: OFFICE_MCP_EXECUTION_TIMEOUT_MS },
  });
  // 'protocol' omitido de propósito: default "auto" (o motor negocia o
  // transporte sozinho). timeout em ms (teto de turno longo).
  assert.equal("protocol" in entry, false);
  assert.equal(OFFICE_MCP_EXECUTION_TIMEOUT_MS, 900_000);
});

test("applyOfficeMcpConfig: cria mcp.servers sem tocar outras chaves", () => {
  const doc: Record<string, unknown> = { model: "x", theme: "y" };
  applyOfficeMcpConfig(doc, "http://u", "tok");
  const mcp = doc.mcp as Record<string, unknown>;
  assert.deepEqual(Object.keys(mcp), ["servers"]);
  const servers = mcp.servers as Record<string, { url?: string }>;
  assert.deepEqual(Object.keys(servers), ["office"]);
  assert.equal(servers.office?.url, "http://u");
  assert.equal(doc.model, "x");
  assert.equal(doc.theme, "y");
});

test("applyOfficeMcpConfig: preserva servidores irmãos e mcp.timeout, substitui só 'office'", () => {
  const doc: Record<string, unknown> = {
    mcp: {
      timeout: { startup: 45000 },
      servers: {
        github: { type: "remote", url: "https://gh" },
        outro: { type: "local" },
      },
    },
  };
  applyOfficeMcpConfig(doc, "http://u1", "tok1");
  applyOfficeMcpConfig(doc, "http://u2", "tok2"); // re-sync: substitui office
  type Servers = Record<string, { url?: string; headers?: { Authorization?: string } }>;
  const mcp = doc.mcp as { timeout?: { startup?: number }; servers: Servers };
  assert.deepEqual(Object.keys(mcp.servers).sort(), ["github", "office", "outro"]);
  assert.equal(mcp.servers.office?.url, "http://u2");
  assert.equal(mcp.servers.office?.headers?.Authorization, "Bearer tok2");
  assert.deepEqual(mcp.servers.github, { type: "remote", url: "https://gh" });
  assert.deepEqual(mcp.timeout, { startup: 45000 });
});

test("applyOfficeMcpConfig: remove sobra plana v1 'office' (nome é do bloco)", () => {
  // Sobra de versão antiga do gerador: `mcp.office` fora do schema v2 gera
  // diagnóstico "malformed" no motor — o re-sync deve apagá-la.
  const doc: Record<string, unknown> = {
    mcp: { office: { type: "remote", url: "http://velha" }, servers: {} },
  };
  applyOfficeMcpConfig(doc, "http://u", "tok");
  const mcp = doc.mcp as Record<string, unknown>;
  assert.equal("office" in mcp, false);
  assert.deepEqual(Object.keys(mcp.servers as object), ["office"]);
});

test("applyOfficeMcpConfig: mcp/servers inválidos (null/array/string/número) viram objeto novo", () => {
  for (const invalid of [null, [], "texto", 42]) {
    const doc: Record<string, unknown> = { mcp: invalid };
    applyOfficeMcpConfig(doc, "http://u", "tok");
    const mcp = doc.mcp as Record<string, unknown>;
    assert.deepEqual(Object.keys(mcp), ["servers"]);
    assert.deepEqual(Object.keys(mcp.servers as object), ["office"]);
  }
  // servers ausente/inválido dentro de mcp válido.
  for (const invalidServers of [undefined, null, "x"]) {
    const doc: Record<string, unknown> = { mcp: { servers: invalidServers } };
    applyOfficeMcpConfig(doc, "http://u", "tok");
    const mcp = doc.mcp as Record<string, unknown>;
    assert.deepEqual(Object.keys(mcp.servers as object), ["office"]);
  }
});
