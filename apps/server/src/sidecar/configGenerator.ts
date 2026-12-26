import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listEnabledCustomProviderRows } from "../db/providers.js";
import type { ProviderModel } from "@orq-open/shared";

// Formato de config validado contra o binário OpenCode v2.6.7 (discovery 12–15):
// chave "providers" (plural) + "package" + "settings" + "models" (Config.ProviderEncoded).
type EncodedModel = {
  modelID: string;
  name: string;
  limit: { context: number; output: number };
  capabilities: { input: string[] };
};

type EncodedProvider = {
  package: string;
  name: string;
  settings: Record<string, string>;
  models: Record<string, EncodedModel>;
};

type SidecarConfigDoc = {
  $schema: string;
  providers: Record<string, EncodedProvider>;
};

// Protocolo do projeto -> pacote de provider do OpenCode.
const PROTOCOL_PACKAGE: Record<string, string> = {
  "openai-compatible": "@ai-sdk/openai-compatible",
  "anthropic-compatible": "@ai-sdk/anthropic",
};

function parseModels(value: string): ProviderModel[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as ProviderModel[]) : [];
  } catch {
    return [];
  }
}

function encodeModel(model: ProviderModel): EncodedModel {
  return {
    modelID: model.id,
    name: model.name,
    limit: { context: model.contextLimit, output: model.outputLimit },
    capabilities: {
      input: model.supportsImages ? ["text", "image"] : ["text"],
    },
  };
}

// Gera o documento de config isolada a partir dos providers 'custom' do SQLite.
// Sem providers custom: config mínima válida ("{}").
export function buildSidecarConfig(): string {
  const rows = listEnabledCustomProviderRows();
  const providers: Record<string, EncodedProvider> = {};

  for (const row of rows) {
    const pkg = PROTOCOL_PACKAGE[row.protocol];
    if (!pkg) continue; // protocol 'builtin' não vai para a config isolada.
    if (!row.base_url) continue; // custom exige baseUrl.

    const settings: Record<string, string> = { baseURL: row.base_url };
    if (row.api_key) settings.apiKey = row.api_key;

    const models: Record<string, EncodedModel> = {};
    for (const model of parseModels(row.models)) {
      models[model.id] = encodeModel(model);
    }

    providers[row.id] = { package: pkg, name: row.name, settings, models };
  }

  const doc: SidecarConfigDoc = { $schema: "https://opencode.ai/config.json", providers };
  // Sem providers: devolve somente o mínimo válido.
  if (Object.keys(providers).length === 0) return "{}\n";
  return `${JSON.stringify(doc, null, 2)}\n`;
}

// Escreve a config no dir de config isolado (<home>/config/opencode/opencode.json),
// onde o OpenCode procura ao subir com XDG_CONFIG_HOME=<home>/config.
export function writeSidecarConfig(homeDir: string): string {
  const configDir = join(homeDir, "config", "opencode");
  mkdirSync(configDir, { recursive: true });
  const filePath = join(configDir, "opencode.json");
  writeFileSync(filePath, buildSidecarConfig(), "utf8");
  return filePath;
}
