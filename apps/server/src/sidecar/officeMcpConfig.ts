// Seção "mcp" da config isolada (Bloco 1 — servidor MCP office): mutação PURA
// (sem fs/SQLite) para testes herméticos; o wrapper de leitura/escrita atômica
// é configGenerator.syncOfficeMcpConfig. FORMATO REAL validado contra o
// binário OpenCode v2.6.7 (packages/schema/src/mcp.ts): servidores v2 vivem
// sob `mcp.servers.<nome>` — a forma plana v1 (`mcp.<nome>`) é decodizada
// pelo schema LEGADO (ConfigMCPV1.Info) e uma entrada v2 lá dentro falha com
// "skipped malformed recognized value" (diagnóstico de normalização do motor).
// Entrada = Mcp.RemoteConfig: {type:"remote", url, headers, oauth,
// timeout:{execution}} — a chave "protocol" é OMITIDA de propósito (Mcp.Protocol
// default "auto": o motor tenta server/discover da revisão 2026-07-28 e cai no
// handshake "legacy" quando o servidor não responde — é o nosso caso).
// timeout.execution em MILISSEGUNDOS (900s = teto de um turno longo).

export type OfficeMcpEntry = {
  type: "remote";
  url: string;
  headers: { Authorization: string };
  oauth: false;
  timeout: { execution: number };
};

// Teto de execução de uma tool call do MCP office (ms): turnos de agente são
// longos (WAIT_TIMEOUT_MS do scheduler = 15 min) — o timeout do cliente MCP
// precisa comportá-los sem abortar a tool no meio.
export const OFFICE_MCP_EXECUTION_TIMEOUT_MS = 900_000;

// URL do endpoint MCP office no app: host fixo 127.0.0.1 (motor e app
// convivem na mesma máquina) + porta da API (PORT/default 3100 — mesmo valor
// dos guardrails de runtime).
export function officeMcpUrl(apiPort: number): string {
  return `http://127.0.0.1:${apiPort}/mcp/office`;
}

export function buildOfficeMcpEntry(url: string, token: string): OfficeMcpEntry {
  return {
    type: "remote",
    url,
    headers: { Authorization: `Bearer ${token}` },
    oauth: false,
    timeout: { execution: OFFICE_MCP_EXECUTION_TIMEOUT_MS },
  };
}

// Read-modify-write de `mcp.servers`: substitui APENAS a entrada "office"
// (outros servidores — e chaves irmãs como `mcp.timeout` — são preservados).
// Idempotente: roda a cada start do side-car.
export function applyOfficeMcpConfig(doc: Record<string, unknown>, url: string, token: string): void {
  const existing: unknown = doc.mcp;
  const mcp: Record<string, unknown> = isPlainRecord(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  const existingServers: unknown = mcp.servers;
  const servers: Record<string, unknown> = isPlainRecord(existingServers)
    ? { ...(existingServers as Record<string, unknown>) }
    : {};
  servers.office = buildOfficeMcpEntry(url, token);
  mcp.servers = servers;
  // Limpa sobra da forma plana v1 (`mcp.office`) gravada por versões antigas
  // deste gerador: o nome "office" é do servidor deste bloco, e a entrada
  // plana fora do schema v1 gera diagnóstico "malformed" no motor a cada boot.
  delete mcp.office;
  doc.mcp = mcp;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
