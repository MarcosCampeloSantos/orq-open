import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

// Driver: node:sqlite (embutido no Node 22) — zero compilação nativa/prebuild.
// apps/server/{src|dist}/db -> raiz do projeto
const here = dirname(fileURLToPath(import.meta.url));
export const projectRoot = resolve(here, "..", "..", "..", "..");

export const dbPath = join(projectRoot, "data", "orq-open.db");

mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

type Row = Record<string, unknown>;

export function queryAll<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function queryGet<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}

export function queryRun(
  sql: string,
  ...params: (string | number | null)[]
): { changes: number | bigint; lastInsertRowid: number | bigint } {
  return db.prepare(sql).run(...params);
}

// Utilitário interno para contagens simples.
export function countTable(table: string): number {
  const row = queryGet<Row>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(row?.n ?? 0);
}
