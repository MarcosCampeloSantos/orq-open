import { spawn, type ChildProcess } from "node:child_process";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  inspectMemoryVaultInputSchema,
  putAgentRulesInputSchema,
  putMemoryVaultInputSchema,
} from "@orq-open/shared";
import {
  GLOBAL_AGENT_RULES_KEY,
  MEMORY_VAULT_PATH_KEY,
  getMemoryVaultPath,
  getSettingsSnapshot,
  setSetting,
} from "../db/settings.js";
import {
  checkGlobalAgentRules,
  ensureVaultStructure,
  inspectVault,
  validateVaultPath,
} from "../services/memoryVault.js";
import { syncAgentsSection, syncVaultPermission } from "../sidecar/configGenerator.js";
import { extraAllowDirsFromEnv } from "../sidecar/permissions.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

// Rotas da aba Configurações: cofre Obsidian (memória persistente) + regras
// gerais dos agentes + seletor nativo de pasta (Windows).
//
// REGRA CRÍTICA DE I/O PASSIVO: GET /api/settings e o inspect fazem apenas
// fs.stat/fs.access (nunca criam/apagam arquivo — não disparar watchers do
// Obsidian/Git). O teste real de escrita (verifyWrite) só roda no PUT e no
// ensure.

type ZodIssuesShape = {
  issues: { path: (string | number | symbol)[]; message: string }[];
};

function invalidPayload(reply: FastifyReply, error: ZodIssuesShape) {
  return reply.code(400).send({
    error: "Payload inválido",
    issues: error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  });
}

// ---------- Seletor nativo de pasta (Windows) ----------

export type PickFolderResult =
  | { path: string }
  | { cancelled: true }
  | { supported: false; error: string };

// Trava em memória: clique duplo não abre duas janelas (409 enquanto aberto).
let pickFolderBusy = false;

// Timeout seguro do diálogo (o usuário pode demorar para navegar).
const FOLDER_DIALOG_TIMEOUT_MS = 300_000;
// Sentinela de "usuário cancelou" (caminho real nunca será este valor).
const FOLDER_DIALOG_CANCELLED = "__ORQ_CANCELLED__";

