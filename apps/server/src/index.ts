import cors from "@fastify/cors";
import Fastify from "fastify";
import { APP_NAME } from "@orq-open/shared";
import { registerAccountRoutes } from "./api/accounts.js";
import { registerAgentRoutes } from "./api/agents.js";
import { registerChatRoutes } from "./api/chat.js";
import { registerDemandRoutes } from "./api/demands.js";
import { registerEventRoutes } from "./api/events.js";
import { registerModelRoutes } from "./api/models.js";
import { registerPermissionRoutes } from "./api/permissions.js";
import { registerProviderRoutes } from "./api/providers.js";
import { registerSettingsRoutes } from "./api/settings.js";
import { registerSidecarRoutes } from "./api/sidecar.js";
import { registerStateRoutes } from "./api/state.js";
import { registerTaskRoutes } from "./api/tasks.js";
import { registerWorkflowRoutes } from "./api/workflows.js";
import { dbPath } from "./db/index.js";
import { runMigrations } from "./db/migrations.js";
import { seed } from "./db/seed.js";
import { Orchestrator } from "./orchestrator/Orchestrator.js";
import { Scheduler } from "./scheduler/Scheduler.js";
import { SidecarManager } from "./sidecar/SidecarManager.js";
import { EventBus } from "./services/EventBus.js";
import { initModelCatalog } from "./services/modelCatalog.js";
import { SidecarEventBridge } from "./services/SidecarEventBridge.js";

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

// Catálogo de modelos: fonte única (motor + config isolada + metadados SQLite).
initModelCatalog(sidecar);

await server.register(cors, { origin: DEV_SERVER_ORIGINS });

// Tolerar corpo JSON vazio: o cliente web sempre envia Content-Type:
// application/json mesmo sem body (ex.: POST /api/models/test com {}).
// O parser default do Fastify recusaria com 400 (FST_ERR_CTP_EMPTY_JSON_BODY).
server.addContentTypeParser(
  "application/json",
  { parseAs: "string" },
  (_request, body, done) => {
    const raw = typeof body === "string" ? body : body.toString("utf8");
    if (raw.trim() === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (error) {
      done(error as Error);
    }
  },
);

// Núcleo de execução: hub de eventos -> ponte do stream do side-car ->
// scheduler (fila + semáforos) -> orquestrador (workflow/gates/handoffs).
const bus = new EventBus();
const bridge = new SidecarEventBridge(sidecar, {
  info: (msg) => server.log.info(msg),
  warn: (msg) => server.log.warn(msg),
});
const scheduler = new Scheduler({
  sidecar,
  bus,
  bridge,
  logger: {
    info: (msg) => server.log.info(msg),
    warn: (msg) => server.log.warn(msg),
  },
});
const orchestrator = new Orchestrator({
  bus,
  scheduler,
  logger: {
    info: (msg) => server.log.info(msg),
    warn: (msg) => server.log.warn(msg),
  },
});

registerStateRoutes(server, sidecar, scheduler);
registerSettingsRoutes(server, sidecar);
registerAccountRoutes(server, sidecar, scheduler);
registerAgentRoutes(server, sidecar);
registerModelRoutes(server);
registerProviderRoutes(server);
registerSidecarRoutes(server, sidecar);
registerEventRoutes(server, bus, scheduler);
registerChatRoutes(server, scheduler);
registerPermissionRoutes(server, sidecar);
registerDemandRoutes(server, orchestrator);
registerTaskRoutes(server, orchestrator);
registerWorkflowRoutes(server);

server.get("/api/health", async () => ({ ok: true, name: APP_NAME }));

// Hook de encerramento registrado ANTES do listen: Fastify 5 recusa addHook
// depois de iniciado (FST_ERR_INSTANCE_ALREADY_LISTENING) e o processo morre.
server.addHook("onClose", async () => {
  scheduler.stop();
  bridge.stop();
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

// Ponte + scheduler sobem mesmo com side-car fora: a ponte re-pola o status a
// cada 2s e assina o stream quando ele ficar pronto; o tick do scheduler é
// no-op enquanto não houver adapter (a fila persistente espera no SQLite).
bridge.start();
scheduler.start();

// Shutdown limpo: SIGINT/SIGTERM fecham o Fastify (onClose derruba o side-car).
sidecar.registerShutdownHandlers(async () => {
  await server.close();
});
