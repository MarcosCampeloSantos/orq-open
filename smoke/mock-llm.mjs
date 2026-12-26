// Mock de LLM openai-compatible para o smoke da Etapa 4 (ASCII-only).
// GET /v1/models -> 2 modelos fake; qualquer outro path -> 404.
// Porta via MOCK_PORT (padrao 4599); bind apenas em 127.0.0.1.
import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 4599);
const MODELS = ["mock-model-a", "mock-model-b"];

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
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock-llm listening on 127.0.0.1:${PORT}`);
});