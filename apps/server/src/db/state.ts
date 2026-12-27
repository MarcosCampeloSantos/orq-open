import {
  APP_NAME,
  SCHEMA_VERSION,
  type AppStateSnapshot,
  type ApprovalRequest,
  type PermissionRequest,
  type QuestionForm,
} from "@orq-open/shared";
import { listProviderPublic } from "../services/modelCatalog.js";
import { queryAll } from "./index.js";
import { getSettingsSnapshot } from "./settings.js";
import {
  toAgentConfig,
  toDemand,
  toTask,
  toWorkflow,
  type AgentRow,
  type DemandRow,
  type TaskRow,
  type WorkflowRow,
} from "./mappers.js";

const AGENT_COLUMNS = `id, name, role_title, system_prompt, provider_id, model_id, reasoning_effort,
  allowed_tools, can_write_memory, desk_x, desk_y, desk_z, enabled, active_session_id, state,
  state_message, created_at, updated_at`;

const WORKFLOW_COLUMNS = "id, name, steps, is_default, created_at, updated_at";

const DEMAND_COLUMNS = "id, title, description, status, workflow_id, repo_path, created_at, updated_at";

const TASK_COLUMNS = `id, demand_id, step_key, agent_id, status, result, priority, feedback,
  started_at, finished_at, error_message, created_at, updated_at`;

// Interações ao vivo para o snapshot (scheduler.listAllPendingInteractions):
// getter OPCIONAL — chamadas sem ele (testes, scripts) recebem objetos vazios.
export type SnapshotInteractions = {
  pendingPermissions: Record<string, PermissionRequest[]>;
  pendingForms: Record<string, QuestionForm[]>;
  // Aprovações inline (approvalTracker.ts — MCP office `pedir_aprovacao`):
  // sobrevivem ao fim do turno até resposta humana; voláteis no restart.
  pendingApprovals: Record<string, ApprovalRequest[]>;
};

// v3: providers NÃO vêm mais do SQLite — a fonte única é a config isolada do
// motor + catálogo carregado + metadados próprios (services/modelCatalog.ts).
// Motor offline -> último snapshot bom (cache do modelCatalog) ou lista vazia.
export async function buildStateSnapshot(
  interactions?: () => SnapshotInteractions,
): Promise<AppStateSnapshot> {
  const live = interactions?.() ?? {
    pendingPermissions: {},
    pendingForms: {},
    pendingApprovals: {},
  };
  return {
    appName: APP_NAME,
    schemaVersion: SCHEMA_VERSION,
    providers: await listProviderPublic(),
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
    // Checagem 100% passiva do cofre (fs.stat/fs.access — nunca cria arquivo).
    settings: getSettingsSnapshot(),
    // Interações ao vivo (memória do scheduler — interactionTracker.ts +
    // approvalTracker.ts).
    pendingPermissions: live.pendingPermissions,
    pendingForms: live.pendingForms,
    pendingApprovals: live.pendingApprovals,
  };
}
