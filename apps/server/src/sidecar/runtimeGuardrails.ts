import { join } from "node:path";
import { inferProviderKind } from "../services/providerKind.js";
import type { PermissionRule } from "./permissions.js";

// Guardrails automáticos da instância em execução (portas + proteção de
// data/): o texto injetado no system de TODOS os agentes e as regras de
// permissão de data/ são derivados 100% em runtime a partir do
// RuntimeGuardrailContext — nenhum literal de porta, marca de provider ou
// path pessoal no texto gerado (tudo vem do ctx/env/config isolada).
// Camada PUZA (sem fs/SQLite) para testes herméticos; os wrappers de
// leitura/escrita da config isolada são configGenerator.syncAgentsSection
// (texto) e configGenerator.syncProtectedDataPermissions (regras).
//
// Contrato do motor (OpenCode v2.6.7, verificado no binário + /openapi.json):
// - "permissions" = array ordenado de {action, resource, effect}; a ÚLTIMA
//   regra que casa vence (effect: allow/deny/ask).
// - Ações que tratam resource como CAMINHO (glob): external_directory, read,
//   edit — caminho absoluto do Windows casa case-insensitive.
// - "edit" cobre as ferramentas edit/patch/write; "read" cobre leitura.
// - Comandos: ação "shell" (V2; a ação "bash" NÃO existe no binário). O
//   resource de "shell" é derivado do workdir/cwd do comando (binário
//   v2.6.7: shell -> workdir ?? cwd ?? base), não da string do comando.
// - Glob: "*" -> ".*", "?" -> "."; "\" é normalizado para "/" dos dois lados.

export type LocalProviderPort = { id: string; port: number };

export type RuntimeGuardrailContext = {
  appRoot: string;
  dataDir: string;
  apiPort: number | null; // API do app (env PORT); null = desconhecida
  sidecarPort: number | null; // side-car do motor (env ORQ_SIDECAR_PORT)
  webDevPort: number | null; // web dev (Vite); null = produção (sem Vite)
  // Portas dos provedores locais da config isolada. syncAgentsSection
  // RECALCALA este campo a partir do doc recém-lido (fonte mais fresca)
  // antes de injetar o texto; chamadores podem mandar [] (ex.: o
  // SidecarManager.getRuntimeGuardrailContext() não lê config).
  localProviderPorts: LocalProviderPort[];
};

// Provedores de kind "local" (inferProviderKind: baseUrl válida decide pelo
// hostname; sem ela, heurística por id) cuja baseURL traz porta EXPLÍCITA.
// Sem porta explícita (ex.: http://127.0.0.1/v1) ou URL inválida não há porta
// a proteger — o provedor é ignorado na lista.
export function extractLocalProviderPorts(
  doc: { providers?: Record<string, { settings?: Record<string, string> }> } | null,
): LocalProviderPort[] {
  if (!doc?.providers) return [];
  const ports: LocalProviderPort[] = [];
  for (const [id, provider] of Object.entries(doc.providers)) {
    const baseUrl = provider?.settings?.baseURL;
    if (!baseUrl) continue;
    if (inferProviderKind(id, baseUrl) !== "local") continue;
    let port = 0;
    try {
      port = Number(new URL(baseUrl).port);
    } catch {
      continue; // URL inválida: sem porta extraível
    }
    if (Number.isInteger(port) && port > 0 && port < 65536) ports.push({ id, port });
  }
  return ports;
}

