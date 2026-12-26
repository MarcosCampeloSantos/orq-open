import test from "node:test";
import assert from "node:assert/strict";
import type { SidecarEventFrame } from "../opencode/OpencodeAdapter.js";
import { SubagentTracker } from "./subagentTracker.js";

// Contrato dos frames (OpenAPI do motor v2.6.7 — ver subagentTracker.ts):
// session.created.{sessionID,parentID?,title?,model?}, session.status.
// {sessionID,status:{type:busy|idle|retry}}, session.idle.{sessionID},
// session.execution.started|succeeded|failed|interrupted.{sessionID},
// session.deleted.{sessionID}.

const PARENT = "ses_pai";

function frame(type: string, data: Record<string, unknown> = {}): SidecarEventFrame {
  return { type, data };
}

test("session.created com parentID registra subagente como running", () => {
  const tracker = new SubagentTracker();
  const parentId = tracker.applyFrame(
    frame("session.created", {
      sessionID: "ses_filho1",
      parentID: PARENT,
      title: "pesquisar",
      model: { id: "qwen4" },
    }),
  );
  assert.equal(parentId, PARENT);
  const list = tracker.list(PARENT);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], {
    id: "ses_filho1",
    title: "pesquisar",
    status: "running",
    modelId: "qwen4",
  });
  assert.equal(tracker.runningCount(PARENT), 1);
});

test("session.created sem parentID é ignorado", () => {
  const tracker = new SubagentTracker();
  assert.equal(tracker.applyFrame(frame("session.created", { sessionID: "ses_x" })), null);
  assert.equal(tracker.list(PARENT).length, 0);
});

test("status busy/retry mantêm running; idle só rebaixa quem estava running", () => {
  const tracker = new SubagentTracker();
  tracker.applyFrame(frame("session.created", { sessionID: "ses_a", parentID: PARENT }));
  tracker.applyFrame(frame("session.status", { sessionID: "ses_a", status: { type: "busy" } }));
  assert.equal(tracker.runningCount(PARENT), 1);
  tracker.applyFrame(frame("session.idle", { sessionID: "ses_a" }));
  assert.equal(tracker.list(PARENT)[0]?.status, "idle");
  // retry volta para running (nova tentativa no mesmo subagente)
  tracker.applyFrame(frame("session.status", { sessionID: "ses_a", status: { type: "retry" } }));
  assert.equal(tracker.runningCount(PARENT), 1);
});

test("execution.succeeded -> done e idle posterior NÃO rebaixa o desfecho", () => {
  const tracker = new SubagentTracker();
  tracker.applyFrame(frame("session.created", { sessionID: "ses_b", parentID: PARENT }));
  tracker.applyFrame(frame("session.execution.succeeded", { sessionID: "ses_b" }));
  assert.equal(tracker.list(PARENT)[0]?.status, "done");
  tracker.applyFrame(frame("session.idle", { sessionID: "ses_b" }));
  assert.equal(tracker.list(PARENT)[0]?.status, "done");
  assert.equal(tracker.runningCount(PARENT), 0);
});

test("execution.failed e execution.interrupted -> error", () => {
  const tracker = new SubagentTracker();
  tracker.applyFrame(frame("session.created", { sessionID: "ses_c", parentID: PARENT }));
  tracker.applyFrame(frame("session.execution.failed", { sessionID: "ses_c" }));
  assert.equal(tracker.list(PARENT)[0]?.status, "error");
  tracker.applyFrame(frame("session.created", { sessionID: "ses_d", parentID: PARENT }));
  tracker.applyFrame(frame("session.execution.interrupted", { sessionID: "ses_d" }));
  assert.equal(tracker.list(PARENT)[1]?.status, "error");
});

test("session.deleted remove o subagente; frames órfãos não lançam", () => {
  const tracker = new SubagentTracker();
  tracker.applyFrame(frame("session.created", { sessionID: "ses_e", parentID: PARENT }));
  const parentId = tracker.applyFrame(frame("session.deleted", { sessionID: "ses_e" }));
  assert.equal(parentId, PARENT);
  assert.equal(tracker.list(PARENT).length, 0);
  assert.equal(tracker.applyFrame(frame("session.idle", { sessionID: "ses_e" })), null);
});

test("frames de sessões não rastreadas retornam null", () => {
  const tracker = new SubagentTracker();
  assert.equal(
    tracker.applyFrame(frame("session.text.delta", { sessionID: "ses_z", delta: "oi" })),
    null,
  );
  assert.equal(tracker.applyFrame(frame("message.part.updated", {})), null);
});

test("clear descarta todos os filhos do pai", () => {
  const tracker = new SubagentTracker();
  tracker.applyFrame(frame("session.created", { sessionID: "ses_f1", parentID: PARENT }));
  tracker.applyFrame(frame("session.created", { sessionID: "ses_f2", parentID: PARENT }));
  assert.equal(tracker.list(PARENT).length, 2);
  tracker.clear(PARENT);
  assert.equal(tracker.list(PARENT).length, 0);
  assert.equal(tracker.runningCount(PARENT), 0);
});

test("add direto usa fallbacks para title/modelId ausentes", () => {
  const tracker = new SubagentTracker();
  tracker.add(PARENT, { id: "ses_g" });
  const [sub] = tracker.list(PARENT);
  assert.ok(sub);
  assert.equal(sub.title, "");
  assert.equal(sub.modelId, null);
  assert.equal(sub.status, "running");
});