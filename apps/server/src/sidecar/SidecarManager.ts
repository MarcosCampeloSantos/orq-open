import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";
import { getMemoryVaultPath } from "../db/settings.js";
import { GITHUB_SECRET_NAME, readSecret } from "../services/secretStore.js";
import {
  ensureIsolatedConfig,
  syncAgentsSection,
  syncOfficeMcpConfig,
  syncOfficeToolPermissions,
  syncProtectedDataPermissions,
  syncVaultPermission,
} from "./configGenerator.js";
import { officeMcpUrl } from "./officeMcpConfig.js";
import { extraAllowDirsFromEnv } from "./permissions.js";
import { getOfficeMcpToken } from "../api/officeMcp.js";
import type { RuntimeGuardrailContext } from "./runtimeGuardrails.js";

export type BinarySource = "portable" | "env" | "path";

export type SidecarStatus = {
  running: boolean;
  ready: boolean;
  pid: number | null;
  host: string;
  port: number;
  binarySource: BinarySource | null;
  binaryPath: string | null;
  version: string | null;
  startedAt: string | null;
  lastError: string | null;
  logPath: string;
  homeDir: string;
  workspaceDir: string;
};

export type SidecarManagerOptions = {
  projectRoot?: string;
  port?: number;
  host?: string;
  // Portas da instância em execução para os guardrails injetados no system
  // dos agentes (runtimeGuardrails.ts): API do app (env PORT, resolvida no
  // index.ts) e web dev (Vite; null em produção — sem Vite). O sidecarPort
  // deriva de "port" (env ORQ_SIDECAR_PORT ou default) e o dataDir de
  // <projectRoot>/data — nenhum literal no texto gerado.
  apiPort?: number | null;
  webDevPort?: number | null;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
};

// apps/server/src/sidecar -> raiz do projeto (mesma convenção de db/index.ts).
const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = resolve(here, "..", "..", "..", "..");

const DEFAULT_PORT = 4097;
const DEFAULT_HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 25_000;
const READY_POLL_MS = 400;
// Username fixo do Basic auth do `opencode serve` (classe @opencode/ServerAuthConfig).
const SIDECAR_USERNAME = "opencode";

export class SidecarManager {
  private readonly projectRoot: string;
  private readonly host: string;
  private readonly port: number;
  private readonly apiPort: number | null;
  private readonly webDevPort: number | null;
  private readonly logger: NonNullable<SidecarManagerOptions["logger"]>;

  private readonly homeDir: string;
  private readonly workspaceDir: string;
  private readonly logPath: string;

  private child: ChildProcess | null = null;
  private stopping = false;
  private shutdownHandlersRegistered = false;

  private running = false;
  private ready = false;
  private pid: number | null = null;
  // Pid real do processo que serve a porta (reportado por /api/info). O wrapper
  // do spawn (cmd/shim do npm) pode sair cedo e o opencode.exe real se
  // desacopla da árvore do spawn — matar só o wrapper deixa órfão na porta.
  private realPid: number | null = null;
  private version: string | null = null;
  private startedAt: string | null = null;
  private lastError: string | null = null;
  private binarySource: BinarySource | null = null;
  private binaryPath: string | null = null;

  constructor(options: SidecarManagerOptions = {}) {
    this.projectRoot = options.projectRoot ?? DEFAULT_PROJECT_ROOT;
    this.host = options.host ?? DEFAULT_HOST;
    const envPort = Number(process.env.ORQ_SIDECAR_PORT);
    this.port =
      options.port ?? (Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : DEFAULT_PORT);
    this.apiPort = options.apiPort ?? null;
    this.webDevPort = options.webDevPort ?? null;
    this.logger = options.logger ?? {
      info: (msg) => console.log(`[sidecar] ${msg}`),
      warn: (msg) => console.warn(`[sidecar] ${msg}`),
      error: (msg) => console.error(`[sidecar] ${msg}`),
    };

    this.homeDir = join(this.projectRoot, "data", "opencode-home");
    this.workspaceDir = join(this.homeDir, "workspace");
    this.logPath = join(this.projectRoot, "data", "logs", "sidecar.log");
  }

