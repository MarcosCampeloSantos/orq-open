import test from "node:test";
import assert from "node:assert/strict";
import type { ApprovalRequest, PermissionRequest, QuestionForm } from "@orq-open/shared";
import type { AgentWaitingState } from "../services/agentWaiting.js";
import { InteractionTracker, resolveEffectiveWaitingState } from "./interactionTracker.js";

// Interações ao vivo (permissões + perguntas): buckets por agente, índice por
// id, limpeza por sessão/agente e a prioridade FIXA da espera efetiva
// (permission > question > subagente > estado base).

function permission(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: overrides.id ?? `perm_${Math.random().toString(36).slice(2)}`,
    sessionId: overrides.sessionId ?? "ses_owner",
    agentId: overrides.agentId ?? "ag1",
    fromSubagent: overrides.fromSubagent ?? false,
    action: overrides.action ?? "edit",
    resources: overrides.resources ?? ["src/index.ts"],
    save: overrides.save ?? [],
    message: overrides.message ?? null,
    directory: overrides.directory ?? "C:/repo",
  };
}

function form(overrides: Partial<QuestionForm> = {}): QuestionForm {
  return {
    id: overrides.id ?? `form_${Math.random().toString(36).slice(2)}`,
    sessionId: overrides.sessionId ?? "ses_owner",
    agentId: overrides.agentId ?? "ag1",
    fromSubagent: overrides.fromSubagent ?? false,
    title: overrides.title ?? "Qual ambiente?",
    fields: overrides.fields ?? [],
    directory: overrides.directory ?? "C:/repo",
  };
}

function approval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: overrides.id ?? `appr_${Math.random().toString(36).slice(2)}`,
    agentId: overrides.agentId ?? "ag1",
    sessionId: overrides.sessionId ?? null,
    pergunta: overrides.pergunta ?? "Pode publicar?",
    contexto: overrides.contexto ?? null,
    directory: overrides.directory ?? null,
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
  };
}

test("add/list/find/remove por agentId + listAll*ByAgent()", () => {
  const tracker = new InteractionTracker();
  const p1 = permission({ id: "p1", agentId: "ag1" });
  const p2 = permission({ id: "p2", agentId: "ag2" });
  const f1 = form({ id: "f1", agentId: "ag1" });

  tracker.addPermission("ag1", p1);
  tracker.addPermission("ag2", p2);
  tracker.addForm("ag1", f1);

  assert.deepEqual(tracker.listPermissions("ag1"), [p1]);
  assert.deepEqual(tracker.listPermissions("ag2"), [p2]);
  assert.deepEqual(tracker.listPermissions("ag3"), []);
  assert.deepEqual(tracker.listForms("ag1"), [f1]);

  assert.equal(tracker.findPermission("p1"), p1);
  assert.equal(tracker.findPermission("inexistente"), null);
  assert.equal(tracker.findForm("f1"), f1);
  assert.equal(tracker.findForm("inexistente"), null);

  assert.deepEqual(tracker.listAllPermissionsByAgent(), { ag1: [p1], ag2: [p2] });
  assert.deepEqual(tracker.listAllFormsByAgent(), { ag1: [f1] });

  // remove devolve o item e limpa bucket + índice.
  assert.equal(tracker.removePermission("p1"), p1);
  assert.equal(tracker.removePermission("p1"), null); // idempotente
  assert.equal(tracker.findPermission("p1"), null);
  assert.deepEqual(tracker.listPermissions("ag1"), []);
  assert.deepEqual(tracker.listAllPermissionsByAgent(), { ag2: [p2] });

  assert.equal(tracker.removeForm("f1"), f1);
  assert.equal(tracker.removeForm("f1"), null);
  assert.deepEqual(tracker.listAllFormsByAgent(), {});
});

test("add duplicado do mesmo id substitui (upsert)", () => {
  const tracker = new InteractionTracker();
  tracker.addPermission("ag1", permission({ id: "p1", action: "edit" }));
  tracker.addPermission("ag1", permission({ id: "p1", action: "read" }));
  assert.equal(tracker.listPermissions("ag1").length, 1);
  assert.equal(tracker.findPermission("p1")?.action, "read");
});

