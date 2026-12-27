import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import type { AppSettings, MemoryVaultStatus } from "@orq-open/shared";
import { GLOBAL_AGENT_RULES_MAX_LENGTH } from "@orq-open/shared";
import { projectRoot, queryGet, queryRun } from "./index.js";

// Repositório das configurações do app (tabela app_settings, migration v8).
// Chaves estáveis:
// - "memory_vault_path": pasta do cofre Obsidian (memória persistente);
// - "global_agent_rules": regras gerais anexadas ao system de todos os agentes.
//
// REGRA CRÍTICA DE I/O PASSIVO: getSettingsSnapshot() (e, por consequência,
// GET /api/state e o evento SSE state.snapshot) faz apenas fs.stat/fs.access —
// nunca cria/apaga arquivo no disco (não dispara watchers do Obsidian/Git).

export const MEMORY_VAULT_PATH_KEY = "memory_vault_path";
export const GLOBAL_AGENT_RULES_KEY = "global_agent_rules";

// Pasta portátil padrão sugerida pela UI: <raiz-do-projeto>/data/memory.
export function defaultPortablePath(): string {
  return join(projectRoot, "data", "memory");
}

export function getSetting(key: string): string | null {
  const row = queryGet<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", key);
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  queryRun(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    new Date().toISOString(),
  );
}

export function deleteSetting(key: string): boolean {
  const result = queryRun("DELETE FROM app_settings WHERE key = ?", key);
  return Number(result.changes) > 0;
}

export function getMemoryVaultPath(): string | null {
  const raw = getSetting(MEMORY_VAULT_PATH_KEY)?.trim() ?? "";
  return raw === "" ? null : raw;
}

export function getGlobalAgentRules(): string {
  return getSetting(GLOBAL_AGENT_RULES_KEY) ?? "";
}

// Status passivo do cofre salvo (nunca cria nada no disco).
export function getMemoryVaultStatus(vaultPath: string | null): MemoryVaultStatus {
  if (vaultPath === null) return "unconfigured";
  try {
    if (!statSync(vaultPath).isDirectory()) return "not_writable";
  } catch {
    return "missing";
  }
  try {
    accessSync(vaultPath, constants.W_OK);
    return "ok";
  } catch {
    return "not_writable";
  }
}

export function getSettingsSnapshot(): AppSettings {
  const memoryVaultPath = getMemoryVaultPath();
  return {
    memoryVaultPath,
    memoryVaultConfigured: memoryVaultPath !== null,
    memoryVaultStatus: getMemoryVaultStatus(memoryVaultPath),
    defaultPortablePath: defaultPortablePath(),
    globalAgentRules: getGlobalAgentRules(),
    globalAgentRulesMaxLength: GLOBAL_AGENT_RULES_MAX_LENGTH,
  };
}
