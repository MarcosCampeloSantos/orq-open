import test from "node:test";
import assert from "node:assert/strict";

import type {
  SidecarMessagePart,
  SidecarSessionMessage,
} from "../opencode/OpencodeAdapter.js";
import {
  ACTIVITY_MAX_COUNT,
  ACTIVITY_MAX_TEXT,
  applyToolFrame,
  capActivities,
  extractTurnActivities,
  redactSecrets,
  sanitizeActivity,
  summarizeToolInput,
  truncateText,
} from "./chatActivity.js";

// Atividades detalhadas do turno (Fase 1) — lógica pura.
// Formas confirmadas na sonda real do motor v2.6.7:
// - parte tool em mensagem assistant: {type:"tool", id, name, executed,
//   state:{status:"completed"|"error"|"running"|"streaming", input, content,
//   error}}; inputs: read{path}; write{content,path}; shell{command,timeout};
//   glob{pattern}; grep{pattern}; subagent{agent,description,prompt};
// - frames `.tool.`: input.started{id,name} / called{id,input} /
//   success{id,content} / failed{id,error,content};
// - a API devolve MAIS RECENTE PRIMEIRO (testes cobrem as duas ordens).

function msg(
  type: string,
  created: number,
  extra: Partial<SidecarSessionMessage> = {},
): SidecarSessionMessage {
  return { type, time: { created }, ...extra };
}

function toolPart(
  id: string,
  name: string,
  opts: {
    status?: string;
    input?: Record<string, unknown>;
    content?: { type?: string; text?: string; uri?: string }[];
    error?: { type?: string; message?: string };
  } = {},
): SidecarMessagePart {
  return {
    type: "tool",
    id,
    name,
    executed: true,
    state: {
      status: opts.status ?? "completed",
      ...(opts.input ? { input: opts.input } : {}),
      ...(opts.content ? { content: opts.content } : {}),
      ...(opts.error ? { error: opts.error } : {}),
    },
  };
}

function item(extra: Partial<Parameters<typeof sanitizeActivity>[0]> = {}) {
  return sanitizeActivity({
    id: "prt_1",
    kind: "tool",
    name: "read",
    status: "running",
    ...extra,
  });
}

// ------------------------------------------------------------- redação ----

test("redactSecrets cobre as formas conhecidas de credencial", () => {
  assert.equal(
    redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc"),
    "Authorization: Bearer [redigido]",
  );
  assert.equal(redactSecrets("api_key=abc123XYZ"), "api_key=[redigido]");
  assert.equal(redactSecrets("token=ghp_123"), "token=[redigido]");
  assert.equal(redactSecrets("password=hunter2!"), "password=[redigido]");
  assert.equal(
    redactSecrets("chave sk-abcdefghijklmnopqrstuvwxyz1234567890 aqui"),
    "chave sk-[redigido] aqui",
  );
  assert.equal(
    redactSecrets("AIzaSyD-1234567890abcdefghij"),
    "AIza[redigido]",
  );
});

test("redactSecrets cobre tokens do GitHub por prefixo (contas conectadas)", () => {
  // Prefixos reais do GitHub; o padrão exige ≥8 chars após o prefixo.
  // Sem "token="/"api_key=" por perto — só o prefixo pega.
  assert.equal(
    redactSecrets("token ghp_1234567890abcdef aqui"),
    "token ghp_[redigido] aqui",
  );
  assert.equal(redactSecrets("gho_1234567890abcdef"), "gho_[redigido]");
  assert.equal(
    redactSecrets("ghu_1234567890abcdef e ghs_1234567890abcdef"),
    "ghu_[redigido] e ghs_[redigido]",
  );
  assert.equal(redactSecrets("ghr_1234567890abcdef"), "ghr_[redigido]");
  assert.equal(
    redactSecrets("github_pat_11ABCDEF0123456789_xyz"),
    "github_pat_[redigido]",
  );
  assert.equal(redactSecrets("ghp_123"), "ghp_123"); // curto: não é token
});

test("redactSecrets é case-insensitive e não pega texto comum", () => {
  assert.equal(redactSecrets("Password=Secreto123"), "password=[redigido]");
  assert.equal(redactSecrets("tokens: 128 in · 340 out"), "tokens: 128 in · 340 out");
  assert.equal(redactSecrets("sk-123"), "sk-123"); // curto: não é chave
  assert.equal(redactSecrets("sem segredo algum"), "sem segredo algum");
});

