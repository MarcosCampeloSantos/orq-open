import test from "node:test";
import assert from "node:assert/strict";
import type { ApprovalRequest } from "@orq-open/shared";
import { ApprovalTracker } from "./approvalTracker.js";

// Aprovações inline (tool `pedir_aprovacao` do MCP office): buckets por
// agente, índice por id, sobreviver ao turno (nada aqui limpa por sessão —
// só a resposta humana remove) e métrica de suspensão de vaga (count).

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

test("add/list/find/remove por agentId + listAllByAgent() esparso", () => {
  const tracker = new ApprovalTracker();
  const a1 = approval({ id: "a1", agentId: "ag1" });
  const a2 = approval({ id: "a2", agentId: "ag2" });
  tracker.add(a1);
  tracker.add(a2);

  assert.deepEqual(tracker.list("ag1"), [a1]);
  assert.deepEqual(tracker.list("ag3"), []);
  assert.equal(tracker.find("a1"), a1);
  assert.equal(tracker.find("inexistente"), null);
  assert.deepEqual(tracker.listAllByAgent(), { ag1: [a1], ag2: [a2] });
  assert.equal(tracker.count(), 2);

  // remove devolve o item e limpa bucket + índice (idempotente).
  assert.equal(tracker.remove("a1"), a1);
  assert.equal(tracker.remove("a1"), null);
  assert.equal(tracker.find("a1"), null);
  assert.deepEqual(tracker.list("ag1"), []);
  assert.deepEqual(tracker.listAllByAgent(), { ag2: [a2] });
  assert.equal(tracker.count(), 1);
});

test("add com id/agentId vazios é ignorado; mesmo id substitui (upsert)", () => {
  const tracker = new ApprovalTracker();
  tracker.add(approval({ id: "", agentId: "ag1" }));
  tracker.add(approval({ id: "a1", agentId: "" }));
  assert.equal(tracker.count(), 0);

  tracker.add(approval({ id: "a1", agentId: "ag1", pergunta: "v1" }));
  tracker.add(approval({ id: "a1", agentId: "ag1", pergunta: "v2" }));
  assert.equal(tracker.list("ag1").length, 1);
  assert.equal(tracker.find("a1")?.pergunta, "v2");
});

test("isolamento entre agentes: remover um não afeta o outro", () => {
  const tracker = new ApprovalTracker();
  tracker.add(approval({ id: "a1", agentId: "ag1" }));
  tracker.add(approval({ id: "a2", agentId: "ag2" }));
  tracker.remove("a1");
  assert.equal(tracker.find("a2")?.agentId, "ag2");
  assert.deepEqual(Object.keys(tracker.listAllByAgent()), ["ag2"]);
});
