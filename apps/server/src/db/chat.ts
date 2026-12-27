import { randomUUID } from "node:crypto";
import type { ChatActivityItem, ChatMessage } from "@orq-open/shared";
import { queryAll, queryGet, queryRun } from "./index.js";
import { toChatMessage, type ChatMessageRow } from "./mappers.js";

const CHAT_COLUMNS = `id, agent_id, role, content, status, directory, created_at,
  reasoning, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_total,
  activities_json, duration_ms, queue_wait_ms, origin_agent_id`;

export function listChatMessages(agentId: string): ChatMessage[] {
  const rows = queryAll<ChatMessageRow>(
    `SELECT ${CHAT_COLUMNS} FROM chat_messages WHERE agent_id = ? ORDER BY created_at, rowid`,
    agentId,
  );
  return rows.map(toChatMessage);
}

export function getChatMessage(id: string): ChatMessage | undefined {
  const row = queryGet<ChatMessageRow>(`SELECT ${CHAT_COLUMNS} FROM chat_messages WHERE id = ?`, id);
  return row ? toChatMessage(row) : undefined;
}

// Mensagem do usuário pendiente de processamento (hidratação da fila no boot).
export function listPendingChatMessages(): ChatMessage[] {
  const rows = queryAll<ChatMessageRow>(
    `SELECT ${CHAT_COLUMNS} FROM chat_messages
      WHERE role = 'user' AND status = 'pending'
      ORDER BY created_at, rowid`,
  );
  return rows.map(toChatMessage);
}

// Delegações pendentes (origem -> alvo): mensagens user criadas pela tool
// `delegar` (origin_agent_id preenchido) que o alvo AINDA não processou
// (status 'pending' cobre fila E turno em andamento). Base da espera
// 'delegation' do scheduler — derivada do SQLite a cada tick, sobrevive a
// restart (sem tracker em memória). Agrupada por par (origem, alvo).
export type PendingDelegation = { originAgentId: string; targetAgentId: string; count: number };

export function listPendingDelegations(): PendingDelegation[] {
  const rows = queryAll<{ origin_agent_id: string; agent_id: string; n: number }>(
    `SELECT origin_agent_id, agent_id, COUNT(*) AS n
       FROM chat_messages
      WHERE role = 'user' AND status = 'pending' AND origin_agent_id IS NOT NULL
      GROUP BY origin_agent_id, agent_id`,
  );
  return rows.map((row) => ({
    originAgentId: row.origin_agent_id,
    targetAgentId: row.agent_id,
    count: Number(row.n),
  }));
}

// originAgentId (v9): agente que delegou a mensagem (tool `delegar` do MCP
// office) — gravado em origin_agent_id; mensagens humanas diretas passam null.
export function createUserChatMessage(
  agentId: string,
  content: string,
  directory?: string | null,
  originAgentId?: string | null,
): ChatMessage {
  const id = `chat_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO chat_messages (id, agent_id, role, content, status, directory, created_at,
       origin_agent_id)
     VALUES (?, ?, 'user', ?, 'pending', ?, ?, ?)`,
    id,
    agentId,
    content,
    directory ?? null,
    now,
    originAgentId ?? null,
  );
  const created = getChatMessage(id);
  if (!created) throw new Error(`Falha ao criar mensagem de chat para '${agentId}'`);
  return created;
}

// Detalhes opcionais da mensagem assistant. v6: reasoning em streaming e
// tokens reais reportados pelo motor. v7 (Fase 1): atividades detalhadas do
// turno + tempos em ms (fila = espera para o turno começar; duração = turno).
// NULL = motor não reportou / turno sem atividades (nunca inventar estimativa:
// sem dado, coluna fica NULL e a UI omite o rodapé).
export type AssistantMessageDetails = {
  reasoning?: string | null;
  tokensInput?: number | null;
  tokensOutput?: number | null;
  tokensReasoning?: number | null;
  tokensCacheRead?: number | null;
  tokensTotal?: number | null;
  activities?: ChatActivityItem[] | null;
  durationMs?: number | null;
  queueWaitMs?: number | null;
};

export function createAssistantChatMessage(
  agentId: string,
  content: string,
  status: "done" | "failed" = "done",
  directory?: string | null,
  details: AssistantMessageDetails = {},
): ChatMessage {
  const id = `chat_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO chat_messages
       (id, agent_id, role, content, status, directory, created_at,
        reasoning, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_total,
        activities_json, duration_ms, queue_wait_ms)
     VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    agentId,
    content,
    status,
    directory ?? null,
    now,
    details.reasoning ?? null,
    details.tokensInput ?? null,
    details.tokensOutput ?? null,
    details.tokensReasoning ?? null,
    details.tokensCacheRead ?? null,
    details.tokensTotal ?? null,
    // Lista vazia -> NULL (turno sem atividades registradas).
    details.activities && details.activities.length > 0
      ? JSON.stringify(details.activities)
      : null,
    details.durationMs ?? null,
    details.queueWaitMs ?? null,
  );
  const created = getChatMessage(id);
  if (!created) throw new Error(`Falha ao criar mensagem assistant para '${agentId}'`);
  return created;
}

export function setChatMessageStatus(id: string, status: string): void {
  queryRun("UPDATE chat_messages SET status = ? WHERE id = ?", status, id);
}

// Mensagem de sistema (Fase 3): divisores de sessão do histórico
// ("— Nova sessão —" / "— Contexto compactado —"). role TEXT sem CHECK na
// migration v1 — 'system' não exige alteração de schema. status 'done'
// (divisor não tem ciclo de vida). listPendingChatMessages só coleta
// role='user': marcador NUNCA entra na fila do scheduler.
export function createSystemChatMessage(
  agentId: string,
  content: string,
  directory?: string | null,
): ChatMessage {
  const id = `chat_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO chat_messages (id, agent_id, role, content, status, directory, created_at)
     VALUES (?, ?, 'system', ?, 'done', ?, ?)`,
    id,
    agentId,
    content,
    directory ?? null,
    now,
  );
  const created = getChatMessage(id);
  if (!created) throw new Error(`Falha ao criar mensagem de sistema para '${agentId}'`);
  return created;
}
