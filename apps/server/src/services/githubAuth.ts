import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { AccountConnectorInfo, AccountMethod, GithubOauthAttempt } from "@orq-open/shared";
import { deleteSetting, getSetting, setSetting } from "../db/settings.js";
import { redactSecrets } from "../scheduler/chatActivity.js";
import type { Scheduler } from "../scheduler/Scheduler.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import {
  GITHUB_SECRET_NAME,
  deleteSecret,
  readSecret,
  saveSecret,
  secretsDir,
} from "./secretStore.js";

// Contas conectadas — conector GitHub.
//
// ISOLAMENTO DE SEGREDOS (regra de ouro): o token vive APENAS criptografado
// (DPAPI CurrentUser) em <homeDir>/.secrets/github-token.dpapi. Metadados
// não sensíveis ficam em app_settings["account_github_meta"] (SQLite). Token
// nunca atravessa HTTP, log, argv, SQLite ou events — as rotas só devolvem
// AccountConnectorInfo (sem campo de segredo).
//
// Dois métodos de conexão:
// - "token": PAT colado pelo usuário (validado no GitHub antes de gravar);
// - "gh-oauth": device flow do GitHub CLI com config/estado 100% isolados em
//   pasta temporária (<homeDir>/.secrets/gh-tmp-<attemptId>, apagada no fim).
//
// Fatos do gh confirmados empiricamente (v2.108.0 + leitura do fonte cli/cli
// e go-gh): com stdin pipado o device flow NÃO pausa (imprime código e URL e
// segue pollando); o prompt "Press Enter to open ... in your browser..." só
// existe no modo interativo; go-gh executa GH_BROWSER via shlex.Split +
// LookPath + exec.Command ("cmd.exe /c rem <url>" sai 0 — no-op seguro);
// --clipboard=false evita copiar o código para a área de transferência.

export const ACCOUNT_GITHUB_META_KEY = "account_github_meta";

export const GITHUB_ACTIVE_RUNS_MESSAGE =
  "Aguarde os agentes em execução terminarem ou pare os turnos antes de alterar a conexão do GitHub.";

const GITHUB_CONNECTOR_DESCRIPTION =
  "Repositórios, pull requests e issues — os agentes usam esta conexão para trabalhar com git.";

// Timeout do device flow (o código do GitHub expira em ~15 min; matamos antes).
const OAUTH_FLOW_TIMEOUT_MS = 10 * 60_000;
// Timeout da leitura do token via `gh auth token` (pós-autorização).
const GH_TOKEN_READ_TIMEOUT_MS = 10_000;

// Erro com status HTTP mapeado (rotas usam httpStatus; 500 nunca vaza detalhe).
export class AccountsError extends Error {
  readonly httpStatus: number;

  constructor(message: string, httpStatus: number) {
    super(message);
    this.name = "AccountsError";
    this.httpStatus = httpStatus;
  }
}

// ---------- metadados (app_settings, sem segredo) ----------

type GithubMeta = {
  status: "connected" | "error";
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  profileUrl: string | null;
  userId: number | null;
  method: AccountMethod;
  scopes: string[];
  tokenType: "classic" | "fine-grained" | null;
  restartRequired: boolean;
  error: string | null;
  connectedAt: string | null;
};

function readGithubMeta(): GithubMeta | null {
  const raw = getSetting(ACCOUNT_GITHUB_META_KEY);
  if (raw === null || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GithubMeta> & { status?: unknown };
    if (typeof parsed !== "object" || parsed === null) return null;
    if (parsed.status !== "connected" && parsed.status !== "error") return null;
    return {
      status: parsed.status,
      username: typeof parsed.username === "string" ? parsed.username : null,
      displayName: typeof parsed.displayName === "string" ? parsed.displayName : null,
      avatarUrl: typeof parsed.avatarUrl === "string" ? parsed.avatarUrl : null,
      profileUrl: typeof parsed.profileUrl === "string" ? parsed.profileUrl : null,
      userId: typeof parsed.userId === "number" ? parsed.userId : null,
      method: parsed.method === "token" || parsed.method === "gh-oauth" ? parsed.method : "token",
      scopes: Array.isArray(parsed.scopes)
        ? parsed.scopes.filter((scope): scope is string => typeof scope === "string")
        : [],
      tokenType:
        parsed.tokenType === "classic" || parsed.tokenType === "fine-grained"
          ? parsed.tokenType
          : null,
      restartRequired: parsed.restartRequired === true,
      error: typeof parsed.error === "string" ? parsed.error : null,
      connectedAt: typeof parsed.connectedAt === "string" ? parsed.connectedAt : null,
    };
  } catch {
    return null; // meta corrompida: trata como desconectado
  }
}

