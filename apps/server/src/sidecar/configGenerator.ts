import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderModel } from "@orq-open/shared";
import { listAgents } from "../db/agents.js";
import { getGlobalAgentRules } from "../db/settings.js";
import { composeAgentSystemPrompt } from "../services/memoryVault.js";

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

export type EncodedVariant = { id: string };

export type EncodedModel = {
  modelID: string;
  name: string;
  limit: { context: number; output: number };
  capabilities: { input: string[] };
  // Variantes de raciocínio (Config.ModelEncoded.variants do motor, formato
  // {id} validado empiricamente): o motor respeita o que está declarado aqui;
  // sem variantes ele fabrica defaults próprios (["low","medium","high"]).
  variants?: EncodedVariant[];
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
// (melhor falhar alto do que sobrescrever silêncioamente). BOM é removido:
// alguns editores o acrescentam e o JSON.parse do Node falha com \uFEFF.
export function readIsolatedConfig(homeDir: string): IsolatedConfigDoc | null {
  const filePath = isolatedConfigPath(homeDir);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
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
//
// Regras gerais do operador (app_settings.global_agent_rules) são compostas
// AQUI no system de cada agente — valem em todos os turnos (chat manual e
// demandas), com hot-reload pelo motor (~1,5s). O systemPrompt no SQLite NÃO
// é alterado e o texto NÃO é duplicado em buildTaskPrompt.
export function syncAgentsSection(homeDir: string): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  const globalRules = getGlobalAgentRules();
  const agents: Record<string, EncodedAgent> = {};
  // Todos os agentes do SQLite (inclusive desabilitados: o gate de execução é
  // do scheduler; a config só define comportamento quando o agente é usado).
  for (const agent of listAgents()) {
    agents[agent.id] = {
      description: agent.roleTitle || agent.name,
      mode: "primary",
      system: composeAgentSystemPrompt(agent.systemPrompt, globalRules),
    };
  }
  doc.agents = agents;
  writeIsolatedConfig(homeDir, doc);
  return true;
}

// Regra de permissão do motor (V2: chave top-level "permissions" = array
// ordenado de {action, resource, effect}; a última regra que casa vence).
export type PermissionRule = { action: string; resource: string; effect: string };

// Sincroniza a permissão de diretório externo do motor com o cofre atual.
// O cofre do usuário fica FORA do workspace do motor
// (<raiz>/data/opencode-home/workspace — cwd do spawn), logo o agente
// precisa de allow explícito "external_directory" para ler/escrever notas.
// Read-modify-write: remove apenas regras external_directory antigas (não
// acumula paths velhos quando o cofre muda) e preserva as demais chaves.
// vaultPath === null remove a regra (cofre não configurado).
export function syncVaultPermission(homeDir: string, vaultPath: string | null): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  const existing: unknown[] = Array.isArray(doc.permissions) ? doc.permissions : [];
  const kept = existing.filter((rule) => {
    if (typeof rule !== "object" || rule === null) return true;
    return (rule as Record<string, unknown>).action !== "external_directory";
  });
  if (vaultPath !== null) {
    kept.push({ action: "external_directory", resource: vaultPath, effect: "allow" });
  }
  const record = doc as Record<string, unknown>;
  if (kept.length === 0) delete record.permissions;
  else record.permissions = kept;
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

// Entrada para modelo descoberto em teste de connectivity/refresh. `detail`
// (best-effort do endpoint) preenche nome/limites/imagem/reasoning reais;
// sem ele (ou sem o campo), usa os defaults conservadores.
export function discoveredModelEntry(modelId: string, detail?: ProviderModel): EncodedModel {
  const entry: EncodedModel = {
    modelID: modelId,
    name: detail?.name?.trim() || modelId,
    limit: {
      context: positiveLimit(detail?.contextLimit, DISCOVERED_LIMITS.context),
      output: positiveLimit(detail?.outputLimit, DISCOVERED_LIMITS.output),
    },
    capabilities: { input: detail?.supportsImages ? ["text", "image"] : ["text"] },
  };
  const efforts = detail?.reasoningEfforts ?? [];
  if (efforts.length > 0) entry.variants = efforts.map((id) => ({ id }));
  return entry;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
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