test("fromSubagent: true + clearAgent remove itens de sessões filhas", () => {
  const tracker = new InteractionTracker();
  const ownerPerm = permission({ id: "p-owner", sessionId: "ses_owner", agentId: "ag1" });
  const childPerm = permission({
    id: "p-child",
    sessionId: "ses_child",
    agentId: "ag1",
    fromSubagent: true,
  });
  const childForm = form({ id: "f-child", sessionId: "ses_child", agentId: "ag1", fromSubagent: true });
  const otherAgentPerm = permission({ id: "p-other", agentId: "ag2" });

  tracker.addPermission("ag1", ownerPerm);
  tracker.addPermission("ag1", childPerm);
  tracker.addForm("ag1", childForm);
  tracker.addPermission("ag2", otherAgentPerm);

  // findPermission atravessa a fronteira pai/filha (índice global por id).
  assert.equal(tracker.findPermission("p-child")?.fromSubagent, true);

  const removed = tracker.clearAgent("ag1");
  assert.deepEqual(
    removed.permissions.map((p) => p.id).sort(),
    ["p-child", "p-owner"],
  );
  assert.deepEqual(removed.forms.map((f) => f.id), ["f-child"]);
  assert.deepEqual(tracker.listPermissions("ag1"), []);
  assert.deepEqual(tracker.listForms("ag1"), []);
  // Outro agente intocado; índice global limpo.
  assert.deepEqual(tracker.listPermissions("ag2"), [otherAgentPerm]);
  assert.equal(tracker.findPermission("p-child"), null);
  assert.equal(tracker.findForm("f-child"), null);
});

test("clearSession remove apenas itens da sessão (dona ou filha)", () => {
  const tracker = new InteractionTracker();
  tracker.addPermission("ag1", permission({ id: "p-owner", sessionId: "ses_owner" }));
  tracker.addPermission("ag1", permission({ id: "p-child", sessionId: "ses_child", fromSubagent: true }));
  tracker.addForm("ag1", form({ id: "f-child", sessionId: "ses_child", fromSubagent: true }));

  const removed = tracker.clearSession("ses_child");
  assert.deepEqual(removed.permissions.map((p) => p.id), ["p-child"]);
  assert.deepEqual(removed.forms.map((f) => f.id), ["f-child"]);
  assert.deepEqual(tracker.listPermissions("ag1").map((p) => p.id), ["p-owner"]);
});

// ---- prioridade da espera efetiva ----------------------------------------

test("resolveEffectiveWaitingState: permissão > pergunta > subagente > base", () => {
  const perm = permission({ action: "read", resources: ["README.md"] });
  const quest = form({ title: "Qual alvo?" });

  // Tudo pendente: permissão vence.
  const all = resolveEffectiveWaitingState({
    permissions: [perm],
    forms: [quest],
    runningSubagentsCount: 2,
    baseState: null,
  });
  assert.equal(all.waiting?.reason, "permission");
  assert.equal(all.waiting?.message, "aguardando sua permissão (read README.md)");

  // Sem permissão: pergunta vence subagente.
  const noPerm = resolveEffectiveWaitingState({
    permissions: [],
    forms: [quest],
    runningSubagentsCount: 2,
    baseState: null,
  });
  assert.equal(noPerm.waiting?.reason, "question");
  assert.equal(noPerm.waiting?.message, "aguardando sua resposta — Qual alvo?");

  // Sem permissão/pergunta: subagente.
  const onlySub = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    runningSubagentsCount: 1,
    baseState: null,
  });
  assert.equal(onlySub.waiting?.reason, "subagent");
  assert.equal(onlySub.waiting?.message, "aguardando 1 subagente");

  // Nada pendente: estado base preservado (null vira null).
  const base = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    runningSubagentsCount: 0,
    baseState: null,
  });
  assert.equal(base.waiting, null);
});

