// Limpeza dos dados de teste do smoke direto no SQLite (rodar apos o server
// descer: sem conexao aberta nao ha lock WAL).
// - Apaga demands/tasks/events/chat_messages (filhas antes das maes).
// - Reseta provider/modelo/effort/sessao ativa/estado dos agentes.
// - Remove providers custom residuais (execucao abortada antes do DELETE da
//   rota deixaria a linha e o POST custom do proximo smoke viraria 409).
// - Imprime contagens pre e post para o smoke assertar (events>0 prova que a
//   persistencia em `events` funcionou).
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dbPath = path.join(root, "data", "orq-open.db");

if (!existsSync(dbPath)) {
  console.log("cleanup: db ausente, nada a fazer");
  process.exit(0);
}

const db = new DatabaseSync(dbPath);

function tableExists(table) {
  const hit = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return Boolean(hit);
}

function count(table) {
  if (!tableExists(table)) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

const pre = {
  demands: count("demands"),
  tasks: count("tasks"),
  events: count("events"),
  chat: count("chat_messages"),
};

for (const sql of [
  "DELETE FROM events",
  "DELETE FROM chat_messages",
  "DELETE FROM tasks",
  "DELETE FROM demands",
]) {
  try {
    db.exec(sql);
  } catch (error) {
    console.log(`cleanup: aviso em "${sql}": ${String(error)}`);
  }
}

db.exec(
  `UPDATE agents SET provider_id = NULL, model_id = NULL, reasoning_effort = NULL,
     active_session_id = NULL, state = 'idle', state_message = NULL,
     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
);

// Providers custom: apaga apenas source='custom' (builtin fica intacto).
let customProviders = 0;
if (tableExists("providers")) {
  try {
    customProviders = Number(
      db.prepare("SELECT COUNT(*) AS n FROM providers WHERE source = 'custom'").get().n,
    );
    db.exec("DELETE FROM providers WHERE source = 'custom'");
  } catch (error) {
    console.log(`cleanup: aviso em providers custom: ${String(error)}`);
  }
}

const post = {
  demands: count("demands"),
  tasks: count("tasks"),
  events: count("events"),
  chat: count("chat_messages"),
};
const comProvider = Number(
  db.prepare("SELECT COUNT(*) AS n FROM agents WHERE provider_id IS NOT NULL").get().n,
);

console.log(
  `cleanup: pre demands=${pre.demands} tasks=${pre.tasks} events=${pre.events} chat=${pre.chat} | ` +
    `post demands=${post.demands} tasks=${post.tasks} events=${post.events} chat=${post.chat} | ` +
    `agentesComProvider=${comProvider} customProviders=${customProviders}`,
);
db.close();