function writeGithubMeta(meta: GithubMeta): void {
  setSetting(ACCOUNT_GITHUB_META_KEY, JSON.stringify(meta));
}

function clearGithubMeta(): void {
  deleteSetting(ACCOUNT_GITHUB_META_KEY);
}

// ---------- detecção do GitHub CLI ----------

export function findGithubCli(): string | null {
  const candidates =
    process.platform === "win32" ? ["gh.exe", "gh.cmd", "gh.bat", "gh"] : ["gh"];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function isGithubCliInstalled(): boolean {
  return findGithubCli() !== null;
}

// ---------- validação de token ----------

export type GithubUserProfile = {
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  profileUrl: string | null;
  userId: number | null;
  scopes: string[];
  tokenType: "classic" | "fine-grained";
};

// x-oauth-scopes presente => classic (lista de escopos); ausente => fine-grained.
export function parseScopesHeader(header: string | null): string[] {
  if (header === null) return [];
  return header
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope !== "");
}

export async function validateGithubToken(token: string): Promise<GithubUserProfile> {
  let response: Response;
  try {
    response = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "orq-open",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AccountsError(
      "não foi possível falar com o GitHub — verifique a conexão de rede e tente de novo.",
      400,
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new AccountsError(
      "token recusado pelo GitHub — confira se ele é válido, não expirou e tem as permissões necessárias.",
      401,
    );
  }
  if (!response.ok) {
    throw new AccountsError(`o GitHub respondeu com erro inesperado (HTTP ${response.status}).`, 400);
  }
  let data: { login?: unknown; name?: unknown; avatar_url?: unknown; html_url?: unknown; id?: unknown };
  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new AccountsError("resposta inesperada do GitHub (JSON inválido).", 400);
  }
  if (typeof data.login !== "string" || data.login === "") {
    throw new AccountsError("resposta inesperada do GitHub (sem login).", 400);
  }
  const scopesHeader = response.headers.get("x-oauth-scopes");
  return {
    username: data.login,
    displayName:
      typeof data.name === "string" && data.name.trim() !== "" ? data.name.trim() : null,
    avatarUrl: typeof data.avatar_url === "string" ? data.avatar_url : null,
    profileUrl: typeof data.html_url === "string" ? data.html_url : null,
    userId: typeof data.id === "number" ? data.id : null,
    scopes: parseScopesHeader(scopesHeader),
    tokenType: scopesHeader !== null ? "classic" : "fine-grained",
  };
}

// ---------- sanitização de texto de erro ----------

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