test("resolveEffectiveWaitingState: subagente terminando com permissão ainda pendente", () => {
  const perm = permission({ id: "p1" });

  // Permissão pendente + subagentes rodando: permissão governa.
  const withSub = resolveEffectiveWaitingState({
    permissions: [perm],
    forms: [],
    runningSubagentsCount: 1,
    baseState: null,
  });
  assert.equal(withSub.waiting?.reason, "permission");

  // Subagente TERMINA (count 0) mas a permissão continua pendente: a espera
  // NÃO cai para o estado base — permanece 'permission'.
  const subFinished = resolveEffectiveWaitingState({
    permissions: [perm],
    forms: [],
    runningSubagentsCount: 0,
    baseState: null,
  });
  assert.equal(subFinished.waiting?.reason, "permission");
  assert.equal(subFinished.waiting?.message, withSub.waiting?.message);

  // Só quando a permissão é resolvida é que a espera volta ao estado base.
  const resolved = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    runningSubagentsCount: 0,
    baseState: null,
  });
  assert.equal(resolved.waiting, null);
});

test("resolveEffectiveWaitingState: determinística (mesmos inputs, mesma saída)", () => {
  const input = {
    permissions: [permission({ id: "p1", action: "edit", resources: ["a.ts", "b.ts"] })],
    forms: [form({ id: "f1", title: "" })],
    runningSubagentsCount: 3,
    baseState: null,
  };
  const first = resolveEffectiveWaitingState(input);
  const second = resolveEffectiveWaitingState(input);
  assert.deepEqual(first, second);
  // Primeiro recurso entra na mensagem (permissão vence a pergunta).
  assert.equal(first.waiting?.message, "aguardando sua permissão (edit a.ts)");

  // Pergunta sem título: mensagem simples.
  const questOnly = resolveEffectiveWaitingState({
    permissions: [],
    forms: [form({ title: "" })],
    runningSubagentsCount: 0,
    baseState: null,
  });
  assert.equal(questOnly.waiting?.message, "aguardando sua resposta");
});

// ---- aprovação inline (MCP office `pedir_aprovacao`) -----------------------

test("resolveEffectiveWaitingState: aprovação inline (taskId null) e prioridade", () => {
  const appr = approval();
  const baseFila: AgentWaitingState = {
    reason: "queue",
    forAgentId: null,
    taskId: null,
    message: "na fila — aguardando vaga no provider",
  };

  // Só aprovação: reason 'approval' com taskId NULL (não é gate de task —
  // distinto do approval de baseState, que carrega taskId).
  const only = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    approvals: [appr],
    runningSubagentsCount: 0,
    baseState: null,
  });
  assert.equal(only.waiting?.reason, "approval");
  assert.equal(only.waiting?.taskId, null);
  assert.equal(only.waiting?.message, "aguardando sua aprovação");

  // Tudo pendente: permissão > aprovação inline.
  const permWins = resolveEffectiveWaitingState({
    permissions: [permission()],
    forms: [form()],
    approvals: [appr],
    runningSubagentsCount: 2,
    baseState: baseFila,
  });
  assert.equal(permWins.waiting?.reason, "permission");

  // Sem permissão: aprovação > pergunta > subagente.
  const apprWins = resolveEffectiveWaitingState({
    permissions: [],
    forms: [form()],
    approvals: [appr],
    runningSubagentsCount: 2,
    baseState: baseFila,
  });
  assert.equal(apprWins.waiting?.reason, "approval");

  // Aprovação vence o estado base (fila).
  const overBase = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    approvals: [appr],
    runningSubagentsCount: 0,
    baseState: baseFila,
  });
  assert.equal(overBase.waiting?.reason, "approval");

  // Retrocompatibilidade: campo 'approvals' opcional — sem ele, o resto da
  // prioridade vale (permissão > pergunta > subagente > base).
  const noApprovalsField = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    runningSubagentsCount: 0,
    baseState: baseFila,
  });
  assert.equal(noApprovalsField.waiting, baseFila);

  // Lista vazia explícita: mesmo comportamento (cai no estado base).
  const emptyList = resolveEffectiveWaitingState({
    permissions: [],
    forms: [],
    approvals: [],
    runningSubagentsCount: 0,
    baseState: baseFila,
  });
  assert.equal(emptyList.waiting, baseFila);
});
