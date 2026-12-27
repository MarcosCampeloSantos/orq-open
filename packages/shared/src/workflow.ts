import { z } from "zod";

export const workflowStepSchema = z.object({
  stepKey: z.string().min(1),
  // Rótulo curto exibido na UI (ex.: "Analisar escopo") — opcional, legível.
  label: z.string().max(60).optional(),
  agentId: z.string().min(1),
  dependsOn: z.array(z.string()),
  // true = aprovação humana necessária antes deste step começar.
  requiresApproval: z.boolean(),
});
export type WorkflowStep = z.infer<typeof workflowStepSchema>;

export const workflowSchema = z.object({
  id: z.string(),
  name: z.string(),
  steps: z.array(workflowStepSchema),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Workflow = z.infer<typeof workflowSchema>;

export const taskStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "done",
  "blocked",
  "error",
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const demandSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  status: taskStatusSchema,
  workflowId: z.string().nullable(),
  // Diretório do repositório alvo (location/directory das sessões do workflow).
  repoPath: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Demand = z.infer<typeof demandSchema>;

export const taskSchema = z.object({
  id: z.string(),
  demandId: z.string(),
  stepKey: z.string(),
  agentId: z.string().nullable(),
  status: taskStatusSchema,
  result: z.string().nullable(),
  // 0 = normal; mensagens manuais (chat) têm prioridade maior no scheduler.
  priority: z.number().int(),
  // Feedback de reject aplicado ao step reaberto (rework loop).
  feedback: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof taskSchema>;

export const createDemandInputSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional().default(""),
  repoPath: z.string().optional(),
  workflowId: z.string().optional(),
});
export type CreateDemandInput = z.infer<typeof createDemandInputSchema>;

export const rejectTaskInputSchema = z.object({
  // Fase 3: motivo opcional (gate direto no chat envia "" quando o usuário
  // apenas quer rejeitar sem justificar). DemandsTab sempre envia texto.
  feedback: z.string().default(""),
});
export type RejectTaskInput = z.infer<typeof rejectTaskInputSchema>;

// Salvar uma nova versão do workflow padrão (editor visual): nome opcional
// (padrão "Fluxo padrão") + steps. Validação estrutural completa (agentes
// existentes, chaves únicas, sem ciclos) fica no servidor — workflowValidation.
export const saveWorkflowInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  steps: z.array(workflowStepSchema).min(1).max(30),
});
export type SaveWorkflowInput = z.infer<typeof saveWorkflowInputSchema>;
