import type { ApprovalRequest, PermissionRequest, QuestionForm } from "@orq-open/shared";
import type { AgentWaitingState } from "../services/agentWaiting.js";
import {
  formatApprovalMessage,
  formatPermissionMessage,
  formatQuestionMessage,
  formatSubagentMessage,
} from "./waitingMessages.js";

// Rastreamento das interações ao vivo agente<->usuário (permissões + perguntas
// do motor v2.6.7). Estado PURO e testável, separado do Scheduler:
// - buckets por agentId + índice global por id (requestId/formId): as rotas de
//   resposta e os frames de resolved encontram o item sem varrer;
// - clearSession/clearAgent devolvem os itens removidos — o scheduler emite
//   interaction.*.resolved por item (a UI remove o card);
// - resolveEffectiveWaitingState: prioridade FIXA permission > question >
//   subagente > estado base. Recomputação determinística a partir dos inputs
//   (NENHUMA variável mutável de "estado anterior"): o scheduler chama apenas
//   com turno ativo; fora de turno a espera vem do banco (reconcile:
//   approval/dependency/queue) e não é sobrescrita por este mecanismo.

export class InteractionTracker {
  private readonly permissionsByAgent = new Map<string, Map<string, PermissionRequest>>();
  private readonly permissionsById = new Map<string, PermissionRequest>();
  private readonly formsByAgent = new Map<string, Map<string, QuestionForm>>();
  private readonly formsById = new Map<string, QuestionForm>();

  // ---- permissões -------------------------------------------------------

  addPermission(agentId: string, request: PermissionRequest): void {
    if (!agentId || !request.id) return;
    let bucket = this.permissionsByAgent.get(agentId);
    if (!bucket) {
      bucket = new Map();
      this.permissionsByAgent.set(agentId, bucket);
    }
    bucket.set(request.id, request);
    this.permissionsById.set(request.id, request);
  }

  removePermission(requestId: string): PermissionRequest | null {
    const request = this.permissionsById.get(requestId);
    if (!request) return null;
    this.permissionsById.delete(requestId);
    this.permissionsByAgent.get(request.agentId)?.delete(requestId);
    return request;
  }

  listPermissions(agentId: string): PermissionRequest[] {
    const bucket = this.permissionsByAgent.get(agentId);
    return bucket ? [...bucket.values()] : [];
  }

  // Todas as permissões pendentes por agente (formato do snapshot GET
  // /api/state). Agentes sem pendência ficam de fora (objeto esparsa).
  listAllPermissionsByAgent(): Record<string, PermissionRequest[]> {
    const out: Record<string, PermissionRequest[]> = {};
    for (const [agentId, bucket] of this.permissionsByAgent) {
      if (bucket.size > 0) out[agentId] = [...bucket.values()];
    }
    return out;
  }

  findPermission(requestId: string): PermissionRequest | null {
    return this.permissionsById.get(requestId) ?? null;
  }

  // ---- perguntas (formulários) -------------------------------------------

  addForm(agentId: string, form: QuestionForm): void {
    if (!agentId || !form.id) return;
    let bucket = this.formsByAgent.get(agentId);
    if (!bucket) {
      bucket = new Map();
      this.formsByAgent.set(agentId, bucket);
    }
    bucket.set(form.id, form);
    this.formsById.set(form.id, form);
  }

  removeForm(formId: string): QuestionForm | null {
    const form = this.formsById.get(formId);
    if (!form) return null;
    this.formsById.delete(formId);
    this.formsByAgent.get(form.agentId)?.delete(formId);
    return form;
  }

  listForms(agentId: string): QuestionForm[] {
    const bucket = this.formsByAgent.get(agentId);
    return bucket ? [...bucket.values()] : [];
  }

  listAllFormsByAgent(): Record<string, QuestionForm[]> {
    const out: Record<string, QuestionForm[]> = {};
    for (const [agentId, bucket] of this.formsByAgent) {
      if (bucket.size > 0) out[agentId] = [...bucket.values()];
    }
    return out;
  }