// Texto de guardrails injetado no system de cada agente (via
// composeAgentSystemPrompt). Endpoints/portas/pastas vêm só do ctx; sem
// webDevPort (produção) a linha do Vite é omitida; sem provedores locais a
// linha é omitida. O texto NUNCA embute literais de porta/marca/path pessoal.
export function buildRuntimeGuardrails(ctx: RuntimeGuardrailContext): string {
  const entries: { label: string; port: number }[] = [];
  if (ctx.apiPort !== null) entries.push({ label: "API do app", port: ctx.apiPort });
  if (ctx.sidecarPort !== null) entries.push({ label: "side-car do motor", port: ctx.sidecarPort });
  if (ctx.webDevPort !== null) entries.push({ label: "web dev (Vite)", port: ctx.webDevPort });

  const protectedPorts = entries.map((entry) => entry.port);
  for (const provider of ctx.localProviderPorts) {
    if (!protectedPorts.includes(provider.port)) protectedPorts.push(provider.port);
  }

  const memoryDir = join(ctx.dataDir, "memory");
  const workspaceDir = join(ctx.dataDir, "opencode-home", "workspace");

  const lines: string[] = [];
  lines.push("## Proteção automática: portas e instância em execução");
  lines.push("");
  lines.push(
    "Esta instância do app está em execução. Os dados abaixo foram derivados em runtime " +
      "deste ambiente (não são exemplos nem valores fixos):",
  );
  lines.push(`- appRoot: ${ctx.appRoot}`);
  lines.push(`- dataDir: ${ctx.dataDir}`);
  for (const entry of entries) {
    lines.push(`- ${entry.label}: http://127.0.0.1:${entry.port}`);
  }
  if (ctx.localProviderPorts.length > 0) {
    const list = ctx.localProviderPorts.map((p) => `${p.id} (porta ${p.port})`).join(", ");
    lines.push(`- provedores locais: ${list}`);
  }
  lines.push(
    `- portas protegidas: ${
      protectedPorts.length > 0 ? protectedPorts.join(", ") : "(nenhuma detectada)"
    }`,
  );
  lines.push("");
  lines.push("Regras de proteção (valem para todos os turnos):");
  lines.push(
    "1. Nunca derrube, reinicie ou ocupe processo que escute uma porta protegida " +
      "(taskkill, Stop-Process, kill, encerrar serviço) e nunca suba servidor, app ou " +
      "motor em porta protegida — a instância no ar pertence ao usuário.",
  );
  lines.push(
    "2. Para inspecionar a instância em execução, use os endpoints listados acima " +
      "(ex.: GET /api/health, GET /api/sidecar/status); não contorne com portas " +
      "alternativas nem reinicie o que está no ar.",
  );
  lines.push(
    `3. A pasta dataDir é protegida pelas permissões do motor: leitura, edição e ` +
      `comandos dentro dela são bloqueados, EXCETO ${memoryDir} (cofre) e ` +
      `${workspaceDir} (workspace dos chats). Nunca tente contornar (symlink, ` +
      `junção, caminho curto 8.3 ou prompt alternativo).`,
  );
  if (ctx.localProviderPorts.length > 0) {
    lines.push(
      "4. Provedores locais listados: apenas consuma as APIs configuradas; nunca " +
        "reinicie, finalize ou reconfigure esses serviços para contornar proteções.",
    );
  }
  return lines.join("\n");
}

// Ações que cobrem o acesso do agente a arquivos/comandos (contrato v2.6.7
// verificado no binário): "edit" cobre edit/patch/write; "read" cobre leitura;
// "shell" cobre comandos via o resource workdir/cwd do comando (V2 usa
// "shell" — a ação "bash" não existe no binário).
export const PROTECTED_DATA_ACTIONS = ["edit", "read", "shell"] as const;

// Regras de deny para <dataDir> com as exceções que NUNCA são bloqueadas:
// - <dataDir>/memory (cofre Obsidian portátil);
// - <dataDir>/opencode-home/workspace (cwd padrão dos chats do motor).
// Ordem importa (a última regra que casa vence): denies primeiro, exceções
// depois — assim o deny fica DEPOIS dos allows amplos do motor (ex.: *:*).
// O allow exato de workspace (sem "**") cobre o cwd do shell: o motor deriva
// o resource de "shell" do workdir/cwd do comando e o cwd dos chats é o
// workspace SEM barra final — o glob "workspace\**" exige conteúdo após a
// barra e não casaria o diretório puro.
export function buildProtectedDataPermissions(dataDir: string): PermissionRule[] {
  const memoryDir = join(dataDir, "memory");
  const workspaceDir = join(dataDir, "opencode-home", "workspace");
  const rules: PermissionRule[] = [];
  for (const action of PROTECTED_DATA_ACTIONS) {
    rules.push({ action, resource: join(dataDir, "**"), effect: "deny" });
  }
  // Exceções simétricas (edit/read/shell) para memory/ e workspace/.
  for (const action of PROTECTED_DATA_ACTIONS) {
    rules.push({ action, resource: join(memoryDir, "**"), effect: "allow" });
  }
  for (const action of PROTECTED_DATA_ACTIONS) {
    rules.push({ action, resource: join(workspaceDir, "**"), effect: "allow" });
  }
  rules.push({ action: "shell", resource: workspaceDir, effect: "allow" });
  return rules;
}
