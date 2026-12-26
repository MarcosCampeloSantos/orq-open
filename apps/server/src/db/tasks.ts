import { randomUUID } from "node:crypto";
import type { Task, TaskStatus } from "@orq-open/shared";
import { queryAll, queryGet, queryRun } from "./index.js";
import { toTask, type TaskRow } from "./mappers.js";

const TASK_COLUMNS = `id, demand_id, step_key, agent_id, status, result, priority, feedback,
  started_at, finished_at, error_message, created_at, updated_at`;

export function listTasks(demandId: string): Task[] {
  const rows = queryAll<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE demand_id = ? ORDER BY rowid`,
    demandId,
  );
  return rows.map(toTask);
}

export function getTask(id: string): Task | undefined {
  const row = queryGet<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);
  return row ? toTask(row) : undefined;
}

export function createTask(
  demandId: string,
  stepKey: string,
  agentId: string | null,
  initialStatus: TaskStatus = "queued",
): Task {
  const id = `task_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO tasks (id, demand_id, step_key, agent_id, status, result, priority,
       feedback, started_at, finished_at, error_message, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, NULL, NULL, NULL, ?, ?)`,
    id,
    demandId,
    stepKey,
    agentId,
    initialStatus,
    now,
    now,
  );
  const created = getTask(id);
  if (!created) throw new Error(`Falha ao criar task '${stepKey}' da demanda '${demandId}'`);
  return created;
}

// Fila do scheduler: tasks 'queued' (prioridade maior primeiro, depois mais antigas).
export function listQueuedTasks(): Task[] {
  const rows = queryAll<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE status = 'queued'
      ORDER BY priority DESC, created_at, rowid`,
  );
  return rows.map(toTask);
}

// Gates de aprovação humana: o Orchestrator nasce task 'waiting_approval'
// quando o step exige aprovação (antes de começar). O scheduler deriva a
// espera 'approval' ("aguardando sua aprovação") a partir daqui.
export function listWaitingApprovalTasks(): Task[] {
  const rows = queryAll<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM tasks WHERE status = 'waiting_approval' ORDER BY rowid`,
  );
  return rows.map(toTask);
}

export type TaskStatusPatch = {
  status?: TaskStatus;
  result?: string | null;
  errorMessage?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  feedback?: string | null;
};

export function updateTask(id: string, patch: TaskStatusPatch): Task | undefined {
  const row = queryGet<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);
  if (!row) return undefined;
  const next: TaskRow = {
    ...row,
    status: patch.status ?? row.status,
    result: patch.result === undefined ? row.result : patch.result,
    error_message: patch.errorMessage === undefined ? row.error_message : patch.errorMessage,
    started_at: patch.startedAt === undefined ? row.started_at : patch.startedAt,
    finished_at: patch.finishedAt === undefined ? row.finished_at : patch.finishedAt,
    feedback: patch.feedback === undefined ? row.feedback : patch.feedback,
    updated_at: new Date().toISOString(),
  };
  queryRun(
    `UPDATE tasks SET status = ?, result = ?, error_message = ?, started_at = ?, finished_at = ?,
       feedback = ?, updated_at = ?
     WHERE id = ?`,
    next.status,
    next.result,
    next.error_message,
    next.started_at,
    next.finished_at,
    next.feedback,
    next.updated_at,
    id,
  );
  return toTask(next);
}

// Recuperação pós-crash: tasks 'running' voltam para 'queued' no boot.
export function requeueRunningTasks(): number {
  const result = queryRun("UPDATE tasks SET status = 'queued', updated_at = ? WHERE status = 'running'",
    new Date().toISOString(),
  );
  return Number(result.changes);
}
