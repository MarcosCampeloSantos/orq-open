import type { Workflow } from "@orq-open/shared";
import { queryGet } from "./index.js";
import { toWorkflow, type WorkflowRow } from "./mappers.js";

const WORKFLOW_COLUMNS = "id, name, steps, is_default, created_at, updated_at";

export function getWorkflowById(id: string): Workflow | undefined {
  const row = queryGet<WorkflowRow>(
    `SELECT ${WORKFLOW_COLUMNS} FROM workflows WHERE id = ?`,
    id,
  );
  return row ? toWorkflow(row) : undefined;
}

export function getDefaultWorkflow(): Workflow | undefined {
  const row = queryGet<WorkflowRow>(
    `SELECT ${WORKFLOW_COLUMNS} FROM workflows WHERE is_default = 1 ORDER BY rowid LIMIT 1`,
  );
  return row ? toWorkflow(row) : undefined;
}
