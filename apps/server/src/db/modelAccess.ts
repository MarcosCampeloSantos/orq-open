import { queryAll, queryRun } from "./index.js";

// v5: resultado da verificação de acesso por modelo (sonda mínima: a conta/
// credencial atual pode usar o modelo?). A listagem pública de modelos não
// filtra por conta — só a requisição de uso revela (402 saldo, 429 cota,
// 401/403 permissão). `detail` guarda o motivo do gateway (tooltip da UI),
// nunca segredos.

export type ModelAccessStatus = "ok" | "blocked" | "unknown";

export type ModelAccessRow = {
  provider_id: string;
  model_id: string;
  status: ModelAccessStatus;
  reason: string | null;
  detail: string | null;
  checked_at: string;
};

export function listModelAccess(providerId: string): ModelAccessRow[] {
  return queryAll<ModelAccessRow>(
    `SELECT provider_id, model_id, status, reason, detail, checked_at
       FROM model_access WHERE provider_id = ?`,
    providerId,
  );
}

export function upsertModelAccess(
  providerId: string,
  modelId: string,
  access: { status: ModelAccessStatus; reason?: string | null; detail?: string | null },
): void {
  queryRun(
    `INSERT INTO model_access (provider_id, model_id, status, reason, detail, checked_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider_id, model_id) DO UPDATE SET
       status = excluded.status,
       reason = excluded.reason,
       detail = excluded.detail,
       checked_at = excluded.checked_at`,
    providerId,
    modelId,
    access.status,
    access.reason ?? null,
    access.detail ?? null,
    new Date().toISOString(),
  );
}

// Limpeza quando o provider é removido (deleteCustomProvider).
export function deleteModelAccess(providerId: string): void {
  queryRun("DELETE FROM model_access WHERE provider_id = ?", providerId);
}