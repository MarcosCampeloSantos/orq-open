import test from "node:test";
import assert from "node:assert/strict";

import type { SidecarSessionMessage } from "../opencode/OpencodeAdapter.js";
import { hasTurnOutcome, resolveTurnOutcome } from "./turnOutcome.js";

// Desfecho de turno: `time.created` e `promptSentAt` são epoch em MILLISECONDS
// (confirmado no storage do motor v2.6.7 — mesma base de Date.now()). A API do
// side-car devolve MAIS RECENTE PRIMEIRO; os testes cobrem as duas ordens.

function msg(
  type: string,
  created: number,
  extra: Partial<SidecarSessionMessage> = {},
): SidecarSessionMessage {
  return { type, time: { created }, ...extra };
}

function user(text: string, created: number): SidecarSessionMessage {
  return msg("user", created, { payload: { text } });
}

function assistant(text: string, created: number): SidecarSessionMessage {
  return msg("assistant", created, { content: [{ type: "text", text }] });
}

// 1. idle 'failed' ANTIGO (< promptSentAt) + user/assistant novos -> o turno
// atual não herda o erro antigo: retorna o texto novo (error null).
test("idle failed antigo não vira erro fantasma: turno novo devolve o texto novo", () => {
  const promptSentAt = 1_500;
  const messages = [
    user("prompt antigo", 1_000),
    assistant("resposta antiga", 1_100),
    msg("idle", 1_200, { outcome: "failed", error: { type: "provider.no-route", message: "sem rota" } }),
    user("prompt novo", 2_000),
    assistant("resposta nova", 2_100),
  ];
  assert.deepEqual(resolveTurnOutcome(messages, promptSentAt), {
    text: "resposta nova",
    error: null,
  });
});

// 2. idle 'failed' NOVO (>= promptSentAt) -> erro real do motor, text null.
test("idle failed novo devolve o erro real (text null)", () => {
  const promptSentAt = 1_500;
  const messages = [
    user("prompt antigo", 1_000),
    assistant("resposta antiga", 1_100),
    user("prompt novo", 2_000),
    msg("idle", 2_100, { outcome: "failed", error: { type: "ProviderError", message: "modelo indisponível" } }),
  ];
  const outcome = resolveTurnOutcome(messages, promptSentAt);
  assert.equal(outcome.text, null);
  assert.match(outcome.error ?? "", /ProviderError/);
  assert.match(outcome.error ?? "", /modelo indisponível/);
});

// 3. Mensagens fora de ordem (mais recente primeiro, como a API devolve) ->
// ordena por time.created e chega no mesmo desfecho do caso 1.
test("mensagens fora de ordem (mais recente primeiro) são ordenadas corretamente", () => {
  const promptSentAt = 1_500;
  const messages = [
    assistant("resposta nova", 2_100),
    user("prompt novo", 2_000),
    msg("idle", 1_200, { outcome: "failed", error: { type: "provider.no-route", message: "sem rota" } }),
    assistant("resposta antiga", 1_100),
    user("prompt antigo", 1_000),
  ];
  assert.deepEqual(resolveTurnOutcome(messages, promptSentAt), {
    text: "resposta nova",
    error: null,
  });
});

// 4. Turno novo sem assistant após o último user -> text null (NÃO relê a
// assistant antiga da sessão).
test("turno novo sem assistant após user devolve text null", () => {
  const promptSentAt = 1_500;
  const messages = [
    user("prompt antigo", 1_000),
    assistant("resposta antiga", 1_100),
    msg("idle", 1_300, { outcome: "succeeded" }),
    user("prompt novo", 2_000),
    msg("idle", 2_200, { outcome: "succeeded" }),
  ];
  assert.deepEqual(resolveTurnOutcome(messages, promptSentAt), { text: null, error: null });
});

// 5. hasTurnOutcome: true apenas para idle >= promptSentAt (borda == conta);
// mensagem sem time.created (?? 0) e tipos não-idle nunca contam.
test("hasTurnOutcome só conta idle >= promptSentAt", () => {
  const promptSentAt = 1_500;
  assert.equal(hasTurnOutcome([msg("idle", 1_000, { outcome: "succeeded" })], promptSentAt), false);
  assert.equal(hasTurnOutcome([msg("idle", 1_500, { outcome: "succeeded" })], promptSentAt), true);
  assert.equal(
    hasTurnOutcome([msg("idle", 2_000, { outcome: "failed", error: { type: "x" } })], promptSentAt),
    true,
  );
  assert.equal(hasTurnOutcome([], promptSentAt), false);
  assert.equal(hasTurnOutcome([{ type: "idle", outcome: "succeeded" }], promptSentAt), false);
  assert.equal(hasTurnOutcome([user("p", 2_000), assistant("a", 2_100)], promptSentAt), false);
});
