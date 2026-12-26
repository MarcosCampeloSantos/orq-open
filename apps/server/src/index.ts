import cors from "@fastify/cors";
import Fastify from "fastify";
import { APP_NAME } from "@orq-open/shared";
import { registerAgentRoutes } from "./api/agents.js";
import { registerProviderRoutes } from "./api/providers.js";
import { registerSidecarRoutes } from "./api/sidecar.js";
import { registerStateRoutes } from "./api/state.js";
import { dbPath } from "./db/index.js";
import { runMigrations } from "./db/migrations.js";
import { seed } from "./db/seed.js";
import { SidecarManager } from "./sidecar/SidecarManager.js";

const HOST = "127.0.0.1";
const PORT = 3100;

// CORS liberado apenas para o dev server local do web (Vite).
const DEV_SERVER_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

// DB + migrations + seed antes de aceitar conexões.
runMigrations();
seed();

const server = Fastify({ logger: true });

// Side-car OpenCode isolado (data/opencode-home); falha de init não derruba o Fastify.
const sidecar = new SidecarManager({
  logger: {
    info: (msg) => server.log.info(msg),
    warn: (msg) => server.log.warn(msg),
    error: (msg) => server.log.error(msg),
  },
});

await server.register(cors, { origin: DEV_SERVER_ORIGINS });

registerStateRoutes(server, sidecar);
registerAgentRoutes(server);
registerProviderRoutes(server, sidecar);
registerSidecarRoutes(server, sidecar);

server.get("/api/health", async () => ({ ok: true, name: APP_NAME }));

// Hook de encerramento registrado ANTES do listen: Fastify 5 recusa addHook
// depois de iniciado (FST_ERR_INSTANCE_ALREADY_LISTENING) e o processo morre.
server.addHook("onClose", async () => {
  await sidecar.stop();
});

try {
  await server.listen({ host: HOST, port: PORT });
  server.log.info({ dbPath }, "banco pronto");
} catch (error) {
  server.log.error(error);
  process.exit(1);
}

try {
  const status = await sidecar.start();
  if (!status.ready) {
    server.log.warn({ lastError: status.lastError }, "side-car não iniciou");
  }
} catch (error) {
  server.log.warn({ err: error }, "side-car não iniciou");
}

// Shutdown limpo: SIGINT/SIGTERM fecham o Fastify (onClose derruba o side-car).
sidecar.registerShutdownHandlers(async () => {
  await server.close();
});
