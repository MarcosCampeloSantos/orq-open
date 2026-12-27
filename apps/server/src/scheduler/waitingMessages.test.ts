import test from "node:test";
import assert from "node:assert/strict";
import {
  formatApprovalMessage,
  formatApprovalReplyMessage,
  formatDependencyMessage,
  formatDelegationMessage,
  formatDelegationReplyMessage,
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

test("delegação: aguardando o alvo responder (singular/plural)", () => {
  assert.equal(formatDelegationMessage("devops"), "aguardando devops responder");
  assert.equal(formatDelegationMessage(null), "aguardando outro agente responder");
  // Mais de um alvo: texto plural, sem nome.
  assert.equal(formatDelegationMessage("devops", 2), "aguardando 2 agentes responderem");
  assert.equal(formatDelegationMessage(null, 3), "aguardando 3 agentes responderem");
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

test("retorno de delegação: done/erro/interrupção/devolveu-nada", () => {
  assert.equal(
    formatDelegationReplyMessage("devops", { kind: "done", text: "clonei o repositório" }),
    "retorno da delegação feita a devops:\n\nclonei o repositório",
  );
  assert.equal(
    formatDelegationReplyMessage("devops", { kind: "done", text: null }),
    "retorno da delegação feita a devops: o agente não devolveu texto.",
  );
  // Texto só espaços: mesmo caminho de 'não devolveu texto'.
  assert.equal(
    formatDelegationReplyMessage("devops", { kind: "done", text: "   " }),
    "retorno da delegação feita a devops: o agente não devolveu texto.",
  );
  assert.equal(
    formatDelegationReplyMessage("devops", { kind: "error", error: "motor fora do ar" }),
    "retorno da delegação feita a devops: falhou — motor fora do ar",
  );
  assert.equal(
    formatDelegationReplyMessage("devops", { kind: "interrupted" }),
    "retorno da delegação feita a devops: a tarefa foi interrompida pelo usuário.",
  );
});

test("retorno de delegação: truncamento do resultado em 2000 chars", () => {
  const curta = formatDelegationReplyMessage("qa", { kind: "done", text: "z".repeat(2000) });
  assert.ok(curta.endsWith("z".repeat(2000)), "exatamente 2000: sem truncamento");
  const longa = formatDelegationReplyMessage("qa", { kind: "done", text: "z".repeat(2100) });
  assert.ok(longa.includes("z".repeat(2000)), "mantém os primeiros 2000 chars");
  assert.ok(longa.endsWith("…"), "… no fim");
});