// Texto de erro exibido/persistido: sem ANSI, segredos conhecidos redigidos
// (reusa redactSecrets), uma linha e teto de 300 chars.
export function sanitizeErrorText(text: string): string {
  return redactSecrets(text.replace(ANSI_ESCAPE_RE, ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

// ---------- extração do device flow (código + URL) ----------

const DEVICE_CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const VERIFICATION_URL_RE = /https:\/\/github\.com\/login\/device[^\s"')]*/;

export function extractDeviceCode(output: string): string | null {
  const match = output.replace(ANSI_ESCAPE_RE, "").match(DEVICE_CODE_RE);
  return match?.[1] ?? null;
}

export function extractVerificationUrl(output: string): string | null {
  const match = output.replace(ANSI_ESCAPE_RE, "").match(VERIFICATION_URL_RE);
  return match?.[0] ?? null;
}

// ---------- ajuda de credenciais do git (script .cjs) ----------

export function gitCredentialHelperPath(homeDir: string): string {
  return join(secretsDir(homeDir), "git-cred-github.cjs");
}

export function gitconfigPath(homeDir: string): string {
  return join(homeDir, ".gitconfig");
}

// O script NUNCA contém o token: ele lê GH_TOKEN do ambiente (injetado no
// motor pelo SidecarManager a partir do cofre DPAPI). String.raw preserva os
// \n do código-fonte interno exatamente como escritos.
const GIT_CRED_HELPER_JS = String.raw`"use strict";
// Ajuda de credenciais do git para github.com — contas conectadas do orq-open.
// O git chama: node git-cred-github.cjs get|store|erase (pedidos key=value no stdin).
// - só "get" responde; "store"/"erase" são silenciosos (sempre exit 0);
// - responde apenas a protocol=https + host=github.com;
// - sem GH_TOKEN no ambiente não imprime nada (GIT_TERMINAL_PROMPT=0 do motor
//   impede prompt interativo — a operação git falha em silêncio, sem vazar).
const GH_TOKEN = process.env.GH_TOKEN || "";

if (process.argv[2] !== "get") {
  // store/erase: drena o stdin (o git escreve e fecha) e sai em silêncio.
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
} else {
  let buffer = "";
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    let protocol = "";
    let host = "";
    for (const rawLine of buffer.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith("protocol=")) protocol = line.slice("protocol=".length);
      else if (line.startsWith("host=")) host = line.slice("host=".length);
    }
    if (protocol === "https" && host === "github.com" && GH_TOKEN !== "") {
      process.stdout.write("username=x-access-token\npassword=" + GH_TOKEN + "\n");
    }
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    // O git termina o pedido com uma linha em branco.
    if (buffer.includes("\n\n")) finish();
  });
  process.stdin.on("end", finish);
}
`;

export function writeGitCredentialHelper(homeDir: string): void {
  mkdirSync(secretsDir(homeDir), { recursive: true, mode: 0o700 });
  writeFileSync(gitCredentialHelperPath(homeDir), GIT_CRED_HELPER_JS, "utf8");
}

// ---------- .gitconfig isolado do motor ----------

export type IsolatedGitconfigUser = {
  username: string;
  displayName: string | null;
  userId: number | null;
};

// Nome para [user]: sem quebras de linha/caracteres de controle, espaços
// colapsados, sem pontas e teto de 100 chars (valor de config é uma linha).
export function sanitizeGitUserName(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

function toForwardSlashPath(path: string): string {
  return path.replace(/\\/g, "/");
}

// Valor do helper NO ARQUIVO .gitconfig, na forma citada com aspas internas
// escapadas: "!\"<node>\" \"<script>\"". Motivo (confirmado empiricamente): o
// parser de config do git REMOVE aspas de valores não citados e expande \n —
// a forma literal !"<node>" "<script>" quebraria caminhos com espaço. Após o
// parse, o git executa !" <node> " <script> "" pelo shell com aspas íntegras.
// Caminhos sempre com barras / (funcionam no sh do Git for Windows).
function gitHelperConfigValue(homeDir: string): string {
  const node = toForwardSlashPath(process.execPath);
  const script = toForwardSlashPath(gitCredentialHelperPath(homeDir));
  return `"!\\"${node}\\" \\"${script}\\""`;
}

// Reescreve o .gitconfig isolado (HOME do motor => este é o config global do
// git dentro dele). user=null remove o [user] (desconectar) preservando o
// isolamento de credenciais. helper vazio primeiro em cada seção: zera
// helpers herdados de escopo sistema (testado: helper de sistema funcional é
// ignorado quando o global traz helper vazio).
export function writeIsolatedGitconfig(homeDir: string, user: IsolatedGitconfigUser | null): void {
  const helper = gitHelperConfigValue(homeDir);
  const lines: string[] = [
    "[credential]",
    "\thelper =",
    "[credential \"https://github.com\"]",
    "\thelper =",
    `\thelper = ${helper}`,
    "\tuseHttpPath = false",
  ];
  if (user !== null) {
    const name = sanitizeGitUserName(user.displayName ?? "") || user.username;
    const email =
      user.userId !== null
        ? `${user.userId}+${user.username}@users.noreply.github.com`
        : `${user.username}@users.noreply.github.com`;
    lines.push("[user]", `\tname = ${name}`, `\temail = ${email}`);
  }
  writeFileSync(gitconfigPath(homeDir), `${lines.join("\n")}\n`, "utf8");
}

// ---------- estado público do conector ----------

export function getGithubConnectorInfo(homeDir: string): AccountConnectorInfo {
  const meta = readGithubMeta();
  return {
    id: "github",
    name: "GitHub",
    description: GITHUB_CONNECTOR_DESCRIPTION,
    available: true,
    status: meta?.status ?? "disconnected",
    username: meta?.username ?? null,
    displayName: meta?.displayName ?? null,
    avatarUrl: meta?.avatarUrl ?? null,
    profileUrl: meta?.profileUrl ?? null,
    method: meta?.method ?? null,
    scopes: meta?.scopes ?? [],
    tokenType: meta?.tokenType ?? null,
    ghInstalled: isGithubCliInstalled(),
    restartRequired: meta?.restartRequired ?? false,
    error: meta?.error ?? null,
    connectedAt: meta?.connectedAt ?? null,
  };
}

// ---------- fim de árvore de processos (gh) ----------

// taskkill /T /F de um pid; falhas ("processo não encontrado") são ignoradas
// — nesse caso o objetivo (processo morto) já foi alcançado. Duplicado de
// propósito: o helper do SidecarManager é privado ao módulo dele.
function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolveKill) => {
    let settled = false;
    const finish = (): void => {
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
    killer.on("error", () => finish());
    killer.on("close", () => finish());
  });
}

// ---------- tentativa de login pelo navegador (device flow) ----------

// Registro em memória: UMA tentativa ativa por vez (a UI faz polling de
// GET /api/accounts/github/oauth/:attemptId). Tentativas terminadas ficam
// no slot até a próxima iniciar (a UI para de pollar ao ver status final).
type GithubOauthState = {
  attempt: GithubOauthAttempt; // snapshot público mutável (sem segredo)
  child: ChildProcess | null; // processo do gh vivo (null depois do close)
  tmpDir: string; // <homeDir>/.secrets/gh-tmp-<attemptId> (apagada no fim)
  settled: boolean; // fluxo já concluiu (cancelou/expirou/falhou/fim)
  enterSent: boolean; // já enviou Enter para prompt "Press Enter"
  timer: NodeJS.Timeout | null;
};

let activeOauth: GithubOauthState | null = null;

const OAUTH_NO_CLI_MESSAGE =
  "GitHub CLI não encontrado neste computador — use o modo Token (cole um token de acesso pessoal) ou instale o GitHub CLI.";

function isOauthTerminal(status: GithubOauthAttempt["status"]): boolean {
  return (
    status === "complete" || status === "failed" || status === "expired" || status === "cancelled"
  );
}

function settleOauth(state: GithubOauthState, patch: Partial<GithubOauthAttempt>): void {
  if (state.settled) return;
  state.settled = true;
  Object.assign(state.attempt, patch);
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

// Garantia (finally do fluxo): mata a árvore do gh e APAGA a pasta temporária
// inteira. Durante o fluxo, hosts.yml (token em claro via --insecure-storage)
// vive SOMENTE nessa pasta — o isolamento do gh é de propósito e ela morre
// com o fluxo. Idempotente; nunca lança.
async function cleanupOauthState(state: GithubOauthState): Promise<void> {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const child = state.child;
  state.child = null;
  if (child !== null && typeof child.pid === "number") {
    try {
      await killProcessTree(child.pid);
    } catch {
      // já morto — nada a matar
    }
  }
  try {
    rmSync(state.tmpDir, { recursive: true, force: true });
  } catch {
    // melhor esforço: a desconexão varre gh-tmp-* residuais
  }
}

export function getGithubOauthStatus(attemptId: string): GithubOauthAttempt | null {
  const state = activeOauth;
  if (state === null || state.attempt.attemptId !== attemptId) return null;
  return { ...state.attempt };
}

// Cancela a tentativa (botão "Cancelar" da UI ou substituição no start).
// true = achou (cancelou ou já era terminal — idempotente); false = 404.
export async function cancelGithubOauth(attemptId: string): Promise<boolean> {
  const state = activeOauth;
  if (state === null || state.attempt.attemptId !== attemptId) return false;
  if (isOauthTerminal(state.attempt.status)) return true;
  settleOauth(state, { status: "cancelled", error: null });
  await cleanupOauthState(state);
  return true;
}

// Env isolado para processos do gh: config/estado 100% em ghConfigDir
// (GH_CONFIG_DIR) + perfis Windows redirecionados para o home do app. NUNCA
// herda GH_TOKEN/GITHUB_TOKEN (removidos): o gh lê apenas o config isolado.
function buildIsolatedGhEnv(homeDir: string, ghConfigDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  env.GH_CONFIG_DIR = ghConfigDir;
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = join(homeDir, "appdata");
  env.LOCALAPPDATA = join(homeDir, "localappdata");
  env.GH_PROMPT_DISABLED = "0";
  return env;
}

// Flags confirmadas empiricamente (gh v2.108.0) + fonte cli/cli:
// - --web: fluxo device com browser (imprime código + URL);
// - --insecure-storage: token em claro NO GH_CONFIG_DIR isolado (nunca no
//   Windows Credential Manager nem em AppData\Roaming\GitHub CLI);
// - --clipboard=false: o código nunca é copiado para a área de transferência.
const GH_LOGIN_ARGS = [
  "auth",
  "login",
  "--hostname",
  "github.com",
  "--git-protocol",
  "https",
  "--web",
  "--insecure-storage",
  "--clipboard=false",
];

// Inicia o device flow em segundo plano e devolve o snapshot inicial
// (status "starting"). A UI faz polling até o código aparecer / fluxo fim.
export async function startGithubOauth(
  homeDir: string,
  sidecar: SidecarManager,
  scheduler: Scheduler,
): Promise<GithubOauthAttempt> {
  const ghPath = findGithubCli();
  if (ghPath === null) {
    throw new AccountsError(OAUTH_NO_CLI_MESSAGE, 400);
  }

  // Somente 1 tentativa ativa: cancela a anterior; 409 se o cancelamento falhar.
  if (activeOauth !== null && !isOauthTerminal(activeOauth.attempt.status)) {
    const previous = activeOauth;
    settleOauth(previous, { status: "cancelled", error: null });
    try {
      await cleanupOauthState(previous);
    } catch {
      throw new AccountsError(
        "não foi possível cancelar a tentativa de login anterior — tente de novo em instantes.",
        409,
      );
    }
  }

  const attemptId = randomUUID();
  const tmpDir = join(secretsDir(homeDir), `gh-tmp-${attemptId}`);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  // Perfis Windows que o gh (ou ferramentas chamadas) possam procurar.
  mkdirSync(join(homeDir, "appdata"), { recursive: true });
  mkdirSync(join(homeDir, "localappdata"), { recursive: true });

  // No-op de browser (defensivo): com stdio pipado o gh NEM CHAMA o browser
  // (modo não interativo só imprime a URL — fonte cli/cli internal/authflow).
  // Se algum dia for chamado: batch dentro da pasta temp sai com código 0 e
  // ignora a URL; caminho citado (aspas) sobrevive ao shlex.Split do go-gh.
  const noopBrowser = join(tmpDir, "browser-noop.cmd");
  writeFileSync(noopBrowser, "@exit /b 0\r\n", "utf8");

  const state: GithubOauthState = {
    attempt: {
      attemptId,
      userCode: null,
      verificationUri: null,
      status: "starting",
      restartRequired: false,
      error: null,
    },
    child: null,
    tmpDir,
    settled: false,
    enterSent: false,
    timer: null,
  };
  activeOauth = state;

  // Fluxo em background: a rota responde já com o snapshot "starting".
  void runOauthFlow(state, ghPath, homeDir, noopBrowser, sidecar, scheduler);
  return { ...state.attempt };
}

function tailText(text: string): string {
  return text.length > 400 ? text.slice(-400) : text;
}

async function runOauthFlow(
  state: GithubOauthState,
  ghPath: string,
  homeDir: string,
  noopBrowser: string,
  sidecar: SidecarManager,
  scheduler: Scheduler,
): Promise<void> {
  try {
    const env = buildIsolatedGhEnv(homeDir, state.tmpDir);
    env.GH_BROWSER = `"${noopBrowser}"`;

    let child: ChildProcess;
    try {
      child = spawn(ghPath, GH_LOGIN_ARGS, {
        cwd: state.tmpDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      settleOauth(state, { status: "failed", error: "falha ao iniciar o GitHub CLI." });
      return;
    }
    state.child = child;

    // Timeout ~10 min (o código do GitHub expira em ~15; matamos antes).
    state.timer = setTimeout(() => {
      if (state.settled) return;
      settleOauth(state, {
        status: "expired",
        error: "o tempo limite do login pelo navegador expirou — inicie de novo.",
      });
      const pid = state.child?.pid;
      if (typeof pid === "number") void killProcessTree(pid);
    }, OAUTH_FLOW_TIMEOUT_MS);

    // EPIPE se o gh sair antes de lermos o stdin.
    child.stdin?.on("error", () => {});

    // Captura stdout+stderr num buffer só: o device flow imprime código e URL
    // no stderr ("! First copy your one-time code: XXXX-XXXX" e "Open this
    // URL to continue in your web browser: <url>") — expostos na hora.
    let output = "";
    const consume = (text: string): void => {
      output += text;
      if (state.settled) return;
      if (state.attempt.userCode === null) {
        const code = extractDeviceCode(output);
        if (code !== null) {
          state.attempt.userCode = code;
          state.attempt.verificationUri = extractVerificationUrl(output);
          state.attempt.status = "pending";
        }
      }
      // Enter só quando o gh pausa para confirmar a abertura do navegador
      // (prompt "Press Enter to open ... in your browser..."). Com stdio
      // pipado o fluxo não pausa (confirmado empiricamente) — nada a enviar.
      if (!state.enterSent && /press enter/i.test(output)) {
        state.enterSent = true;
        try {
          child.stdin?.write("\n");
        } catch {
          // pipe fechado — o gh segue sem Enter
        }
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => consume(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => consume(chunk));

    const exitCode = await new Promise<number | null>((resolveClose) => {
      child.on("error", () => resolveClose(null));
      child.on("close", (code) => resolveClose(code));
    });
    if (state.settled) return; // cancelou/expirou enquanto o gh vivia

    if (exitCode !== 0) {
      const expired = /expir/i.test(output);
      settleOauth(state, {
        status: expired ? "expired" : "failed",
        error: expired
          ? "o código de verificação expirou — inicie o login de novo."
          : sanitizeErrorText(tailText(output)) || "o GitHub CLI terminou com erro.",
      });
      return;
    }

    // Exit 0: o token ficou no config isolado (hosts.yml da pasta temp).
    const token = await readGithubTokenFromConfig(ghPath, homeDir, state.tmpDir);
    if (state.settled) return; // cancelado durante a leitura
    if (token === null) {
      settleOauth(state, {
        status: "failed",
        error: "o GitHub CLI autorizou, mas não devolveu o token — tente de novo.",
      });
      return;
    }

    let profile: GithubUserProfile;
    try {
      profile = await validateGithubToken(token);
    } catch (error) {
      const message =
        error instanceof AccountsError ? error.message : "falha ao validar o token no GitHub.";
      settleOauth(state, { status: "failed", error: sanitizeErrorText(message) });
      return;
    }
    if (state.settled) return; // cancelado durante a validação

    const { restartRequired } = await finalizeGithubConnection({
      homeDir,
      token,
      profile,
      method: "gh-oauth",
      sidecar,
      scheduler,
    });
    settleOauth(state, { status: "complete", restartRequired, error: null });
  } catch (error) {
    if (!state.settled) {
      const message = error instanceof Error ? error.message : String(error);
      settleOauth(state, {
        status: "failed",
        error: sanitizeErrorText(message) || "falha inesperada no login pelo navegador.",
      });
    }
  } finally {
    // Garantia: gh morto + pasta temp apagada (contém hosts.yml em claro).
    await cleanupOauthState(state);
  }
}

// `gh auth token --hostname github.com` com o MESMO GH_CONFIG_DIR isolado.
// O token volta só para o serviço (nunca para rota/log/HTTP).
function readGithubTokenFromConfig(
  ghPath: string,
  homeDir: string,
  ghConfigDir: string,
): Promise<string | null> {
  return new Promise((resolveToken) => {
    const env = buildIsolatedGhEnv(homeDir, ghConfigDir);
    let child: ChildProcess;
    try {
      child = spawn(ghPath, ["auth", "token", "--hostname", "github.com"], {
        cwd: ghConfigDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolveToken(null);
      return;
    }

    let stdout = "";
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveToken(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // já saiu
      }
      finish(null);
    }, GH_TOKEN_READ_TIMEOUT_MS);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      const token = stdout.replace(/^\uFEFF/, "").trim();
      finish(code === 0 && token !== "" ? token : null);
    });
    child.stdin?.end();
  });
}

// ---------- conclusão da conexão (PAT e OAuth têm o mesmo final) ----------

type FinalizeConnectionArgs = {
  homeDir: string;
  token: string;
  profile: GithubUserProfile;
  method: AccountMethod;
  sidecar: SidecarManager;
  scheduler: Scheduler;
};

// Grava o token no cofre DPAPI + helper git + .gitconfig isolado + metadados.
// Restart do motor: imediato quando não há turnos ativos; senão marca
// restartRequired (a UI oferece "Aplicar agora" — nunca matar agentes).
// O token NUNCA é logado/persistido fora do cofre.
async function finalizeGithubConnection(
  args: FinalizeConnectionArgs,
): Promise<{ restartRequired: boolean }> {
  const { homeDir, token, profile, method, sidecar, scheduler } = args;
  await saveSecret(homeDir, GITHUB_SECRET_NAME, token);
  writeGitCredentialHelper(homeDir);
  writeIsolatedGitconfig(homeDir, {
    username: profile.username,
    displayName: profile.displayName,
    userId: profile.userId,
  });
  const restartRequired = scheduler.hasActiveRuns();
  writeGithubMeta({
    status: "connected",
    username: profile.username,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    profileUrl: profile.profileUrl,
    userId: profile.userId,
    method,
    scopes: profile.scopes,
    tokenType: profile.tokenType,
    restartRequired,
    error: null,
    connectedAt: new Date().toISOString(),
  });
  if (!restartRequired) {
    try {
      await sidecar.restart();
    } catch {
      // motor fora: conexão salva; recuperação manual via /api/sidecar/restart
    }
  }
  return { restartRequired };
}

// ---------- fluxos públicos ----------

// Conectar via PAT: guard de turnos ativos -> valida no GitHub (nada gravado
// se recusar) -> finalize. 401/400 propagam com mensagem amigável.
export async function connectGithubToken(
  homeDir: string,
  token: string,
  sidecar: SidecarManager,
  scheduler: Scheduler,
): Promise<AccountConnectorInfo> {
  if (scheduler.hasActiveRuns()) {
    throw new AccountsError(GITHUB_ACTIVE_RUNS_MESSAGE, 409);
  }
  const profile = await validateGithubToken(token);
  await finalizeGithubConnection({ homeDir, token, profile, method: "token", sidecar, scheduler });
  return getGithubConnectorInfo(homeDir);
}

// Testar: revalida o token salvo e atualiza metadados (status connected ou
// error com mensagem sanitizada). Não reinicia o motor.
export async function testGithubConnection(
  homeDir: string,
): Promise<AccountConnectorInfo> {
  const meta = readGithubMeta();
  if (meta === null) {
    throw new AccountsError("conexão do GitHub não encontrada.", 404);
  }
  const token = await readSecret(homeDir, GITHUB_SECRET_NAME);
  if (token === null || token === "") {
    writeGithubMeta({
      ...meta,
      status: "error",
      restartRequired: false,
      error: "o token não está mais no cofre seguro — reconecte a conta.",
    });
    return getGithubConnectorInfo(homeDir);
  }
  try {
    const profile = await validateGithubToken(token);
    writeGithubMeta({
      ...meta,
      status: "connected",
      username: profile.username,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      profileUrl: profile.profileUrl,
      userId: profile.userId,
      scopes: profile.scopes,
      tokenType: profile.tokenType,
      error: null,
    });
  } catch (error) {
    const message =
      error instanceof AccountsError ? error.message : "falha ao validar o token no GitHub.";
    writeGithubMeta({ ...meta, status: "error", error: sanitizeErrorText(message) });
  }
  return getGithubConnectorInfo(homeDir);
}

// Desconectar: guard de turnos ativos -> apaga segredo DPAPI -> varre
// gh-tmp-*/hosts.yml -> limpa metadados -> remove [user] do .gitconfig
// (mantém o isolamento de credenciais) -> reinicia o motor.
export async function disconnectGithub(
  homeDir: string,
  sidecar: SidecarManager,
  scheduler: Scheduler,
): Promise<AccountConnectorInfo> {
  if (scheduler.hasActiveRuns()) {
    throw new AccountsError(GITHUB_ACTIVE_RUNS_MESSAGE, 409);
  }
  await deleteSecret(homeDir, GITHUB_SECRET_NAME);

  // Tentativa OAuth ativa em memória: cancelar para o fluxo não regravar o
  // token depois da desconexão (o settled-guard do fluxo depende disto).
  if (activeOauth !== null && !isOauthTerminal(activeOauth.attempt.status)) {
    const state = activeOauth;
    settleOauth(state, { status: "cancelled", error: null });
    try {
      await cleanupOauthState(state);
    } catch {
      // melhor esforço
    }
  }

  // Resíduos em disco: pastas gh-tmp-* e hosts.yml do config isolado do gh.
  try {
    const dir = secretsDir(homeDir);
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith("gh-tmp-")) {
          rmSync(join(dir, entry), { recursive: true, force: true });
        }
      }
    }
  } catch {
    // melhor esforço
  }
  try {
    rmSync(join(homeDir, "config", "gh", "hosts.yml"), { force: true });
  } catch {
    // melhor esforço
  }

  clearGithubMeta();
  // user=null: remove [user]; as seções de credencial isolada permanecem.
  writeIsolatedGitconfig(homeDir, null);
  try {
    await sidecar.restart();
  } catch {
    // motor fora: metadados já limpos
  }
  return getGithubConnectorInfo(homeDir);
}

// Aplicar agora: liga o restartRequired (conexão salva, motor ainda sem o
// token no env). Guard de turnos ativos; limpa a flag e reinicia.
export async function applyGithubRestart(
  homeDir: string,
  sidecar: SidecarManager,
  scheduler: Scheduler,
): Promise<AccountConnectorInfo> {
  if (scheduler.hasActiveRuns()) {
    throw new AccountsError(GITHUB_ACTIVE_RUNS_MESSAGE, 409);
  }
  const meta = readGithubMeta();
  if (meta === null) {
    throw new AccountsError("conexão do GitHub não encontrada.", 404);
  }
  if (meta.restartRequired) {
    writeGithubMeta({ ...meta, restartRequired: false });
  }
  try {
    await sidecar.restart();
  } catch {
    // motor fora: flag já limpa
  }
  return getGithubConnectorInfo(homeDir);
}