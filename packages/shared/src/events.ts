import { z } from "zod";
import {
  agentConfigSchema,
  agentStateSchema,
  chatActivitySchema,
  waitingReasonSchema,
} from "./agents.js";
import { permissionRequestSchema, questionFormSchema } from "./interactions.js";
import { providerPublicSchema } from "./providers.js";
import { appSettingsSchema } from "./settings.js";
import { demandSchema, taskSchema, taskStatusSchema, workflowSchema } from "./workflow.js";

// Snapshot completo do estado da aplicação (também usado por GET /api/state).
export const appStateSnapshotSchema = z.object({
  appName: z.string(),
  schemaVersion: z.number().int(),
  providers: z.array(providerPublicSchema),
  agents: z.array(agentConfigSchema),
  workflows: z.array(workflowSchema),
  demands: z.array(demandSchema),
  tasks: z.array(taskSchema),
  // Configurações do app (cofre Obsidian + regras gerais) — checagem passiva.
  settings: appSettingsSchema,
  // Interações ao vivo (memória do scheduler — interactionTracker.ts):
  // permissões e perguntas pendentes POR agentId. Não persistidas: após
  // restart são re-derivadas dos frames SSE + GET /api/permission/request e
  // /api/form (hidratação real via GET /api/state + state.snapshot).
  pendingPermissions: z.record(z.string(), z.array(permissionRequestSchema)),
  pendingForms: z.record(z.string(), z.array(questionFormSchema)),
});
export type AppStateSnapshot = z.infer<typeof appStateSnapshotSchema>;

// União discriminada de eventos SSE.
export const sseEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("state.snapshot"),
    payload: appStateSnapshotSchema,
  }),
  z.object({
    type: z.literal("agent.state"),
    payload: z.object({
      agentId: z.string(),
      state: agentStateSchema,
      // Exibição ao vivo: mensagem humana + motivo da espera (queue/dependency/
      // approval/subagent). O servidor emite os três campos juntos (null quando
      // não há mensagem/espera); o store aplica imediatamente no snapshot.
      stateMessage: z.string().nullable().optional(),
      waitingForAgentId: z.string().nullable().optional(),
      waitingReason: waitingReasonSchema.nullable().optional(),
      // Fase 3: task em gate quando waitingReason === 'approval' (o chat
      // oferece Aprovar/Rejeitar direto no banner).
      waitingTaskId: z.string().nullable().optional(),
    }),
  }),
  z.object({
    type: z.literal("task.updated"),
    payload: z.object({
      taskId: z.string(),
      demandId: z.string().nullable(),
      status: taskStatusSchema,
      // Mensagem humana legível (ex.: motivo de blocked/abort).
      message: z.string().nullable(),
    }),
  }),
  z.object({
    type: z.literal("chat.delta"),
    payload: z.object({
      agentId: z.string(),
      delta: z.string(),
    }),
  }),
  // Raciocínio em streaming (mesma vida do chat.delta: não persistido; o texto
  // final fica na mensagem assistant gravada em chat_messages).
  z.object({
    type: z.literal("chat.reasoning"),
    payload: z.object({
      agentId: z.string(),
      delta: z.string(),
    }),
  }),
  // Atividade detalhada de tool call do turno (Fase 1): o store faz upsert
  // por activity.id (input.started abre, called enriquece, success/failed
  // fecham com resultado). summary/output já truncados + redigidos no servidor.
  z.object({
    type: z.literal("chat.activity"),
    payload: z.object({
      agentId: z.string(),
      activity: chatActivitySchema,
    }),
  }),
  // Interações ao vivo (permissões + perguntas do motor): asked/created trazem
  // o item completo; resolved traz só o id (a UI remove o card). Não
  // persistidos — estado vivo re-derivável (ver pendingPermissions/
  // pendingForms do snapshot).
  z.object({
    type: z.literal("interaction.permission.asked"),
    payload: z.object({
      agentId: z.string(),
      request: permissionRequestSchema,
    }),
  }),
  z.object({
    type: z.literal("interaction.permission.resolved"),
    payload: z.object({
      agentId: z.string(),
      requestId: z.string(),
    }),
  }),
  z.object({
    type: z.literal("interaction.form.created"),
    payload: z.object({
      agentId: z.string(),
      form: questionFormSchema,
    }),
  }),
  z.object({
    type: z.literal("interaction.form.resolved"),
    payload: z.object({
      agentId: z.string(),
      formId: z.string(),
    }),
  }),
  z.object({
    type: z.literal("chat.done"),
    payload: z.object({
      agentId: z.string(),
      ok: z.boolean(),
      error: z.string().nullable(),
    }),
  }),
  z.object({
    type: z.literal("handoff"),
    payload: z.object({
      fromAgentId: z.string(),
      toAgentId: z.string(),
      taskId: z.string(),
      summary: z.string(),
    }),
  }),
  z.object({
    type: z.literal("engine.status"),
    payload: z.object({
      status: z.enum(["offline", "starting", "ready", "error"]),
      detail: z.string().nullable(),
    }),
  }),
  z.object({
    type: z.literal("log"),
    payload: z.object({
      level: z.enum(["debug", "info", "warn", "error"]),
      message: z.string(),
    }),
  }),
]);
export type SseEvent = z.infer<typeof sseEventSchema>;
