import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// Cofre de segredos isolado das contas conectadas.
//
// Windows: criptografia DPAPI (escopo CurrentUser) via powershell.exe
// (-NoLogo -NoProfile -NonInteractive). O segredo NUNCA trafega em argv:
// entra/sai por stdin/stdout (Base64), com encodings UTF-8 no console. A
// descriptação só é confiada com exit code 0; qualquer falha devolve null
// (graceful — nunca derruba o servidor).
// Outras plataformas: arquivo dentro de .secrets/ com modo 0o600.
//
// O arquivo <homeDir>/.secrets/<name>.dpapi nunca contém o texto puro.

export const SECRETS_DIR_NAME = ".secrets";

// Nome estável do token do GitHub (injetado no motor como GH_TOKEN/GITHUB_TOKEN).
export const GITHUB_SECRET_NAME = "github-token";

export function secretsDir(homeDir: string): string {
  return join(homeDir, SECRETS_DIR_NAME);
}

function secretFilePath(homeDir: string, name: string): string {
  return join(secretsDir(homeDir), `${name}.dpapi`);
}

const POWERSHELL_TIMEOUT_MS = 15_000;

// PS scripts: leem TODO o stdin (UTF-8) e gravam o resultado no stdout
// (UTF-8, sem BOM). encrypt: texto puro -> Base64 (DPAPI CurrentUser).
const PS_ENCRYPT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
try {
  $plain = [Console]::In.ReadToEnd()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($plain)
  $protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([System.Convert]::ToBase64String($protected))
  exit 0
} catch {
  exit 1
}
`;

// decrypt: Base64 -> texto puro. exit 1 em qualquer falha (Base64 inválido /
// DPAPI não consegue descriptografar — ex.: arquivo de outro usuário/máquina).
const PS_DECRYPT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Security
try {
  $b64 = [Console]::In.ReadToEnd().Trim()
  $bytes = [System.Convert]::FromBase64String($b64)
  $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))
  exit 0
} catch {
  exit 1
}
`;

type PsResult = { code: number | null; stdout: string; stderr: string };

function spawnPowerShell(script: string): ChildProcess | null {
  try {
    return spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
  } catch {
    return null;
  }
}

function runPowerShell(script: string, stdin: string): Promise<PsResult> {
  return new Promise((resolveResult) => {
    const child = spawnPowerShell(script);
    if (child === null) {
      resolveResult({ code: null, stdout: "", stderr: "falha ao iniciar o powershell" });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: PsResult): void => {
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
      finish({ code: null, stdout, stderr: `${stderr} timeout` });
    }, POWERSHELL_TIMEOUT_MS);

    // stdio:"pipe" garante os streams em runtime; o optional chaining cobre
    // o tipo (ChildProcess tipa stdout/stderr/stdin como possivelmente nulos).
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error: Error) => finish({ code: null, stdout, stderr: error.message }));
    child.on("close", (code: number | null) => finish({ code, stdout, stderr }));
    // stdin: nunca derrubar o servidor se o powershell sair antes de ler (EPIPE).
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin, "utf8");
  });
}

// BOM tolerado (alguns setups do console o acrescentam) + aparo de espaços
// nas bordas: token/Base64 não têm espaço relevante nas pontas.
function cleanOutput(text: string): string {
  return text.replace(/^\uFEFF/, "").trim();
}

export async function saveSecret(homeDir: string, name: string, value: string): Promise<void> {
  const dir = secretsDir(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = secretFilePath(homeDir, name);
  if (process.platform === "win32") {
    const result = await runPowerShell(PS_ENCRYPT_SCRIPT, value);
    if (result.code !== 0) {
      throw new Error(
        `falha ao criptografar o segredo (DPAPI): ${cleanOutput(result.stderr) || `código ${result.code ?? "?"}`}`,
      );
    }
    const encoded = cleanOutput(result.stdout);
    if (encoded === "") {
      throw new Error("a criptografia DPAPI não devolveu conteúdo para gravar");
    }
    writeFileSync(file, encoded, "utf8");
    return;
  }
  writeFileSync(file, value, { encoding: "utf8", mode: 0o600 });
  chmodSync(file, 0o600);
}

export async function readSecret(homeDir: string, name: string): Promise<string | null> {
  const file = secretFilePath(homeDir, name);
  if (!existsSync(file)) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (process.platform === "win32") {
    const result = await runPowerShell(PS_DECRYPT_SCRIPT, raw);
    // Só confia na descriptação com exit code 0 (falha -> null graceful).
    if (result.code !== 0) return null;
    return cleanOutput(result.stdout);
  }
  return raw;
}

export async function deleteSecret(homeDir: string, name: string): Promise<boolean> {
  const file = secretFilePath(homeDir, name);
  if (!existsSync(file)) return false;
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}
