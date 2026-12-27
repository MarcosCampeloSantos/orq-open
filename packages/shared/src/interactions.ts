import { z } from "zod";

// Interações ao vivo agente<->usuário (contrato confirmado no OpenAPI do
// motor v2.6.7 — GET /openapi.json):
// - Permissões: SSE permission.asked/permission.replied + rotas
//   /api/permission/request, /api/permission/saved e
//   POST /api/session/{sessionID}/permission/{requestID}/reply.
// - Perguntas (formulários): SSE form.created/form.replied/form.cancelled +
//   rotas /api/form e POST /api/session/{sessionID}/form/{formID}/reply.
// Estado vivo do scheduler (memória — sem coluna SQLite): o snapshot expõe
// pendingPermissions/pendingForms/pendingApprovals por agentId; permissões e
// perguntas são re-derivadas após restart dos frames + GETs de listagem
// (aprovações inline — seção abaixo — são voláteis: somem no restart).

// ---------------------------------------------------------------- permisões

// Demanda de permissão pendente (permission.asked / Permission.Request do
// motor): action (ex.: "edit", "read"), resources (caminhos/alvos) e save
// (opcões "lembrar sempre" — strings livres do motor). agentId/fromSubagent/
// directory são atribuídos pelo scheduler (run dono da sessão).
export const permissionRequestSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  fromSubagent: z.boolean(),
  action: z.string(),
  resources: z.array(z.string()),
  save: z.array(z.string()),
  message: z.string().nullable().optional(),
  directory: z.string().nullable(),
});
export type PermissionRequest = z.infer<typeof permissionRequestSchema>;

// Resposta do usuário (POST /api/agents/:id/permissions/:requestId/reply):
// decision = Permission.Reply do motor ("once" | "always" | "reject");
// message opcional (feedback para quem perguntou). sessionId é opcional —
// o scheduler usa o sessionId/directory AUTORITATIVOS do tracker.
export const permissionReplyInputSchema = z.object({
  sessionId: z.string().optional(),
  decision: z.enum(["once", "always", "reject"]),
  message: z.string().optional(),
});
export type PermissionReplyInput = z.infer<typeof permissionReplyInputSchema>;

// Permissão salva ("always") — PermissionSaved.Info do motor
// (GET /api/permission/saved): time.{created,updated} -> createdAt/updatedAt.
export const savedPermissionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  action: z.string(),
  resource: z.string(),
  directory: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SavedPermission = z.infer<typeof savedPermissionSchema>;

// ------------------------------------------------------------------ formulários

// Condição de exibição (Form.When do motor): { key, op: "eq"|"neq", value }.
export const formWhenSchema = z.object({
  key: z.string(),
  op: z.enum(["eq", "neq"]),
  value: z.union([z.string(), z.number(), z.boolean()]),
});
export type FormWhen = z.infer<typeof formWhenSchema>;

// Opção de select/multiselect (Form.Option do motor).
export const formOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type FormOption = z.infer<typeof formOptionSchema>;

// Limites numéricos do motor aceita number OU os sentinels "Infinity"/
// "-Infinity"/"NaN" (Form.NumberField/IntegerField do OpenAPI).
const numericBoundSchema = z.union([z.number(), z.enum(["Infinity", "-Infinity", "NaN"])]);

// Campos compartilhados pelos tipos de campo (Form.*Field do motor).
const formFieldBaseShape = {
  key: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  hidden: z.boolean().optional(),
  when: z.array(formWhenSchema).optional(),
};

// Campo de formulário (Form.Field do motor): union por `type` + fallback
// solto para tipos desconhecidos (versões futuras do motor não quebram a UI).
export const formFieldSchema = z.union([
  z.object({
    ...formFieldBaseShape,
    type: z.literal("string"),
    format: z.enum(["email", "uri", "date", "date-time"]).optional(),
    minLength: z.number().optional(),
    maxLength: z.number().optional(),
    pattern: z.string().optional(),
    placeholder: z.string().optional(),
    default: z.string().optional(),
    options: z.array(formOptionSchema).optional(),
    custom: z.boolean().optional(),
  }),
  z.object({
    ...formFieldBaseShape,
    type: z.literal("number"),
    minimum: numericBoundSchema.optional(),
    maximum: numericBoundSchema.optional(),
    default: numericBoundSchema.optional(),
  }),
  z.object({
    ...formFieldBaseShape,
    type: z.literal("integer"),
    minimum: numericBoundSchema.optional(),
    maximum: numericBoundSchema.optional(),
    default: numericBoundSchema.optional(),
  }),
  z.object({
    ...formFieldBaseShape,
    type: z.literal("boolean"),
    default: z.boolean().optional(),
  }),
  z.object({
    ...formFieldBaseShape,
    type: z.literal("multiselect"),
    options: z.array(formOptionSchema),
    minItems: z.number().optional(),
    maxItems: z.number().optional(),
    custom: z.boolean().optional(),
    default: z.array(z.string()).optional(),
  }),
  z.object({
    ...formFieldBaseShape,
    type: z.literal("external"),
    url: z.string(),
  }),
  // Tipo desconhecido: mantém key/type e preserva campos extras (passthrough).
  z.looseObject({
    key: z.string(),
    type: z.string(),
  }),
]);
export type FormField = z.infer<typeof formFieldSchema>;

// Pergunta pendente (form.created / Form.Info do motor): title + fields.
// agentId/fromSubagent/directory são atribuídos pelo scheduler (run dono).
export const questionFormSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  fromSubagent: z.boolean(),
  title: z.string(),
  fields: z.array(formFieldSchema),
  directory: z.string().nullable(),
});
export type QuestionForm = z.infer<typeof questionFormSchema>;

// Resposta do usuário (POST /api/agents/:id/forms/:formId/reply): answer é
// Record<key, Form.Value> — string | number | boolean | string[] (o engine
// também aceita os sentinels "Infinity"/"-Infinity"/"NaN" como string).
export const formReplyInputSchema = z.object({
  sessionId: z.string().optional(),
  answer: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
  ),
});
export type FormReplyInput = z.infer<typeof formReplyInputSchema>;

// ------------------------------------------------------- aprovações inline

// Aprovação inline pedida por UM agente ao humano via servidor MCP office
// (tool `pedir_aprovacao`) — diferente das permissões do motor (que bloqueiam
// o turno): o agente pede, ENCERRA o turno (a vaga do provider fica livre) e
// a aprovação sobrevive até a resposta humana
// (POST /api/agents/:id/approvals/:approvalId/reply) — que resolve a
// aprovação, grava a decisão como mensagem de chat e enfileira novo turno na
// MESMA sessão do agente (activeSessionId). agentId = agente que pediu
// (parâmetro `origem` da tool, validado contra o SQLite). sessionId/
// directory são informativos (run ativo no momento do pedido — null se não
// houvesse turno). Volátil: o tracker vive em memória (approvalTracker.ts).
export const approvalRequestSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  sessionId: z.string().nullable(),
  pergunta: z.string(),
  contexto: z.string().nullable(),
  directory: z.string().nullable(),
  createdAt: z.string(),
});
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

// Resposta humana (POST /api/agents/:id/approvals/:approvalId/reply): decisão
// + feedback opcional (vira contexto do novo turno do agente, que só acorda
// DEPOIS de a decisão estar gravada).
export const approvalReplyInputSchema = z.object({
  decisao: z.enum(["aprovada", "rejeitada"]),
  feedback: z.string().optional(),
});
export type ApprovalReplyInput = z.infer<typeof approvalReplyInputSchema>;
