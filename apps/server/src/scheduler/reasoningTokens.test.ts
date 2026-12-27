import test from "node:test";
import assert from "node:assert/strict";

import type { SidecarSessionMessage } from "../opencode/OpencodeAdapter.js";
import { extractTurnDetails, resolveTurnOutcome } from "./turnOutcome.js";

// Extração de reasoning + tokens reais do turno (lógica pura).
// Formas confirmadas na sonda real do motor v2.6.7 (GET /api/session/{id}/message):
// - assistant: content[] com partes {type:"reasoning",text} e {type:"text",text};
// - tokens: {input, output, reasoning, cache:{read, write}};
// - reasoning NÃO é subconjunto de output (sonda: reasoning 44 > output 12);
// - a API devolve MAIS RECENTE PRIMEIRO (testes cobrem as duas ordens).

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

// Payload real: assistant com reasoning + tokens + cache (forma da sonda).
function assistantWithReasoningAndTokens(created: number): SidecarSessionMessage {
  return msg("assistant", created, {
    content: [
      { type: "reasoning", text: "The user is asking: what is 17 × 23?" },
      { type: "text", text: "17 × 23 = 391" },
    ],
    tokens: { input: 6090, output: 12, reasoning: 44, cache: { read: 7, write: 3 } },
  });
}

// 1. Payload COM reasoning + tokens + cache: reasoning extraído, componentes
// mapeados (cache.read vira cacheRead, separado de input) e total = soma.
test("assistant com reasoning + tokens + cache: detalhes completos", () => {
  const messages = [
    user("Quanto é 17×23?", 1_000),
    assistantWithReasoningAndTokens(1_100),
    msg("idle", 1_200, { outcome: "succeeded" }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, "The user is asking: what is 17 × 23?");
  assert.deepEqual(details.tokens, {
    input: 6090,
    output: 12,
    reasoning: 44,
    cacheRead: 7,
    total: 6090 + 12 + 44 + 7,
  });
  // O texto do turno continua vindo só das partes "text" (não vaza reasoning).
  assert.equal(resolveTurnOutcome(messages, 0).text, "17 × 23 = 391");
});

// 2. Payload SEM reasoning (modelo sem raciocínio): reasoning null, tokens
// continuam sendo extraídos.
test("assistant sem partes de reasoning: reasoning null e tokens intactos", () => {
  const messages = [
    user("oi", 1_000),
    msg("assistant", 1_100, {
      content: [{ type: "text", text: "olá" }],
      tokens: { input: 100, output: 20, cache: { read: 0, write: 0 } },
    }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, null);
  assert.deepEqual(details.tokens, {
    input: 100,
    output: 20,
    reasoning: null,
    cacheRead: 0,
    total: 120,
  });
});

// 3. Payload SEM tokens (motor não reportou): tokens null (nunca estimar),
// reasoning continua extraível.
test("assistant sem tokens: tokens null e reasoning intacto", () => {
  const messages = [
    user("pense", 1_000),
    msg("assistant", 1_100, {
      content: [
        { type: "reasoning", text: "pensando..." },
        { type: "text", text: "pronto" },
      ],
    }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, "pensando...");
  assert.equal(details.tokens, null);
});

// 4. Turno multistep (tool calls): tokens somam de TODAS as assistant do turno;
// reasoning ACUMULA de todas as assistants em ordem cronológica (os pensamentos
// intermediários não se perdem do histórico), separados por linha em branco.
test("multistep: tokens somam os steps e reasoning acumula todos os steps", () => {
  const messages = [
    user("pesquise e responda", 1_000),
    msg("assistant", 1_100, {
      content: [
        { type: "reasoning", text: "primeiro passo" },
        { type: "text", text: "vou pesquisar" },
      ],
      tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 0, write: 0 } },
    }),
    msg("idle", 1_150, { outcome: "succeeded" }),
    msg("assistant", 1_200, {
      content: [
        { type: "reasoning", text: "segundo passo" },
        { type: "text", text: "resposta final" },
      ],
      tokens: { input: 200, output: 20, reasoning: 7, cache: { read: 11, write: 0 } },
    }),
    msg("idle", 1_300, { outcome: "succeeded" }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, "primeiro passo\n\nsegundo passo");
  assert.deepEqual(details.tokens, {
    input: 300,
    output: 30,
    reasoning: 12,
    cacheRead: 11,
    total: 300 + 30 + 12 + 11,
  });
});

// 4b. Multistep com step intermediário SEM parte de reasoning: o step é pulado
// (sem gap vazio na acumulação); só os steps com pensamento entram.
test("multistep com passo sem reasoning: passo pulado na acumulação", () => {
  const messages = [
    user("três passos", 1_000),
    msg("assistant", 1_100, {
      content: [
        { type: "reasoning", text: "passo 1" },
        { type: "text", text: "a" },
      ],
    }),
    msg("assistant", 1_200, {
      content: [{ type: "text", text: "b" }], // step só de tool/text: sem reasoning
    }),
    msg("assistant", 1_300, {
      content: [
        { type: "reasoning", text: "passo 3" },
        { type: "text", text: "c" },
      ],
    }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, "passo 1\n\npasso 3");
});

// 5. Mensagens fora de ordem (mais recente primeiro, como a API devolve) ->
// ordenação por time.created: a acumulação de reasoning sai em ordem
// CRONOLÓGICA (não invertida) e os tokens somam como no caso 4.
test("ordem invertida da API não altera a extração (reasoning em ordem cronológica)", () => {
  const reversed = [
    msg("idle", 1_300, { outcome: "succeeded" }),
    msg("assistant", 1_200, {
      content: [
        { type: "reasoning", text: "segundo passo" },
        { type: "text", text: "resposta final" },
      ],
      tokens: { input: 200, output: 20, reasoning: 7, cache: { read: 11, write: 0 } },
    }),
    msg("idle", 1_150, { outcome: "succeeded" }),
    msg("assistant", 1_100, {
      content: [
        { type: "reasoning", text: "primeiro passo" },
        { type: "text", text: "vou pesquisar" },
      ],
      tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 0, write: 0 } },
    }),
    user("pesquise e responda", 1_000),
  ];
  const details = extractTurnDetails(reversed);
  assert.equal(details.reasoning, "primeiro passo\n\nsegundo passo");
  assert.deepEqual(details.tokens, {
    input: 300,
    output: 30,
    reasoning: 12,
    cacheRead: 11,
    total: 353,
  });
});

// 6. Turno sem assistant após o último user (falha rápida): tudo null — nunca
// reler reasoning/tokens de turno anterior.
test("sem assistant do turno: reasoning e tokens null (não relê turno antigo)", () => {
  const messages = [
    user("prompt antigo", 1_000),
    msg("assistant", 1_100, {
      content: [{ type: "reasoning", text: "pensamento antigo" }],
      tokens: { input: 999, output: 9, reasoning: 9, cache: { read: 9, write: 0 } },
    }),
    user("prompt novo", 2_000),
    msg("idle", 2_100, { outcome: "failed", error: { type: "ProviderError" } }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, null);
  assert.equal(details.tokens, null);
});

// 7. Partes malformadas (text não-string / parte sem type) não quebram a extração.
test("partes malformadas são ignoradas sem lançar erro", () => {
  const messages = [
    user("p", 1_000),
    msg("assistant", 1_100, {
      content: [
        { type: "reasoning" },
        { type: "reasoning", text: 42 as unknown as string }, // payload corromvido do motor
        { text: "sem type" },
      ],
    }),
  ];
  const details = extractTurnDetails(messages);
  assert.equal(details.reasoning, null);
  assert.equal(details.tokens, null);
});