// ----------------------------------------------------------- truncamento ----

test("truncateText mantém textos ≤ max e marca o excedente", () => {
  assert.equal(truncateText("abc", 10), "abc");
  assert.equal(truncateText("abcdefghij", 10), "abcdefghij"); // limite exato
  const cut = truncateText("a".repeat(50), 10);
  assert.equal(cut, `${"a".repeat(10)}…[truncado]`);
});

test("sanitizeActivity trunca summary/output e redige segredos", () => {
  const sanitized = sanitizeActivity({
    id: "prt_1",
    kind: "tool",
    name: "shell",
    status: "completed",
    summary: "executar: echo ok",
    output: `token=segredo ${"x".repeat(ACTIVITY_MAX_TEXT)}`,
  });
  assert.equal(sanitized.summary, "executar: echo ok");
  assert.ok(sanitized.output!.startsWith("token=[redigido]"));
  assert.ok(sanitized.output!.endsWith("…[truncado]"));
  assert.ok(sanitized.output!.length <= ACTIVITY_MAX_TEXT + "[truncado]".length + 1);
});

test("capActivities mantém até 40 e marca o excedente", () => {
  const many = Array.from({ length: 45 }, (_, i) => item({ id: `prt_${i}` }));
  const capped = capActivities(many);
  assert.equal(capped.length, ACTIVITY_MAX_COUNT + 1);
  assert.equal(capped[0]!.id, "prt_0");
  assert.equal(capped[ACTIVITY_MAX_COUNT - 1]!.id, "prt_39");
  const marker = capped[ACTIVITY_MAX_COUNT]!;
  assert.equal(marker.name, "[truncado]");
  assert.equal(marker.summary, "5 atividade(s) adicional(ns) não exibidas");
  // Dentro do teto: lista intacta (sem marcador).
  const few = Array.from({ length: 40 }, (_, i) => item({ id: `prt_${i}` }));
  assert.equal(capActivities(few).length, 40);
});

// --------------------------------------------------------------- resumos ----

test("summarizeToolInput gera resumo legível por ferramenta", () => {
  assert.equal(summarizeToolInput("read", { path: "src/a.ts", limit: 100 }), "ler src/a.ts");
  assert.equal(summarizeToolInput("write", { path: "src/a.ts", content: "..." }), "escrever src/a.ts");
  assert.equal(summarizeToolInput("shell", { command: "pnpm test", timeout: 1000 }), "executar: pnpm test");
  assert.equal(summarizeToolInput("glob", { pattern: "**/*.ts" }), "buscar **/*.ts");
  assert.equal(summarizeToolInput("grep", { pattern: "TODO" }), "procurar TODO");
  assert.equal(
    summarizeToolInput("subagent", { agent: "revisor", description: "revisar código" }),
    "delegar para revisor: revisar código",
  );
  // Sem input / argumentos vazios: fallbacks honestos.
  assert.equal(summarizeToolInput("read"), "read");
  assert.equal(summarizeToolInput("read", {}), "ler arquivo");
  assert.equal(summarizeToolInput("webfetch", { url: "https://exemplo.dev" }), "webfetch https://exemplo.dev");
  assert.equal(summarizeToolInput("toolxyz", { outro: "valor" }), "toolxyz");
});

// ------------------------------------------------------ frames (ao vivo) ----

test("applyToolFrame percorre o ciclo de vida started -> called -> success", () => {
  const started = applyToolFrame(undefined, "session.tool.input.started", {
    sessionID: "ses_1",
    id: "prt_1",
    name: "shell",
  });
  assert.deepEqual(started, {
    id: "prt_1",
    kind: "tool",
    name: "shell",
    status: "running",
    summary: null,
    output: null,
  });

  const called = applyToolFrame(started!, "session.tool.called", {
    sessionID: "ses_1",
    id: "prt_1",
    input: { command: "git status" },
    executed: true,
  });
  assert.equal(called!.status, "running");
  assert.equal(called!.summary, "executar: git status");

  const success = applyToolFrame(called!, "session.tool.success", {
    sessionID: "ses_1",
    id: "prt_1",
    content: [{ type: "text", text: "nothing to commit" }],
    executed: true,
  });
  assert.equal(success!.status, "completed");
  assert.equal(success!.output, "nothing to commit");
  assert.equal(success!.summary, "executar: git status"); // summary preservado
});

