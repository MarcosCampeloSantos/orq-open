import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderModel } from "@orq-open/shared";
import { listAgents } from "../db/agents.js";
import { getGlobalAgentRules } from "../db/settings.js";
import { composeAgentSystemPrompt } from "../services/memoryVault.js";
import { buildOfficeGuide } from "../services/officeGuide.js";
import {
  applyDirectoryPermissions,
  applyOfficeToolPermissions,
  applyProtectedDataPermissions,
} from "./permissions.js";
import { applyOfficeMcpConfig } from "./officeMcpConfig.js";
import {
  buildProtectedDataPermissions,
  buildRuntimeGuardrails,
  extractLocalProviderPorts,
  type RuntimeGuardrailContext,
} from "./runtimeGuardrails.js";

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
// é alterado e o texto NÃO é duplicado em buildTaskPrompt. O guia de fluxo da
// equipe (services/officeGuide.ts — ferramentas office de delegação/
// aprovação) segue a mesma regra: composto aqui, para TODOS os agentes.
//
// runtimeContext (opcional): guardrails automáticos da instância em execução
// (portas/dataDir derivados em runtime — runtimeGuardrails.ts). As portas dos
// provedores locais são RECALCALADAS a partir do doc recém-lido (fonte mais
// fresca: mutações de provider não exigem plumbing extra nos chamadores);
// o campo localProviderPorts do ctx é sobrescrito. Sem ctx, o system fica
// como antes (prompt + regras gerais).
export function syncAgentsSection(
  homeDir: string,
  runtimeContext?: RuntimeGuardrailContext | null,
): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  const globalRules = getGlobalAgentRules();
  const guardrails =
    runtimeContext == null
      ? ""
      : buildRuntimeGuardrails({
          ...runtimeContext,
          localProviderPorts: extractLocalProviderPorts(doc),
        });
  const guide = buildOfficeGuide();
  const agents: Record<string, EncodedAgent> = {};
  // Todos os agentes do SQLite (inclusive desabilitados: o gate de execução é
  // do scheduler; a config só define comportamento quando o agente é usado).
  for (const agent of listAgents()) {
    agents[agent.id] = {
      description: agent.roleTitle || agent.name,
      mode: "primary",
      system: composeAgentSystemPrompt(agent.systemPrompt, globalRules, guardrails, guide),
    };
  }
  doc.agents = agents;
  writeIsolatedConfig(homeDir, doc);
  return true;
}

export type { PermissionRule } from "./permissions.js";

// Sincroniza as permissões external_directory da config isolada: cofre
// Obsidian do usuário + pastas extras do ORQ_ALLOW_DIRS (ex.: clones de
// trabalho dos agentes). O cofre e essas pastas ficam FORA do workspace do
// motor (<raiz>/data/opencode-home/workspace — cwd do spawn), logo o agente
// precisa de allow explícito para ler/escrever. As regras são puras
// (permissions.ts); aqui só o read/write atômico do arquivo.
export function syncVaultPermission(
  homeDir: string,
  vaultPath: string | null,
  extraAllow: string[] = [],
): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  applyDirectoryPermissions(doc, vaultPath, extraAllow);
  writeIsolatedConfig(homeDir, doc);
  return true;
}

// Protege a pasta data/ no motor: deny de read/edit/shell sob <dataDir> com
// exceções para memory/ (cofre portátil) e opencode-home/workspace/ (cwd dos
// chats) — runtimeGuardrails.buildProtectedDataPermissions. Idempotente:
// applyProtectedDataPermissions remove só as regras geradas próprias e as
// reinsere no fim (a última regra que casa vence). dataDir é estrutural
// (<raiz>/data): o sync roda no start do side-car; mutações de cofre/
// provider/regras não o alteram.
export function syncProtectedDataPermissions(homeDir: string, dataDir: string): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  applyProtectedDataPermissions(doc, buildProtectedDataPermissions(dataDir));
  writeIsolatedConfig(homeDir, doc);
  return true;
}

// Sincroniza a seção "mcp" da config isolada (Bloco 1): servidor REMOTO
// `office` apontando para /mcp/office do app — o token Bearer é o efêmero de
// officeMcp.getOfficeMcpToken() (memória do processo; NUNCA persistido em
// SQLite/log — aqui ele vive só no header da config isolada, que já é
// privada de data/opencode-home). `protocol` omitido (default "auto");
// idempotente (applyOfficeMcpConfig substitui só a entrada "office").
export function syncOfficeMcpConfig(homeDir: string, url: string, token: string): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  applyOfficeMcpConfig(doc, url, token);
  writeIsolatedConfig(homeDir, doc);
  return true;
}

// Sincroniza a permissão das tools office_* (Bloco 1): pré-aprova as tools do
// servidor MCP office (action "office_<tool>" com resource "*") para cada
// chamada não exigir aprovação em runtime (a UI de permissão de tool é
// Bloco 2). Idempotente: applyOfficeToolPermissions remove só a família
// office_ e reinsere no fim (a última regra que casa vence).
export function syncOfficeToolPermissions(homeDir: string): boolean {
  const doc = readIsolatedConfig(homeDir);
  if (doc === null) return false;
  applyOfficeToolPermissions(doc);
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
