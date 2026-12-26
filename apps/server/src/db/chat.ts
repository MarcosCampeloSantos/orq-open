import { randomUUID } from "node:crypto";
import type { ChatMessage } from "@orq-open/shared";
import { queryAll, queryGet, queryRun } from "./index.js";
import { toChatMessage, type ChatMessageRow } from "./mappers.js";

const CHAT_COLUMNS = `id, agent_id, role, content, status, directory, created_at`;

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

export function createUserChatMessage(
  agentId: string,
  content: string,
  directory?: string | null,
): ChatMessage {
  const id = `chat_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO chat_messages (id, agent_id, role, content, status, directory, created_at)
     VALUES (?, ?, 'user', ?, 'pending', ?, ?)`,
    id,
    agentId,
    content,
    directory ?? null,
    now,
  );
  const created = getChatMessage(id);
  if (!created) throw new Error(`Falha ao criar mensagem de chat para '${agentId}'`);
  return created;
}

export function createAssistantChatMessage(
  agentId: string,
  content: string,
  status: "done" | "failed" = "done",
  directory?: string | null,
): ChatMessage {
  const id = `chat_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO chat_messages (id, agent_id, role, content, status, directory, created_at)
     VALUES (?, ?, 'assistant', ?, ?, ?, ?)`,
    id,
    agentId,
    content,
    status,
    directory ?? null,
    now,
  );
  const created = getChatMessage(id);
  if (!created) throw new Error(`Falha ao criar mensagem assistant para '${agentId}'`);
  return created;
}

export function setChatMessageStatus(id: string, status: string): void {
  queryRun("UPDATE chat_messages SET status = ? WHERE id = ?", status, id);
}
