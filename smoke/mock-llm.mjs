// Mock de LLM openai-compatible para o smoke (ASCII-only).
// GET  /v1/models           -> 2 modelos fake.
// POST /v1/chat/completions -> completion OpenAI-compatible (SSE por padrao;
//   JSON quando stream=false). Duracao total configuravel via MOCK_CHAT_MS
//   (padrao 800): o texto e dividido em chunks espalhados no tempo, o que
//   permite observar streaming e sobreposicao de requests.
// GET  /mock/requests       -> log dos requests de chat recebidos
//   ({ id, model, promptTail, startedAt, endedAt, aborted }) — base para a
//   prova de semáforo (back-end/front-end nunca simultâneos com maxConcurrency=1).
// POST /mock/reset          -> limpa o log.
// Porta via MOCK_PORT (padrao 4599); bind apenas em 127.0.0.1.
import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 4599);
const CHAT_MS = Number(process.env.MOCK_CHAT_MS ?? 800);
const MODELS = ["mock-model-a", "mock-model-b"];

// Log de requests de chat (timestamps em ms epoch).
const requests = [];
let nextId = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Ultimo texto de role 'user': content string OU array de parts {type:'text'}.
function lastUserText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .filter((part) => part && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join(" ");
    }
  }
  return "";
}

// System prompt recebido (para provar que agents.system da config chega ao modelo).
function systemText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const message of messages) {
    if (!message || message.role !== "system") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .filter((part) => part && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join(" ");
    }
  }
  return "";
}

async function handleChat(req, res) {
  const raw = await readBody(req);
  let body = {};
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    body = {};
  }
  const model = typeof body.model === "string" ? body.model : MODELS[0];
  const userText = lastUserText(body);
  const promptTail = userText.slice(-160).replace(/\s+/g, " ").trim();
  // Primeiros 400 chars: contem "# Demanda: ..." + "## Sua etapa: <step>" —
  // chave para identificar o step de cada request (prova de semáforo).
  const promptHead = userText.slice(0, 400).replace(/\s+/g, " ").trim();
  const record = {
    id: nextId++,
    model,
    promptTail,
    promptHead,
    systemTail: systemText(body).slice(-200),
    systemFull: systemText(body),
    startedAt: Date.now(),
    endedAt: null,
    aborted: false,
  };
  requests.push(record);

  const text = `Resposta do ${model} para: ${promptTail || "(sem prompt)"}`;
  const stream = body.stream !== false;
  const id = `chatcmpl-mock-${record.id}`;
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: "chat.completion.chunk", created, model };

  // Cliente desconectou (interrupt/abort): marca e para de escrever.
  let clientGone = false;
  req.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      record.aborted = true;
      record.endedAt = Date.now();
    }
  });

  if (!stream) {
    await sleep(CHAT_MS);
    if (clientGone) return;
    record.endedAt = Date.now();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const write = (chunk) => {
    if (clientGone || !res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  const CHUNKS = 4;
  const piece = Math.ceil(text.length / CHUNKS);
  const step = Math.max(10, Math.floor(CHAT_MS / (CHUNKS + 1)));

  write({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
  for (let i = 0; i < CHUNKS; i++) {
    await sleep(step);
    if (clientGone) return;
    write({
      ...base,
      choices: [
        {
          index: 0,
          delta: { content: text.slice(i * piece, (i + 1) * piece) },
          finish_reason: null,
        },
      ],
    });
  }
  await sleep(step);
  if (clientGone) return;
  write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  res.write("data: [DONE]\n\n");
  record.endedAt = Date.now();
  res.end();
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && url.pathname === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        data: MODELS.map((id) => ({ id, object: "model" })),
      }),
    );
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    handleChat(req, res).catch((error) => {
      if (!res.writableEnded) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/mock/requests") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(requests.map(({ systemFull, ...rest }) => rest)));
    return;
  }

  // Registro completo do último request (inclui systemFull) — usado na descoberta.
  if (req.method === "GET" && url.pathname === "/mock/last") {
    const last = requests[requests.length - 1] ?? null;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(last));
    return;
  }

  if (req.method === "POST" && url.pathname === "/mock/reset") {
    requests.length = 0;
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-llm listening on 127.0.0.1:${PORT} (chat ${CHAT_MS}ms)`);
});