// FolderBrowserDialog via Windows Forms. Pontos obrigatórios:
// - [Console]::OutputEncoding UTF8 antes de escrever o caminho (acentos);
// - Form invisível (offscreen, 1x1, sem taskbar) com TopMost como owner em
//   ShowDialog($owner) — o diálogo não abre escondido atrás do navegador;
// - -STA é exigido pelo Windows Forms.
const FOLDER_DIALOG_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Escolha a pasta do cofre Obsidian (memoria persistente)'
$dlg.ShowNewFolderButton = $true
$result = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  Write-Output $dlg.SelectedPath
} else {
  Write-Output '__ORQ_CANCELLED__'
}
`;

function runFolderDialog(): Promise<PickFolderResult> {
  return new Promise((resolveResult) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", FOLDER_DIALOG_PS_SCRIPT],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: PickFolderResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // processo já saiu — nada a matar
      }
      finish({ supported: false, error: "timeout ao aguardar o seletor de pasta" });
    }, FOLDER_DIALOG_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    // Falha ao iniciar o powershell (ou falha interna do script): nunca
    // derrubar o servidor — responder { supported: false, error }.
    child.on("error", (error: Error) => {
      finish({ supported: false, error: `falha ao abrir o seletor de pasta: ${error.message}` });
    });
    child.on("close", (code: number | null) => {
      // BOM tolerado: alguns setups do console o acrescentam ao stdout.
      const output = stdout.replace(/^\uFEFF/, "").trim();
      if (code !== 0) {
        finish({
          supported: false,
          error: stderr.trim() || `seletor de pasta terminou com código ${code ?? "?"}`,
        });
        return;
      }
      if (output === "" || output === FOLDER_DIALOG_CANCELLED) {
        finish({ cancelled: true });
        return;
      }
      finish({ path: output });
    });
  });
}

// ---------- Rotas ----------

export function registerSettingsRoutes(app: FastifyInstance, manager: SidecarManager): void {
  // Snapshot de configurações + inspeção PASSIVA do caminho salvo (se houver).
  app.get("/api/settings", async () => {
    const settings = getSettingsSnapshot();
    const inspect =
      settings.memoryVaultPath !== null ? inspectVault(settings.memoryVaultPath) : null;
    return { settings, inspect };
  });

  // Pré-visualização antes de salvar: validação + inspectVault 100% passivo
  // (sem criar pasta nem gravar no disco).
  app.post("/api/settings/memory-vault/inspect", async (request, reply) => {
    const parsed = inspectMemoryVaultInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);
    return { inspect: inspectVault(parsed.data.path) };
  });

  // Salva o cofre: teste real de escrita (verifyWrite), bootstrap idempotente
  // da estrutura padrão, persistência e sincronização da permissão de
  // diretório externo no motor isolado (cofre fica fora do workspace).
  app.put("/api/settings/memory-vault", async (request, reply) => {
    const parsed = putMemoryVaultInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    const validation = validateVaultPath(parsed.data.path, {
      createIfMissing: parsed.data.createIfMissing !== false,
      verifyWrite: true,
    });
    if (!validation.ok) {
      return reply.code(400).send({ error: validation.error });
    }
    const vaultPath = validation.path;

    const ensured = ensureVaultStructure(vaultPath);
    setSetting(MEMORY_VAULT_PATH_KEY, vaultPath);

    // Permissão external_directory no motor isolado (se a config existir).
    const homeDir = manager.status().homeDir;
    if (!syncVaultPermission(homeDir, vaultPath, extraAllowDirsFromEnv())) {
      request.log.warn("config isolada ausente: permissão do cofre não sincronizada");
    }

    return {
      settings: getSettingsSnapshot(),
      created: ensured.created,
      preserved: ensured.preserved,
      inspect: inspectVault(vaultPath),
    };
  });

  // Reexecuta o bootstrap no caminho salvo (cria só o que falta).
  app.post("/api/settings/memory-vault/ensure", async (_request, reply) => {
    const saved = getMemoryVaultPath();
    if (saved === null) {
      return reply.code(400).send({ error: "cofre não configurado: salve um caminho primeiro" });
    }
    const validation = validateVaultPath(saved, { createIfMissing: true, verifyWrite: true });
    if (!validation.ok) {
      return reply.code(400).send({ error: validation.error });
    }
    const ensured = ensureVaultStructure(validation.path);
    return {
      settings: getSettingsSnapshot(),
      created: ensured.created,
      preserved: ensured.preserved,
    };
  });

  // Regras gerais dos agentes: salva e regenera a config isolada do motor
  // (hot-reload do system dos agentes, sem restart).
  app.put("/api/settings/agent-rules", async (request, reply) => {
    const parsed = putAgentRulesInputSchema.safeParse(request.body);
    if (!parsed.success) return invalidPayload(reply, parsed.error);

    const limitError = checkGlobalAgentRules(parsed.data.rules);
    if (limitError) {
      return reply.code(400).send({ error: limitError });
    }
    setSetting(GLOBAL_AGENT_RULES_KEY, parsed.data.rules);

    const homeDir = manager.status().homeDir;
    if (!syncAgentsSection(homeDir, manager.getRuntimeGuardrailContext())) {
      request.log.warn("config isolada ausente: regras gerais salva sem regenerar a config do motor");
    }
    return { settings: getSettingsSnapshot() };
  });

  // Seletor nativo de pasta (Windows): trava 409 contra clique duplo.
  app.post("/api/settings/pick-folder", async (_request, reply) => {
    if (process.platform !== "win32") {
      return { supported: false, error: "seletor nativo de pasta disponível apenas no Windows" };
    }
    if (pickFolderBusy) {
      return reply.code(409).send({ error: "seletor de pasta já aberto" });
    }
    pickFolderBusy = true;
    try {
      return await runFolderDialog();
    } finally {
      pickFolderBusy = false;
    }
  });
}
