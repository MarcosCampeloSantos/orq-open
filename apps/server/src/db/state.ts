import {
  APP_NAME,
  SCHEMA_VERSION,
  type AppStateSnapshot,
} from "@orq-open/shared";
import { queryAll } from "./index.js";
import {
  toAgentConfig,
  toDemand,
  toProviderPublic,
  toTask,
  toWorkflow,
  type AgentRow,
  type DemandRow,
  type ProviderRow,
  type TaskRow,
  type WorkflowRow,
} from "./mappers.js";

const PROVIDER_COLUMNS = `id, name, source, protocol, kind, base_url, api_key, models,
  max_concurrency, configured, enabled, created_at, updated_at`;

const AGENT_COLUMNS = `id, name, role_title, system_prompt, provider_id, model_id, reasoning_effort,
  allowed_tools, can_write_memory, desk_x, desk_y, desk_z, enabled, active_session_id, state,
  state_message, created_at, updated_at`;

const WORKFLOW_COLUMNS = "id, name, steps, is_default, created_at, updated_at";

const DEMAND_COLUMNS = "id, title, description, status, workflow_id, repo_path, created_at, updated_at";

const TASK_COLUMNS = `id, demand_id, step_key, agent_id, status, result, priority, feedback,
  started_at, finished_at, error_message, created_at, updated_at`;

export function buildStateSnapshot(): AppStateSnapshot {
  return {
    appName: APP_NAME,
    schemaVersion: SCHEMA_VERSION,
    providers: queryAll<ProviderRow>(`SELECT ${PROVIDER_COLUMNS} FROM providers ORDER BY rowid`).map(
      toProviderPublic,
    ),
    agents: queryAll<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents ORDER BY rowid`).map(
      toAgentConfig,
    ),
    workflows: queryAll<WorkflowRow>(`SELECT ${WORKFLOW_COLUMNS} FROM workflows ORDER BY rowid`).map(
      toWorkflow,
    ),
    demands: queryAll<DemandRow>(`SELECT ${DEMAND_COLUMNS} FROM demands ORDER BY rowid`).map(
      toDemand,
    ),
    tasks: queryAll<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks ORDER BY rowid`).map(toTask),
  };
}