  // Ordem de resolução do binário: runtime/opencode.exe -> OPENCODE_BIN -> PATH.
  resolveBinary(): { source: BinarySource; path: string; needsShell: boolean } | null {
    const portable = join(this.projectRoot, "runtime", "opencode.exe");
    if (existsSync(portable)) return { source: "portable", path: portable, needsShell: false };

    const fromEnv = process.env.OPENCODE_BIN;
    if (fromEnv) {
      if (existsSync(fromEnv)) {
        return { source: "env", path: fromEnv, needsShell: /\.(cmd|bat)$/i.test(fromEnv) };
      }
      this.logger.warn(`OPENCODE_BIN aponta para arquivo inexistente: ${fromEnv}`);
    }

    // PATH: procura shims do npm (opencode.exe tem prioridade sobre .cmd/.bat).
    const candidates = ["opencode.exe", "opencode.cmd", "opencode.bat", "opencode"];
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      for (const candidate of candidates) {
        const full = join(dir, candidate);
        if (existsSync(full)) {
          return { source: "path", path: full, needsShell: /\.(cmd|bat)$/i.test(full) };
        }
      }
    }
    return null;
  }

  // Senha local própria (nunca credencial pessoal), persistida em data/opencode-home.
  private readOrCreatePassword(): string {
    const passwordFile = join(this.homeDir, ".sidecar-password");
    if (existsSync(passwordFile)) {
      const existing = readFileSync(passwordFile, "utf8").trim();
      if (existing) return existing;
    }
    const password = randomBytes(32).toString("base64url");
    writeFileSync(passwordFile, password, "utf8");
    return password;
  }

  private ensureDirs(): void {
    for (const dir of [
      join(this.homeDir, "config"),
      // GH_CONFIG_DIR do motor (contas conectadas): gh/git internos do
      // side-car nunca leem nem escrevem no config do usuário real.
      join(this.homeDir, "config", "gh"),
      join(this.homeDir, "data"),
      join(this.homeDir, "cache"),
      join(this.homeDir, "state"),
      join(this.homeDir, "tmp"),
      this.workspaceDir,
      join(this.projectRoot, "data", "logs"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
  }

  // sobe o `opencode serve` isolado e aguarda /api/info responder.
  async start(): Promise<SidecarStatus> {
    if (this.running) return this.status();
    this.lastError = null;
    this.ensureDirs();

    const binary = this.resolveBinary();
    if (!binary) {
      this.lastError =
        "nenhum binário OpenCode encontrado (runtime/opencode.exe, OPENCODE_BIN ou PATH)";
      this.logger.error(this.lastError);
      return this.status();
    }
    this.binarySource = binary.source;
    this.binaryPath = binary.path;

    // Config isolada é a fonte única: cria default SOMENTE se ausente e
    // espelha a seção "agents" do SQLite (providers são preservados).
    try {
      const ensured = ensureIsolatedConfig(this.homeDir);
      if (ensured.created) this.logger.info(`config isolada criada: ${ensured.path}`);
      syncAgentsSection(this.homeDir, this.getRuntimeGuardrailContext());
      // Cofre Obsidian do usuário e pastas extras (ORQ_ALLOW_DIRS) ficam fora
      // do workspace do motor: garante as regras external_directory na config
      // isolada ao carregar (o motor hot-reload em ~1,5s).
      syncVaultPermission(this.homeDir, getMemoryVaultPath(), extraAllowDirsFromEnv());
      // Proteção de data/: deny read/edit/shell sob <dataDir> com exceções
      // para memory/ (cofre portátil) e opencode-home/workspace/ (cwd dos
      // chats). Idempotente (applyProtectedDataPermissions): roda a cada
      // start/restart; dataDir é estrutural (<raiz>/data).
      syncProtectedDataPermissions(this.homeDir, join(this.projectRoot, "data"));
      // Servidor MCP office (Bloco 1): cliente remoto apontando para
      // /mcp/office do app, com o token efêmero do processo (getOfficeMcpToken
      // — singleton preguiçoso, o MESMO valor exigido pelas rotas de
      // /mcp/office). Só com apiPort conhecido (sempre no boot do index.ts).
      if (this.apiPort !== null) {
        syncOfficeMcpConfig(this.homeDir, officeMcpUrl(this.apiPort), getOfficeMcpToken());
        // Permissão das tools office_* (pré-aprova as chamadas MCP).
        syncOfficeToolPermissions(this.homeDir);
      }
    } catch (error) {
      this.lastError = `falha ao preparar config isolada: ${String(error)}`;
      this.logger.error(this.lastError);
      return this.status();
    }

    const password = this.readOrCreatePassword();
    const logOut = openSync(this.logPath, "a");
    const logErr = openSync(`${this.logPath}.err`, "a");

    try {
      // Isolamento total: XDG + HOME/USERPROFILE/TMP apontam para data/opencode-home.
      // O processo nunca usa config/estado do usuário real.
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        XDG_CONFIG_HOME: join(this.homeDir, "config"),
        XDG_DATA_HOME: join(this.homeDir, "data"),
        XDG_CACHE_HOME: join(this.homeDir, "cache"),
        XDG_STATE_HOME: join(this.homeDir, "state"),
        HOME: this.homeDir,
        USERPROFILE: this.homeDir,
        TMP: join(this.homeDir, "tmp"),
        TEMP: join(this.homeDir, "tmp"),
        // Global.home do OpenCode: sem isto, watchers/instruções globais usariam
        // o home real (USERPROFILE não cobre esse caminho no binário v2.6.7).
        OPENCODE_TEST_HOME: this.homeDir,
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        // Desliga a integração Claude Code (evita ler ~\.claude\CLAUDE.md).
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_SERVER_PASSWORD: password,
        // Contas conectadas (GitHub): gh/git DENTRO do motor usam config
        // isolado e nunca prompt/interação externa (helper de credencial e
        // .gitconfig ficam em data/opencode-home — ver services/githubAuth).
        GH_CONFIG_DIR: join(this.homeDir, "config", "gh"),
        GH_PROMPT_DISABLED: "1",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      };

      // Token do GitHub (contas conectadas): leitura DINÂMICA do cofre DPAPI
      // a cada start/restart; injetado só no env DESTE processo (nunca em
      // log/config/SQLite). Sem token salvo, as variáveis são removidas do
      // env — o motor nunca herda GH_TOKEN/GITHUB_TOKEN do processo servidor.
      const githubToken = await readSecret(this.homeDir, GITHUB_SECRET_NAME);
      if (githubToken !== null && githubToken !== "") {
        env.GH_TOKEN = githubToken;
        env.GITHUB_TOKEN = githubToken;
      } else {
        delete env.GH_TOKEN;
        delete env.GITHUB_TOKEN;
      }

      let spawnFailed = false;
      const child = spawn(binary.path, ["serve", "--hostname", this.host, "--port", String(this.port)], {
        cwd: this.workspaceDir,
        env,
        stdio: ["ignore", logOut, logErr],
        windowsHide: true,
        shell: binary.needsShell,
      });
      closeSync(logOut);
      closeSync(logErr);

      child.on("error", (error) => {
        spawnFailed = true;
        this.lastError = `erro ao iniciar side-car: ${String(error.message)}`;
        this.logger.error(this.lastError);
      });
      child.on("exit", (code, signal) => {
        this.child = null;
        // O wrapper (cmd/shim) pode sair com o servidor real vivo: o
        // `opencode serve` desacopla o processo real da árvore do spawn.
        if (this.realPid !== null && processAlive(this.realPid)) {
          if (!this.stopping) {
            this.logger.info(
              `wrapper do side-car saiu (code=${code} signal=${signal}); servidor real segue (pid ${this.realPid})`,
            );
          }
          return;
        }
        if (!this.running) return; // encerrado de propósito (killChild/stop)
        this.running = false;
        this.ready = false;
        this.pid = null;
        if (!this.stopping) {
          this.lastError = `side-car terminou inesperadamente (code=${code} signal=${signal})`;
          this.logger.error(this.lastError);
        }
      });

      this.child = child;
      this.pid = child.pid ?? null;
      this.running = true;

      // Health check curto: /api/info com Basic auth até responder 200.
      const adapter = this.buildAdapter(password);
      const deadline = Date.now() + READY_TIMEOUT_MS;
      let ready = false;
      while (Date.now() < deadline) {
        // Só aborta em falha de spawn; wrapper que sai com o processo real
        // desacoplado ainda pode deixar o servidor fic ready (seguir poll).
        if (spawnFailed) break;
        await sleep(READY_POLL_MS);
        try {
          const info = await adapter.health();
          this.version = info.version ?? null;
          // /api/info reporta o pid do processo real que serve a porta.
          if (typeof info.pid === "number" && info.pid > 0) {
            this.realPid = info.pid;
            this.pid = info.pid;
          }
          ready = true;
          break;
        } catch {
          // ainda subindo
        }
      }

      if (!ready) {
        this.lastError = `side-car não ficou pronto em ${READY_TIMEOUT_MS / 1000}s (log: ${this.logPath})`;
        this.logger.error(this.lastError);
        await this.killChild();
        return this.status();
      }

      this.ready = true;
      // Reafirma running: o wrapper pode ter saído antes do primeiro poll de
      // saúde (realPid ainda null -> o handler de exit marcou running=false),
      // enquanto o servidor real responde na porta (ex.: processo de um
      // restart anterior segurando a porta em dev). Health ok => motor vivo
      // e sob gestão; sem isto o manager fica com running=false/ready=true e
      // getAdapter() devolve null (app acha o motor offline).
      this.running = true;
      this.startedAt = new Date().toISOString();
      this.logger.info(`side-car pronto em http://${this.host}:${this.port} (v${this.version}, pid ${this.pid})`);
      return this.status();
    } catch (error) {
      this.lastError = `falha ao iniciar side-car: ${String(error)}`;
      this.logger.error(this.lastError);
      this.running = false;
      this.ready = false;
      this.pid = null;
      return this.status();
    }
  }

  private buildAdapter(password: string): OpencodeAdapter {
    return new OpencodeAdapter({
      baseUrl: `http://${this.host}:${this.port}`,
      username: SIDECAR_USERNAME,
      password,
      directory: this.workspaceDir,
    });
  }

  // Adapter pronto para uso (sync etc.); null quando o side-car não está pronto.
  getAdapter(): OpencodeAdapter | null {
    if (!this.running || !this.ready) return null;
    const password = this.readOrCreatePassword();
    return this.buildAdapter(password);
  }

  // A config isolada é fonte única com hot-reload do motor: mutações de
  // modelos (rotas /api/models) não exigem restart. Mantém-se apenas o
  // restart manual (/api/sidecar/restart) para recuperação de falhas.

  // Mata a árvore de processos: taskkill /PID <pid> /T /F no wrapper do spawn
  // E no processo real reportado por /api/info (ele se desacopla da árvore).
  private async killChild(): Promise<void> {
    const child = this.child;
    const realPid = this.realPid;
    this.child = null;
    this.realPid = null;
    // Estado limpo antes do taskkill: o handler de exit do wrapper deve
    // ignorar (running=false) em vez de reportar morte inesperada.
    this.running = false;
    this.ready = false;
    this.pid = null;

    const pids = new Set<number>();
    if (child && typeof child.pid === "number") pids.add(child.pid);
    if (realPid !== null) pids.add(realPid);
    if (pids.size === 0) return;

    await Promise.all([...pids].map((pid) => taskkillTree(pid, child)));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.killChild();
    this.stopping = false;
  }

  async restart(): Promise<SidecarStatus> {
    await this.stop();
    return this.start();
  }

  status(): SidecarStatus {
    return {
      running: this.running,
      ready: this.ready,
      pid: this.pid,
      host: this.host,
      port: this.port,
      binarySource: this.binarySource,
      binaryPath: this.binaryPath,
      version: this.version,
      startedAt: this.startedAt,
      lastError: this.lastError,
      logPath: this.logPath,
      homeDir: this.homeDir,
      workspaceDir: this.workspaceDir,
    };
  }

  // Guardrails da instância em execução (portas + dataDir) — texto injetado
  // no system de todos os agentes via syncAgentsSection. As portas dos
  // provedores locais são RECALCALADAS por syncAgentsSection a partir do doc
  // recém-lido da config isolada (o manager não lê config); aqui vai [].
  getRuntimeGuardrailContext(): RuntimeGuardrailContext {
    return {
      appRoot: this.projectRoot,
      dataDir: join(this.projectRoot, "data"),
      apiPort: this.apiPort,
      sidecarPort: this.port,
      webDevPort: this.webDevPort,
      localProviderPorts: [],
    };
  }

  // SIGINT/SIGTERM -> stop() -> callback (ex.: fechar Fastify) -> exit.
  registerShutdownHandlers(onStopped?: () => Promise<void> | void): void {
    if (this.shutdownHandlersRegistered) return;
    this.shutdownHandlersRegistered = true;

    const handler = (signal: string) => {
      this.logger.info(`recebido ${signal}; encerrando side-car`);
      void (async () => {
        await this.stop();
        await onStopped?.();
        process.exit(0);
      })();
    };
    process.on("SIGINT", () => handler("SIGINT"));
    process.on("SIGTERM", () => handler("SIGTERM"));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// taskkill /T /F de um pid; falhas ("processo não encontrado") são ignoradas.
function taskkillTree(pid: number, child?: ChildProcess | null): Promise<void> {
  return new Promise((resolveKill) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolveKill();
    };
    let killer: ChildProcess;
    try {
      killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      finish();
      return;
    }
    killer.on("error", () => {
      // taskkill indisponível: fallback direto no wrapper (se for o caso).
      if (child && typeof child.pid === "number" && child.pid === pid) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignora
        }
      }
      finish();
    });
    killer.on("exit", finish);
    setTimeout(finish, 5_000).unref();
  });
}

// Checagem de existência de processo (signal 0). EPERM = existe sem permissão.
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
