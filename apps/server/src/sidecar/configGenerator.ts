import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listAgents } from "../db/agents.js";

// A config isolada (<home>/config/opencode/opencode.json) é a FONTE ÚNICA de
// provedores/modelos: o app faz read-modify-write neste arquivo (nunca
// regenera a partir do SQLite). O motor recarrega mudanças em ~1,5s sem
// restart (hot-reload verificado empiricamente).
// - "providers": gerido pelas rotas /api/models (custom) e pelo motor (integrações).
// - "agents": espelha os agentes do SQLite (app-managed) via syncAgentsSection.
// Formato validado contra o binário OpenCode v2.6.7 (discovery 12–15):
// chave "providers" (plural) + "package" + "settings" + "models" (Config.ProviderEncoded).
// Chave "agents.<id>={description, mode, system}" verificada no probe 5: o
// system prompt chega como primeiro bloco do system message do modelo.

export type EncodedModel = {
  modelID: string;
  name: string;
  limit: { context: number; output: number };
  capabilities: { input: string[] };
};

export type EncodedProvider = {
  package: string;
  name: string;
  settings: Record<string, string>;
  models: Record<string, EncodedModel>;
};

export type EncodedAgent = {
  description: string;
  mode: string;
  system: string;
};

export type IsolatedConfigDoc = {
  $schema?: string;
  providers?: Record<string, EncodedProvider>;
  agents?: Record<string, EncodedAgent>;
  [key: string]: unknown;
};

export const OPENAI_COMPATIBLE_PACKAGE = "@ai-sdk/openai-compatible";
export const ANTHROPIC_COMPATIBLE_PACKAGE = "@ai-sdk/anthropic";

// Limites conservadores para modelos descobertos (o catálogo real chega via
// GET /api/model do motor; estes valores cobrem o gap até lá).
const DISCOVERED_LIMITS = { context: 128_000, output: 8_192 };

export function isolatedConfigPath(homeDir: string): string {
  return join(homeDir, "config", "opencode", "opencode.json");
}

// Lê a config isolada. null = arquivo inexistente; lança em JSON corrompido
// (melhor falhar alto do que sobrescrever silêncioamente).
export function readIsolatedConfig(homeDir: string): IsolatedConfigDoc | null {
  const filePath = isolatedConfigPath(homeDir);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  if (raw.trim() === "") return {};
  return JSON.parse(raw) as IsolatedConfigDoc;
}

// Escrita atômica (tmp + rename) — o motor faz hot-reload do arquivo.
export function writeIsolatedConfig(homeDir: string, doc: IsolatedConfigDoc): string {
  const configDir = join(homeDir, "config", "opencode");
  mkdirSync(configDir, { recursive: true });
  const filePath = isolatedConfigPath(homeDir);
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
  return filePath;
}

// Garante existência: cria config mínima SOMENTE se o arquivo não existir
// (nunca sobrescreve cadastro real). Retorna se criou.
export function ensureIsolatedConfig(homeDir: string): { created: boolean; path: string } {
  const existing = readIsolatedConfig(homeDir);
  if (existing !== null) return { created: false, path: isolatedConfigPath(homeDir) };
  const doc: IsolatedConfigDoc = {
    $schema: "https://opencode.ai/config.json",
    providers: {},
    agents: {},
  };
  return { created: true, path: writeIsolatedConfig(homeDir, doc) };
}

// Espelha a seção "agents" a partir do SQLite (read-modify-write: preserva
// "providers" e quaisquer outras chaves do arquivo). Retorna false se a
// config ainda não existe (ensureIsolatedConfig cuida disso no start).
export function syncAgentsSection(homeDir: string): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  const agents: Record<string, EncodedAgent> = {};
  // Todos os agentes do SQLite (inclusive desabilitados: o gate de execução é
  // do scheduler; a config só define comportamento quando o agente é usado).
  for (const agent of listAgents()) {
    agents[agent.id] = {
      description: agent.roleTitle || agent.name,
      mode: "primary",
      system: agent.systemPrompt,
    };
  }
  doc.agents = agents;
  writeIsolatedConfig(homeDir, doc);
  return true;
}

export function getProviderEntry(homeDir: string, providerId: string): EncodedProvider | null {
  const doc = readIsolatedConfig(homeDir);
  const entry = doc?.providers?.[providerId];
  return entry && typeof entry === "object" ? entry : null;
}

// Insere/substitui a entrada de um provider custom (read-modify-write).
export function upsertProviderEntry(homeDir: string, providerId: string, entry: EncodedProvider): void {
  const doc: IsolatedConfigDoc = readIsolatedConfig(homeDir) ?? {
    $schema: "https://opencode.ai/config.json",
    providers: {},
    agents: {},
  };
  doc.providers = { ...(doc.providers ?? {}), [providerId]: entry };
  writeIsolatedConfig(homeDir, doc);
}

// Remove o provider do arquivo. false se não existia.
export function removeProviderEntry(homeDir: string, providerId: string): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (!doc?.providers?.[providerId]) return false;
  delete doc.providers[providerId];
  writeIsolatedConfig(homeDir, doc);
  return true;
}

// Remove um modelo de um provider. "provider-empty" = era o último modelo
// (o provider foi removido do arquivo junto).
export function removeModelEntry(
  homeDir: string,
  providerId: string,
  modelId: string,
): "removed" | "provider-empty" | "not-found" {
  const doc = readIsolatedConfig(homeDir);
  const provider = doc?.providers?.[providerId];
  if (!provider?.models?.[modelId] || !doc) return "not-found";
  delete provider.models[modelId];
  const becameEmpty = Object.keys(provider.models).length === 0;
  if (becameEmpty) delete doc.providers![providerId];
  writeIsolatedConfig(homeDir, doc);
  return becameEmpty ? "provider-empty" : "removed";
}

// Entrada padrão para modelo descoberto em teste de connectivity.
export function discoveredModelEntry(modelId: string): EncodedModel {
  return {
    modelID: modelId,
    name: modelId,
    limit: { ...DISCOVERED_LIMITS },
    capabilities: { input: ["text"] },
  };
}

// Protocolo do projeto -> pacote de provider.
export function protocolToPackage(protocol: string): string {
  return protocol === "anthropic-compatible" ? ANTHROPIC_COMPATIBLE_PACKAGE : OPENAI_COMPATIBLE_PACKAGE;
}

// Pacote -> protocolo do projeto (fallback openai-compatible).
export function packageToProtocol(pkg: string | undefined): "builtin" | "openai-compatible" | "anthropic-compatible" {
  if (pkg === ANTHROPIC_COMPATIBLE_PACKAGE) return "anthropic-compatible";
  if (pkg === OPENAI_COMPATIBLE_PACKAGE) return "openai-compatible";
  return "builtin";
}