test("applyToolFrame marca erro com motivo e saída parcial", () => {
  const failed = applyToolFrame(undefined, "session.tool.failed", {
    sessionID: "ses_1",
    id: "prt_2",
    name: "shell",
    error: { type: "ProcessExitError", message: "exit code 1" },
    content: [{ type: "text", text: "boom" }],
  });
  assert.equal(failed!.status, "error");
  assert.equal(failed!.output, "erro: exit code 1\nboom");
});

test("applyToolFrame ignora frames que não mudam a atividade", () => {
  const current = item();
  assert.equal(applyToolFrame(current, "session.tool.progress", { id: "prt_1", metadata: {} }), null);
  assert.equal(applyToolFrame(current, "session.tool.durable", { id: "prt_1", data: {} }), null);
  assert.equal(applyToolFrame(current, "session.tool.input.ended", { id: "prt_1", text: "x" }), null);
  assert.equal(applyToolFrame(current, "session.tool.called", { input: {} }), null); // sem id
});

test("applyToolFrame classifica delegação como subagente", () => {
  const started = applyToolFrame(undefined, "session.tool.input.started", {
    id: "prt_3",
    name: "subagent",
  });
  assert.equal(started!.kind, "subagent");
});

// ------------------------------------------------- extração das mensagens ----

test("extractTurnActivities ordena por tempo e ignora turno anterior", () => {
  // API devolve MAIS RECENTE PRIMEIRO: assistant atual primeiro, antiga depois.
  const messages = [
    msg("assistant", 300, {
      content: [
        { type: "text", text: "resposta final" },
        toolPart("prt_new", "read", { input: { path: "novo.ts" } }),
      ],
    }),
    msg("user", 200, { payload: { text: "prompt atual" } }),
    msg("assistant", 100, {
      content: [toolPart("prt_old", "shell", { input: { command: "ls" } })],
    }),
  ];
  const activities = extractTurnActivities(messages);
  assert.deepEqual(
    activities.map((a) => a.id),
    ["prt_new"], // partes do turno ANTIGO (antes do último user) não contam
  );
  assert.equal(activities[0]!.summary, "ler novo.ts");
  assert.equal(activities[0]!.status, "completed");
});

test("extractTurnActivities mapeia status, output e redige segredos", () => {
  const messages = [
    msg("user", 100, { payload: { text: "oi" } }),
    msg("assistant", 200, {
      content: [
        toolPart("prt_1", "shell", {
          status: "error",
          input: { command: "curl -H 'Authorization: Bearer topsegredo' api" },
          error: { type: "ProcessExitError", message: "exit 1" },
          content: [{ type: "text", text: "falhou com Bearer abc123" }],
        }),
        toolPart("prt_2", "read", { status: "running", input: { path: "a.ts" } }),
      ],
    }),
  ];
  const activities = extractTurnActivities(messages);
  assert.equal(activities.length, 2);
  assert.equal(activities[0]!.status, "error");
  assert.equal(activities[0]!.output, "erro: exit 1\nfalhou com Bearer [redigido]");
  assert.equal(activities[0]!.summary, "executar: curl -H 'Authorization: Bearer [redigido]' api");
  assert.equal(activities[1]!.status, "running"); // streaming/running -> running
  assert.equal(activities[1]!.summary, "ler a.ts");
});

test("extractTurnActivities soma steps multi-part e aplica o teto", () => {
  const parts: SidecarMessagePart[] = [];
  for (let i = 0; i < 45; i++) {
    parts.push(toolPart(`prt_${i}`, "read", { input: { path: `f${i}.ts` } }));
  }
  const messages = [
    msg("user", 100, { payload: { text: "oi" } }),
    msg("assistant", 200, { content: parts }),
  ];
  const activities = extractTurnActivities(messages);
  assert.equal(activities.length, ACTIVITY_MAX_COUNT + 1);
  assert.equal(activities[activities.length - 1]!.name, "[truncado]");
});

test("extractTurnActivities sem tool parts devolve lista vazia", () => {
  const messages = [
    msg("user", 100, { payload: { text: "oi" } }),
    msg("assistant", 200, { content: [{ type: "text", text: "olá" }] }),
    msg("idle", 300, { outcome: "succeeded" }),
  ];
  assert.deepEqual(extractTurnActivities(messages), []);
});
