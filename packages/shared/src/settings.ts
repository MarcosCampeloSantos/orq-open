import { z } from "zod";

// Configurações do app (aba Configurações): cofre Obsidian de memória
// persistente + regras gerais dos agentes. Persistência: tabela app_settings
// (SQLite). Chaves: "memory_vault_path" e "global_agent_rules".

// Teto rígido das regras gerais (validado no PUT /api/settings/agent-rules).
export const GLOBAL_AGENT_RULES_MAX_LENGTH = 4000;

// Status do cofre no snapshot (checagem 100% passiva — fs.stat/fs.access):
// - unconfigured: nenhum caminho salvo;
// - ok: pasta existe e é gravável;
// - missing: caminho salvo, pasta não existe;
// - not_writable: existe mas não é pasta gravável.
export const memoryVaultStatusSchema = z.enum(["unconfigured", "ok", "missing", "not_writable"]);
export type MemoryVaultStatus = z.infer<typeof memoryVaultStatusSchema>;

export const appSettingsSchema = z.object({
  memoryVaultPath: z.string().nullable(),
  memoryVaultConfigured: z.boolean(),
  memoryVaultStatus: memoryVaultStatusSchema,
  // <raiz-do-projeto>/data/memory — sugestão portátil da UI (não é gravada).
  defaultPortablePath: z.string(),
  globalAgentRules: z.string(),
  globalAgentRulesMaxLength: z.number().int(),
});
export type AppSettings = z.infer<typeof appSettingsSchema>;

// Item da estrutura padrão do cofre (inspeção passiva).
export const vaultStandardItemSchema = z.object({
  name: z.string(),
  kind: z.enum(["file", "directory"]),
  present: z.boolean(),
});
export type VaultStandardItem = z.infer<typeof vaultStandardItemSchema>;

// Resultado de inspectVault (pré-visualização da UI; zero escrita em disco).
export const vaultInspectionSchema = z.object({
  path: z.string(),
  valid: z.boolean(),
  error: z.string().nullable(),
  exists: z.boolean(),
  writable: z.boolean(),
  willCreate: z.boolean(),
  parentExists: z.boolean(),
  items: z.array(vaultStandardItemSchema),
});
export type VaultInspection = z.infer<typeof vaultInspectionSchema>;

// Resultado de ensureVaultStructure (criação idempotente da estrutura).
export const ensureVaultResultSchema = z.object({
  path: z.string(),
  created: z.array(z.string()),
  preserved: z.array(z.string()),
});
export type EnsureVaultResult = z.infer<typeof ensureVaultResultSchema>;

// Inputs das rotas de configurações.
export const inspectMemoryVaultInputSchema = z.object({ path: z.string() });
export type InspectMemoryVaultInput = z.infer<typeof inspectMemoryVaultInputSchema>;

export const putMemoryVaultInputSchema = z.object({
  path: z.string(),
  createIfMissing: z.boolean().optional(),
});
export type PutMemoryVaultInput = z.infer<typeof putMemoryVaultInputSchema>;

export const putAgentRulesInputSchema = z.object({ rules: z.string() });
export type PutAgentRulesInput = z.infer<typeof putAgentRulesInputSchema>;
