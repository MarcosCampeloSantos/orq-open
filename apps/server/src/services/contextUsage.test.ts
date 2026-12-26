import test from "node:test";
import assert from "node:assert/strict";

import {
  COMPACTION_MARKER,
  NEW_SESSION_MARKER,
  computeUsedTokens,
  type ContextUsageMessage,
} from "./contextUsage.js";

// Uso de contexto da barra do chat (Fase 3) — lógica pura.
// Regra: tokensInput + tokensCacheRead do turno assistant MAIS RECENTE com
// tokens APÓS o último marcador "— Nova sessão —". Compactação NÃO divide o
// escopo (só a nova sessão divide); turno falho sem tokens não zera a barra.

function msg(
  role: string,
  content: string,
  extra: Partial<ContextUsageMessage> = {},
): ContextUsageMessage {
  return { role, content, ...extra };
}

function assistant(tokens: { input?: number; cacheRead?: number }): ContextUsageMessage {
  return msg("assistant", "resposta", {
    tokensInput: tokens.input ?? null,
    tokensCacheRead: tokens.cacheRead ?? null,
  });
}

const user = (text: string) => msg("user", text);
const system = (content: string) => msg("system", content);

test("marcadores de sistema são estáveis", () => {
  assert.equal(NEW_SESSION_MARKER, "— Nova sessão —");
  assert.equal(COMPACTION_MARKER, "— Contexto compactado —");
});

test("histórico vazio: 0", () => {
  assert.equal(computeUsedTokens([]), 0);
});

test("sem turno assistant: 0 (nunca inventa uso)", () => {
  assert.equal(computeUsedTokens([user("olá"), user("tudo bem?")]), 0);
});

test("soma tokensInput + tokensCacheRead do último turno com tokens", () => {
  const history = [
    user("oi"),
    assistant({ input: 40_000, cacheRead: 2_000 }),
    user("de novo"),
    assistant({ input: 41_000, cacheRead: 1_500 }),
  ];
  assert.equal(computeUsedTokens(history), 42_500);
});

test("apenas cacheRead (> 0) conta", () => {
  const history = [assistant({ input: 0, cacheRead: 3_000 })];
  assert.equal(computeUsedTokens(history), 3_000);
});

test("campos ausentes/null contam como 0", () => {
  const history = [msg("assistant", "sem tokens"), assistant({ input: 500 })];
  assert.equal(computeUsedTokens(history), 500);
});

test("turno falho sem tokens NÃO zera a barra (usa o último turno bom)", () => {
  const history = [
    assistant({ input: 10_000, cacheRead: 1_000 }),
    msg("assistant", "resposta falhou"), // sem tokens
  ];
  assert.equal(computeUsedTokens(history), 11_000);
});

test("marcador '— Nova sessão —' divide o escopo: sessão anterior não vaza", () => {
  const history = [
    user("sessão antiga"),
    assistant({ input: 90_000, cacheRead: 5_000 }),
    system(NEW_SESSION_MARKER),
    user("sessão nova"),
  ];
  // Sem turno na sessão atual: 0 — nunca herda os 95k da sessão anterior.
  assert.equal(computeUsedTokens(history), 0);
});

test("após o marcador, turno novo conta só ele", () => {
  const history = [
    assistant({ input: 90_000, cacheRead: 5_000 }),
    system(NEW_SESSION_MARKER),
    user("oi"),
    assistant({ input: 1_200, cacheRead: 300 }),
  ];
  assert.equal(computeUsedTokens(history), 1_500);
});

test("vários marcadores: vale só o ÚLTIMO", () => {
  const history = [
    assistant({ input: 50_000 }),
    system(NEW_SESSION_MARKER),
    assistant({ input: 20_000 }),
    system(NEW_SESSION_MARKER),
    assistant({ input: 3_000, cacheRead: 500 }),
  ];
  assert.equal(computeUsedTokens(history), 3_500);
});

test("compactação NÃO divide o escopo (barra reflete o turno seguinte)", () => {
  const history = [
    assistant({ input: 90_000, cacheRead: 5_000 }),
    system(COMPACTION_MARKER),
    // Turno pós-compactação reporta tokens reais menores — a barra se corrige.
    assistant({ input: 12_000, cacheRead: 800 }),
  ];
  assert.equal(computeUsedTokens(history), 12_800);
});

test("mensagens system com outro texto não dividem o escopo", () => {
  const history = [
    assistant({ input: 10_000 }),
    system("algum aviso futuro"),
    assistant({ input: 11_000 }),
  ];
  assert.equal(computeUsedTokens(history), 11_000);
});

test("mensagem do usuário com texto de marcador não conta como divisor", () => {
  const history = [
    assistant({ input: 10_000 }),
    user(NEW_SESSION_MARKER), // só role 'system' divide
    assistant({ input: 12_000 }),
  ];
  assert.equal(computeUsedTokens(history), 12_000);
});
