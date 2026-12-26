import { queryAll, queryRun } from "./index.js";

// v4: limites manuais de contexto/saída por modelo (metadados próprios do
// app — SQLite). O valor efetivo vive na config isolada do motor
// (providers.<id>.models.<id>.limit.{context,output}); esta tabela guarda
// apenas o que o usuário configurou à mão, para o refresh não sobrescrever o
// contexto ("manual vence"). NULL = sem override manual (valor vem do
// endpoint/cadastro).

export type ModelLimitRow = {
  provider_id: string;
  model_id: string;
  context_limit: number | null;
  output_limit: number | null;
};

export function listModelLimits(providerId: string): ModelLimitRow[] {
  return queryAll<ModelLimitRow>(
    `SELECT provider_id, model_id, context_limit, output_limit FROM model_limits WHERE provider_id = ?`,
    providerId,
  );
}

export function upsertModelLimit(
  providerId: string,
  modelId: string,
  limits: { contextLimit: number; outputLimit: number },
): void {
  queryRun(
    `INSERT INTO model_limits (provider_id, model_id, context_limit, output_limit)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider_id, model_id) DO UPDATE SET
       context_limit = excluded.context_limit,
       output_limit = excluded.output_limit`,
    providerId,
    modelId,
    limits.contextLimit,
    limits.outputLimit,
  );
}

// Limpeza quando o provider é removido (deleteCustomProvider).
export function deleteModelLimits(providerId: string): void {
  queryRun("DELETE FROM model_limits WHERE provider_id = ?", providerId);
}
