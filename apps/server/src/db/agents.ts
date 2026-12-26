import type { AgentConfig, AgentState, CreateAgentInput, UpdateAgentInput } from "@orq-open/shared";
import { queryAll, queryGet, queryRun } from "./index.js";
import { toAgentConfig, type AgentRow } from "./mappers.js";

const AGENT_COLUMNS = `id, name, role_title, system_prompt, provider_id, model_id, reasoning_effort,
  allowed_tools, can_write_memory, desk_x, desk_y, desk_z, enabled, active_session_id, state,
  state_message, created_at, updated_at`;

export function listAgents(): AgentConfig[] {
  const rows = queryAll<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents ORDER BY rowid`);
  return rows.map(toAgentConfig);
}

export function getAgentById(id: string): AgentConfig | undefined {
  const row = queryGet<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, id);
  return row ? toAgentConfig(row) : undefined;
}

export function agentIdExists(id: string): boolean {
  const row = queryGet<{ n: number }>("SELECT COUNT(*) AS n FROM agents WHERE id = ?", id);
  return Number(row?.n ?? 0) > 0;
}

export function createAgent(input: CreateAgentInput): AgentConfig {
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO agents (id, name, role_title, system_prompt, provider_id, model_id, reasoning_effort,
       allowed_tools, can_write_memory, desk_x, desk_y, desk_z, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.name,
    input.roleTitle,
    input.systemPrompt,
    input.providerId ?? null,
    input.modelId ?? null,
    input.reasoningEffort ?? null,
    JSON.stringify(input.allowedTools ?? []),
    input.canWriteMemory ? 1 : 0,
    input.deskPosition?.x ?? 0,
    input.deskPosition?.y ?? 0,
    input.deskPosition?.z ?? 0,
    input.enabled === undefined ? 1 : input.enabled ? 1 : 0,
    now,
    now,
  );

  const created = getAgentById(input.id);
  if (!created) throw new Error(`Falha ao criar o agente '${input.id}'`);
  return created;
}

export function updateAgent(id: string, input: UpdateAgentInput): AgentConfig | undefined {
  const row = queryGet<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, id);
  if (!row) return undefined;

  const updated: AgentRow = {
    ...row,
    name: input.name ?? row.name,
    role_title: input.roleTitle ?? row.role_title,
    system_prompt: input.systemPrompt ?? row.system_prompt,
    provider_id: input.providerId === undefined ? row.provider_id : input.providerId,
    model_id: input.modelId === undefined ? row.model_id : input.modelId,
    reasoning_effort:
      input.reasoningEffort === undefined ? row.reasoning_effort : input.reasoningEffort,
    allowed_tools:
      input.allowedTools === undefined ? row.allowed_tools : JSON.stringify(input.allowedTools),
    can_write_memory:
      input.canWriteMemory === undefined ? row.can_write_memory : input.canWriteMemory ? 1 : 0,
    desk_x: input.deskPosition === undefined ? row.desk_x : input.deskPosition.x,
    desk_y: input.deskPosition === undefined ? row.desk_y : input.deskPosition.y,
    desk_z: input.deskPosition === undefined ? row.desk_z : input.deskPosition.z,
    enabled: input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0,
    updated_at: new Date().toISOString(),
  };

  queryRun(
    `UPDATE agents SET name = ?, role_title = ?, system_prompt = ?, provider_id = ?, model_id = ?,
       reasoning_effort = ?, allowed_tools = ?, can_write_memory = ?, desk_x = ?, desk_y = ?, desk_z = ?,
       enabled = ?, updated_at = ?
     WHERE id = ?`,
    updated.name,
    updated.role_title,
    updated.system_prompt,
    updated.provider_id,
    updated.model_id,
    updated.reasoning_effort,
    updated.allowed_tools,
    updated.can_write_memory,
    updated.desk_x,
    updated.desk_y,
    updated.desk_z,
    updated.enabled,
    updated.updated_at,
    id,
  );

  return toAgentConfig(updated);
}

export function deleteAgent(id: string): boolean {
  const result = queryRun("DELETE FROM agents WHERE id = ?", id);
  return Number(result.changes) > 0;
}

// Runtime do agente (scheduler): estado vivo + sessão de chat ativa.
// state_message = null limpa a mensagem; valores não informados são mantidos.
export function getAgentRuntime(
  id: string,
): { activeSessionId: string | null; state: AgentState; stateMessage: string | null } | undefined {
  const row = queryGet<AgentRow>(
    `SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`,
    id,
  );
  if (!row) return undefined;
  return {
    activeSessionId: row.active_session_id,
    state: toAgentConfig(row).state,
    stateMessage: row.state_message,
  };
}

export function setAgentRuntime(
  id: string,
  patch: { state?: AgentState; stateMessage?: string | null; activeSessionId?: string | null },
): void {
  const row = queryGet<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = ?`, id);
  if (!row) return;
  const next: AgentRow = {
    ...row,
    state: patch.state ?? row.state,
    state_message:
      patch.stateMessage === undefined ? row.state_message : patch.stateMessage,
    active_session_id:
      patch.activeSessionId === undefined ? row.active_session_id : patch.activeSessionId,
    updated_at: new Date().toISOString(),
  };
  queryRun(
    `UPDATE agents SET state = ?, state_message = ?, active_session_id = ?, updated_at = ? WHERE id = ?`,
    next.state,
    next.state_message,
    next.active_session_id,
    next.updated_at,
    id,
  );
}