  findForm(formId: string): QuestionForm | null {
    return this.formsById.get(formId) ?? null;
  }

  // ---- limpeza -------------------------------------------------------------

  // Remove tudo de UMA sessão (dona ou filha) e devolve os itens removidos.
  clearSession(sessionId: string): { permissions: PermissionRequest[]; forms: QuestionForm[] } {
    const permissions: PermissionRequest[] = [];
    const forms: QuestionForm[] = [];
    for (const request of [...this.permissionsById.values()]) {
      if (request.sessionId !== sessionId) continue;
      this.removePermission(request.id);
      permissions.push(request);
    }
    for (const form of [...this.formsById.values()]) {
      if (form.sessionId !== sessionId) continue;
      this.removeForm(form.id);
      forms.push(form);
    }
    return { permissions, forms };
  }

  // Remove TUDO do agente — incluindo itens de sessões FILHAS (subagentes) —
  // e devolve os removidos. Chamado no fim de turno (finish* do scheduler).
  clearAgent(agentId: string): { permissions: PermissionRequest[]; forms: QuestionForm[] } {
    const permissions = this.listPermissions(agentId);
    const forms = this.listForms(agentId);
    for (const request of permissions) this.removePermission(request.id);
    for (const form of forms) this.removeForm(form.id);
    return { permissions, forms };
  }
}

export type EffectiveWaitingInput = {
  // Itens pendentes do agente (permissões + perguntas, buckets do tracker).
  permissions: PermissionRequest[];
  forms: QuestionForm[];
  // Aprovações inline pendentes (bucket do approvalTracker — MCP office
  // `pedir_aprovacao`). OPCIONAL: chamadas antigas (sem o campo) mantêm o
  // comportamento histórico; o scheduler passa o bucket do agente.
  approvals?: ApprovalRequest[];
  // Filhas em execução da sessão do run ativo.
  runningSubagentsCount: number;
  // Estado-base SEM interações (espera derivada de fila/dependência/aprovação
  // ou null). A função NÃO o altera: sem permissão/aprovação/pergunta/
  // subagente pendente, devolve { waiting: baseState } — é o último nível da
  // prioridade.
  baseState: AgentWaitingState | null;
};

export type EffectiveWaiting = {
  waiting: AgentWaitingState | null;
};

// Prioridade FIXA: permissão > aprovação inline > pergunta > subagente >
// estado base. Determinística: só dos inputs (nada de "estado anterior"
// guardado) — testável e idempotente. Mensagens 100% humanas
// (waitingMessages.ts).
export function resolveEffectiveWaitingState(input: EffectiveWaitingInput): EffectiveWaiting {
  const { permissions, forms, approvals, runningSubagentsCount, baseState } = input;

  // noUncheckedIndexedAccess: guard de verdade em vez de length > 0.
  const firstPermission = permissions[0];
  if (firstPermission) {
    return {
      waiting: {
        reason: "permission",
        forAgentId: null,
        taskId: null,
        message: formatPermissionMessage(firstPermission.action, firstPermission.resources[0] ?? null),
      },
    };
  }

  // Aprovação inline (MCP office): o agente pediu decisão humana. taskId fica
  // null (a resposta vem pela rota de aprovações, não pelo gate de task —
  // este é o caso "sem task", distinto do approval de baseState).
  const firstApproval = (approvals ?? [])[0];
  if (firstApproval) {
    return {
      waiting: {
        reason: "approval",
        forAgentId: null,
        taskId: null,
        message: formatApprovalMessage(),
      },
    };
  }

  const firstForm = forms[0];
  if (firstForm) {
    return {
      waiting: {
        reason: "question",
        forAgentId: null,
        taskId: null,
        message: formatQuestionMessage(firstForm.title || null),
      },
    };
  }

  if (runningSubagentsCount > 0) {
    const message = formatSubagentMessage(runningSubagentsCount);
    if (message) {
      return { waiting: { reason: "subagent", forAgentId: null, taskId: null, message } };
    }
  }

  return { waiting: baseState };
}
