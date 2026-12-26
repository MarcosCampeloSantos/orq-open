import { randomUUID } from "node:crypto";
import type { CreateDemandInput, Demand, TaskStatus } from "@orq-open/shared";
import { queryAll, queryGet, queryRun } from "./index.js";
import { toDemand, type DemandRow } from "./mappers.js";
import { listTasks } from "./tasks.js";

const DEMAND_COLUMNS = "id, title, description, status, workflow_id, repo_path, created_at, updated_at";

export function listDemands(): Demand[] {
  const rows = queryAll<DemandRow>(`SELECT ${DEMAND_COLUMNS} FROM demands ORDER BY rowid`);
  return rows.map(toDemand);
}

export function getDemand(id: string): Demand | undefined {
  const row = queryGet<DemandRow>(`SELECT ${DEMAND_COLUMNS} FROM demands WHERE id = ?`, id);
  return row ? toDemand(row) : undefined;
}

export function createDemand(input: CreateDemandInput, workflowId: string | null): Demand {
  const id = `dem_${randomUUID()}`;
  const now = new Date().toISOString();
  queryRun(
    `INSERT INTO demands (id, title, description, status, workflow_id, repo_path, created_at, updated_at)
     VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
    id,
    input.title,
    input.description ?? "",
    workflowId,
    input.repoPath ?? null,
    now,
    now,
  );
  const created = getDemand(id);
  if (!created) throw new Error(`Falha ao criar demanda '${input.title}'`);
  return created;
}

export function setDemandStatus(id: string, status: TaskStatus): void {
  queryRun(
    "UPDATE demands SET status = ?, updated_at = ? WHERE id = ?",
    status,
    new Date().toISOString(),
    id,
  );
}

// Status da demanda derivado das tasks:
// error > blocked > waiting_approval > running > queued; todas done -> done.
export function recomputeDemandStatus(demandId: string): Demand | undefined {
  const tasks = listTasks(demandId);
  const statuses = new Set(tasks.map((task) => task.status));
  let next: TaskStatus = "queued";
  if (statuses.has("error")) next = "error";
  else if (statuses.has("blocked")) next = "blocked";
  else if (statuses.has("waiting_approval")) next = "waiting_approval";
  else if (statuses.has("running")) next = "running";
  else if (tasks.length > 0 && tasks.every((task) => task.status === "done")) next = "done";

  const current = getDemand(demandId);
  if (current && current.status !== next) setDemandStatus(demandId, next);
  return getDemand(demandId);
}
