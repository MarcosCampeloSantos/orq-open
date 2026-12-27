import test from "node:test";
import assert from "node:assert/strict";
import {
  formatApprovalMessage,
  formatApprovalReplyMessage,
  formatDependencyMessage,
  formatPermissionMessage,
  formatQuestionMessage,
  formatQueueMessage,
  formatSubagentMessage,
} from "./waitingMessages.js";

// Mensagens humanas de espera (stateMessage do evento agent.state). Regra da
// UI: zero termos internos — sempre nome de agente ou linguagem neutra.

test("fila: mensagem com e sem agente segurando a vaga", () => {
  assert.equal(
    formatQueueMessage("tech-lead"),
    "na fila — aguardando tech-lead liberar o provider",
  );
  assert.equal(formatQueueMessage(null), "na fila — aguardando vaga no provider");
});

test("dependência: aguardando o agente upstream concluir", () => {
  assert.equal(formatDependencyMessage("produto"), "aguardando produto concluir");
});

test("aprovação: gate humano", () => {
  assert.equal(formatApprovalMessage(), "aguardando sua aprovação");
});

test("subagentes: contagem e singular/plural (0 = sem espera)", () => {
  assert.equal(formatSubagentMessage(0), null);
  assert.equal(formatSubagentMessage(1), "aguardando 1 subagente");
  assert.equal(formatSubagentMessage(2), "aguardando 2 subagente(s)");
  assert.equal(formatSubagentMessage(7), "aguardando 7 subagente(s)");
});

test("permissão: action + primeiro recurso (ou text simples)", () => {
  assert.equal(
    formatPermissionMessage("read", "src/index.ts"),
    "aguardando sua permissão (read src/index.ts)",
  );
  assert.equal(formatPermissionMessage("edit", null), "aguardando sua permissão (edit)");
  assert.equal(formatPermissionMessage("", null), "aguardando sua permissão");
});

test("pergunta: título opcional", () => {
  assert.equal(formatQuestionMessage("Qual ambiente?"), "aguardando sua resposta — Qual ambiente?");
  assert.equal(formatQuestionMessage(null), "aguardando sua resposta");
});

test("resposta de aprovação inline: decisão + feedback opcional + truncamento", () => {
  assert.equal(
    formatApprovalReplyMessage("Pode publicar?", "aprovada"),
    'resposta à sua aprovação ("Pode publicar?"): aprovada',
  );
  assert.equal(
    formatApprovalReplyMessage("Pode publicar?", "rejeitada", "  ajuste o escopo  "),
    'resposta à sua aprovação ("Pode publicar?"): rejeitada — feedback: ajuste o escopo',
  );
  // Feedback só espaços: ignorado.
  assert.equal(
    formatApprovalReplyMessage("P?", "aprovada", "   "),
    'resposta à sua aprovação ("P?"): aprovada',
  );
  // Truncamento em 200 chars (… no fim).
  const msg = formatApprovalReplyMessage("x".repeat(250), "aprovada");
  assert.ok(msg.includes(`"${"x".repeat(200)}…"`));
  // Exatamente 200: sem truncamento.
  const exata = "y".repeat(200);
  assert.ok(formatApprovalReplyMessage(exata, "aprovada").includes(`"${exata}"`));
});