import { randomBytes } from "node:crypto";
import type { Workflow, WorkflowStep } from "@orq-open/shared";
import { db, queryAll, queryGet, queryRun } from "./index.js";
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

// Histórico de versões (mais antigas primeiro); a padrão é a de is_default=1.
export function listWorkflows(): Workflow[] {
  const rows = queryAll<WorkflowRow>(
    `SELECT ${WORKFLOW_COLUMNS} FROM workflows ORDER BY rowid`,
  );
  return rows.map(toWorkflow);
}

// Salva uma NOVA versão do workflow padrão: insere linha nova com
// is_default=1 e rebaixa as anteriores para is_default=0. Linhas antigas
// NUNCA são sobrescritas — demandas em andamento guardam workflow_id do
// snapshot original e continuam funcionando. Transação tudo-ou-nada.
export function saveDefaultWorkflowVersion(name: string, steps: WorkflowStep[]): Workflow {
  const now = new Date().toISOString();
  const id = `wf-${randomBytes(4).toString("hex")}`;
  db.exec("BEGIN");
  try {
    queryRun(
      "UPDATE workflows SET is_default = 0, updated_at = ? WHERE is_default = 1",
      now,
    );
    queryRun(
      `INSERT INTO workflows (id, name, steps, is_default, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
      id,
      name,
      JSON.stringify(steps),
      now,
      now,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { id, name, steps, isDefault: true, createdAt: now, updatedAt: now };
}
