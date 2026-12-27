import { countTable, db, queryRun } from "./index.js";

type Migration = { version: number; name: string; sql?: string; up?: () => void };

// v2: scheduler + chat direto + metadados de execução (Etapa 5).
// Idempotente de verdade: ALTER TABLE só quando a coluna não existe ainda
// (PRAGMA table_info), CREATE sempre IF NOT EXISTS.
function columnExists(table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((row) => row.name === column);
}

function addColumn(table: string, column: string, definition: string): void {
  if (columnExists(table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function upV2(): void {
  addColumn("agents", "active_session_id", "TEXT");
  addColumn("agents", "state", "TEXT NOT NULL DEFAULT 'idle'");
  addColumn("agents", "state_message", "TEXT");

  addColumn("tasks", "priority", "INTEGER NOT NULL DEFAULT 0");
  addColumn("tasks", "feedback", "TEXT");
  addColumn("tasks", "started_at", "TEXT");
  addColumn("tasks", "finished_at", "TEXT");
  addColumn("tasks", "error_message", "TEXT");

  addColumn("demands", "repo_path", "TEXT");

  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      directory TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_agent ON chat_messages(agent_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
  `);
}

// v3: providers vira SOMENTE metadados próprios (max_concurrency/enabled por
// providerId). O catálogo de provedores/modelos passa a viver na config
// isolada do motor (fonte única) — ver sidecar/configGenerator.ts.
// DROP COLUMN exige SQLite 3.35+ (node:sqlite do Node 22 atende). A FK de
// agents.provider_id aponta para providers(id) e não é afetada.
function upV3(): void {
  // Defaults de concorrência por tipo ANTES de perder a coluna 'kind':
  // nuvem -> 3; locais mantêm o valor existente (1).
  db.exec("UPDATE providers SET max_concurrency = 3 WHERE kind = 'cloud'");
  for (const column of [
    "name",
    "source",
    "protocol",
    "kind",
    "base_url",
    "api_key",
    "models",
    "configured",
    "created_at",
    "updated_at",
  ]) {
    if (columnExists("providers", column)) {
      db.exec(`ALTER TABLE providers DROP COLUMN ${column}`);
    }
  }
}

// v4: limites manuais de contexto/saída por modelo (metadados próprios do
// app). O valor efetivo vive na config isolada (providers.<id>.models.<id>
// .limit.{context,output}); esta tabela registra apenas o que o usuário
// configurou à mão — o refresh não sobrescreve o contexto desses modelos
// ("manual vence"). NULL = sem override manual (valor vem do cadastro/endpoint).
function upV4(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_limits (
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      context_limit INTEGER,
      output_limit INTEGER,
      PRIMARY KEY (provider_id, model_id)
    );
  `);
}

// v5: verificação de acesso por modelo (sonda mínima — a listagem pública de
// modelos não filtra por conta; só a requisição de uso revela: 402 saldo,
// 429 cota, 401/403 permissão). Status: ok | blocked | unknown. A UI marca em
// vermelho os bloqueados ("a conta atual não pode usar").
function upV5(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_access (
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      detail TEXT,
      checked_at TEXT NOT NULL,
      PRIMARY KEY (provider_id, model_id)
    );
  `);
}

// v6: reasoning + tokens reais no chat. O motor (v2.6.7) reporta por mensagem
// assistant: partes content[{type:"reasoning",text}] e tokens
// {input, output, reasoning, cache:{read, write}} (frame session.step.ended e
// GET /api/session/{id}/message). Colunas separadas — tokens_cache_read nunca
// se mistura com tokens_input. Idempotente: ADD COLUMN só quando a coluna não
// existe (PRAGMA table_info).
function upV6(): void {
  addColumn("chat_messages", "reasoning", "TEXT");
  addColumn("chat_messages", "tokens_input", "INTEGER");
  addColumn("chat_messages", "tokens_output", "INTEGER");
  addColumn("chat_messages", "tokens_reasoning", "INTEGER");
  addColumn("chat_messages", "tokens_cache_read", "INTEGER");
  addColumn("chat_messages", "tokens_total", "INTEGER");
}

// v7: evolução do chat (Fase 1) — atividades detalhadas do turno + tempos.
// activities_json = JSON array de ChatActivityItem (já truncado + redigido na
// origem; NULL = turno sem atividades registradas). duration_ms/queue_wait_ms
// em milissegundos (NULL = motor/sessão não reportou). Idempotente: ADD
// COLUMN só quando a coluna não existe (PRAGMA table_info).
function upV7(): void {
  addColumn("chat_messages", "activities_json", "TEXT");
  addColumn("chat_messages", "duration_ms", "INTEGER");
  addColumn("chat_messages", "queue_wait_ms", "INTEGER");
}

// v8: configurações do app (aba Configurações) — tabela app_settings guarda
// pares chave/valor (memory_vault_path, global_agent_rules). Idempotente:
// CREATE TABLE IF NOT EXISTS.
function upV8(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

// v9: origem da delegação no chat (Bloco 1 — servidor MCP office):
// chat_messages.origin_agent_id registra QUAL agente delegou a mensagem
// (tool `delegar`); mensagens humanas diretas e de sistema ficam NULL.
// Idempotente: ADD COLUMN só quando a coluna não existe (PRAGMA table_info).
function upV9(): void {
  addColumn("chat_messages", "origin_agent_id", "TEXT");
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "core_tables",
    sql: `
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        protocol TEXT NOT NULL,
        kind TEXT NOT NULL,
        base_url TEXT,
        api_key TEXT,
        models TEXT NOT NULL DEFAULT '[]',
        max_concurrency INTEGER NOT NULL DEFAULT 1,
        configured INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role_title TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
        model_id TEXT,
        reasoning_effort TEXT,
        allowed_tools TEXT NOT NULL DEFAULT '[]',
        can_write_memory INTEGER NOT NULL DEFAULT 0,
        desk_x REAL NOT NULL DEFAULT 0,
        desk_y REAL NOT NULL DEFAULT 0,
        desk_z REAL NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        steps TEXT NOT NULL DEFAULT '[]',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS demands (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued',
        workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        demand_id TEXT NOT NULL REFERENCES demands(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "scheduler_chat_v2",
    up: upV2,
  },
  {
    version: 3,
    name: "providers_metadata_v3",
    up: upV3,
  },
  {
    version: 4,
    name: "model_limits_v4",
    up: upV4,
  },
  {
    version: 5,
    name: "model_access_v5",
    up: upV5,
  },
  {
    version: 6,
    name: "chat_reasoning_tokens_v6",
    up: upV6,
  },
  {
    version: 7,
    name: "chat_activity_v7",
    up: upV7,
  },
  {
    version: 8,
    name: "app_settings_v8",
    up: upV8,
  },
  {
    version: 9,
    name: "chat_origin_agent_v9",
    up: upV9,
  },
];

// Idempotente: aplica apenas migrations ainda não registradas em schema_migrations.
export function runMigrations(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((row) => Number(row.version)),
  );

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;

    db.exec("BEGIN");
    try {
      if (migration.sql) db.exec(migration.sql);
      migration.up?.();
      queryRun(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function migrationCount(): number {
  return countTable("schema_migrations");
}
