import { z } from "zod";

export const workflowStepSchema = z.object({
  stepKey: z.string().min(1),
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
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof taskSchema>;
