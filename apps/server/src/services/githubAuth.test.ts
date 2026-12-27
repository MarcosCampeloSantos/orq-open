import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountsError,
  extractDeviceCode,
  extractVerificationUrl,
  findGithubCli,
  gitCredentialHelperPath,
  gitconfigPath,
  isGithubCliInstalled,
  parseScopesHeader,
  sanitizeErrorText,
  sanitizeGitUserName,
  writeGitCredentialHelper,
  writeIsolatedGitconfig,
} from "./githubAuth.js";

// Testes do conector GitHub — somente funções puras / com homeDir explícito
// (temp folder apagada no finally). NADA aqui toca a rede, o cofre DPAPI real
// ou o SQLite da aplicação. Formatos do device flow confirmados empiricamente
// com gh v2.108.0 + leitura do fonte cli/cli (internal/authflow, pkg/browser).

// ------------------------------------------------------- device flow (gh) ----

test("extractDeviceCode extrai o código do output real do gh", () => {
  // Formato confirmado (gh v2.108.0, --clipboard=false): o código vem no
  // stderr com o prefixo "! First copy your one-time code: XXXX-XXXX".
  const stderr = [
    "! First copy your one-time code: D11C-8BB8",
    "- Press Enter to open github.com in your browser... ",
  ].join("\n");
  assert.equal(extractDeviceCode(stderr), "D11C-8BB8");
  // ANSI no meio do código (terminal colorido) é removido antes do match.
  const ansi = "\x1b[1m! First copy your one-time code: \x1b[0m\x1b[1mAB12-CD34\x1b[0m";
  assert.equal(extractDeviceCode(ansi), "AB12-CD34");
  assert.equal(extractDeviceCode("nenhum código aqui"), null);
  assert.equal(extractDeviceCode(""), null);
});

test("extractVerificationUrl extrai a URL de login do device flow", () => {
  const stderr = "Open this URL to continue in your web browser: https://github.com/login/device";
  assert.equal(extractVerificationUrl(stderr), "https://github.com/login/device");
  // Pontuação ao redor não vaza para o capture.
  assert.equal(
    extractVerificationUrl("(veja https://github.com/login/device)"),
    "https://github.com/login/device",
  );
  assert.equal(extractVerificationUrl("sem url"), null);
});

// ------------------------------------------------------------- x-oauth-scopes --

test("parseScopesHeader interpreta x-oauth-scopes (presente => classic)", () => {
  assert.deepEqual(parseScopesHeader("repo, read:org, gist"), ["repo", "read:org", "gist"]);
  assert.deepEqual(parseScopesHeader("repo,"), ["repo"]); // vírgula sobrando
  assert.deepEqual(parseScopesHeader(""), []);
  // Header ausente => fine-grained (o chamador deriva tokenType de null vs lista).
  assert.deepEqual(parseScopesHeader(null), []);
});

// ------------------------------------------------------------- sanitização ----

test("sanitizeErrorText remove ANSI, redige segredos, colapsa e limita 300", () => {
  assert.equal(sanitizeErrorText("\x1b[31mfalha\x1b[0m"), "falha");
  assert.equal(
    sanitizeErrorText("erro com token ghp_1234567890abcdef aqui"),
    "erro com token ghp_[redigido] aqui",
  );
  assert.equal(
    sanitizeErrorText("  quebrou\n\nem   várias   linhas\t "),
    "quebrou em várias linhas",
  );
  assert.equal(sanitizeErrorText("a".repeat(400)).length, 300);
});

test("sanitizeGitUserName colapsa controles/espaços e limita 100 chars", () => {
  assert.equal(sanitizeGitUserName("Marco  Silva\n"), "Marco Silva");
  assert.equal(sanitizeGitUserName("a\u0000b\u001Fc"), "a b c");
  assert.equal(sanitizeGitUserName("x".repeat(150)).length, 100);
  assert.equal(sanitizeGitUserName("   "), "");
});

// ------------------------------------------------------ detecção do gh (PATH) --

test("findGithubCli/isGithubCliInstalled respeitam o PATH", () => {
  const originalPath = process.env.PATH;
  const fakeDir = mkdtempSync(join(tmpdir(), "orq-ghfake-"));
  const emptyDir = mkdtempSync(join(tmpdir(), "orq-ghempty-"));
  try {
    writeFileSync(join(fakeDir, "gh.exe"), "", "utf8");
    process.env.PATH = fakeDir;
    assert.equal(findGithubCli(), join(fakeDir, "gh.exe"));
    assert.equal(isGithubCliInstalled(), true);
    process.env.PATH = emptyDir;
    assert.equal(findGithubCli(), null);
    assert.equal(isGithubCliInstalled(), false);
  } finally {
    process.env.PATH = originalPath;
    rmSync(fakeDir, { recursive: true, force: true });
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

// ------------------------------------------- git-cred-github.cjs (execução real) --

test("git-cred-github.cjs responde só get+https+github.com com GH_TOKEN no env", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-gitcred-"));
  try {
    writeGitCredentialHelper(homeDir);
    const script = gitCredentialHelperPath(homeDir);
    assert.ok(existsSync(script));
    // O script NUNCA contém token: lê GH_TOKEN do ambiente (injetado pelo
    // motor a partir do cofre DPAPI).
    const source = readFileSync(script, "utf8");
    assert.ok(source.includes("process.env.GH_TOKEN"));
    assert.ok(!source.includes("ghp_token_fake_123"));

    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    delete baseEnv.GH_TOKEN;
    delete baseEnv.GITHUB_TOKEN;
    const run = (args: string[], input: string, env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [script, ...args], {
        input,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });

    // get + protocol=https + host=github.com + GH_TOKEN => par git-credential.
    const ok = run(["get"], "protocol=https\nhost=github.com\n\n", {
      ...baseEnv,
      GH_TOKEN: "ghp_token_fake_123",
    });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, "username=x-access-token\npassword=ghp_token_fake_123\n");

    // Sem GH_TOKEN => silêncio total (exit 0; GIT_TERMINAL_PROMPT=0 no motor
    // impede prompt — a operação git falha sem vazar nada).
    const semToken = run(["get"], "protocol=https\nhost=github.com\n\n", baseEnv);
    assert.equal(semToken.status, 0);
    assert.equal(semToken.stdout, "");

    // Outro host => silêncio (o helper só fala com github.com).
    const outroHost = run(["get"], "protocol=https\nhost=gitlab.com\n\n", {
      ...baseEnv,
      GH_TOKEN: "ghp_token_fake_123",
    });
    assert.equal(outroHost.status, 0);
    assert.equal(outroHost.stdout, "");

    // Protocolo não-https => silêncio.
    const http = run(["get"], "protocol=http\nhost=github.com\n\n", {
      ...baseEnv,
      GH_TOKEN: "ghp_token_fake_123",
    });
    assert.equal(http.status, 0);
    assert.equal(http.stdout, "");

    // store/erase => silencioso, sempre exit 0 (git pode chamá-los a qualquer
    // momento; responder aqui seria vazamento de credencial).
    for (const cmd of ["store", "erase"]) {
      const r = run([cmd], "protocol=https\nhost=github.com\npassword=x\n\n", {
        ...baseEnv,
        GH_TOKEN: "ghp_token_fake_123",
      });
      assert.equal(r.status, 0, `${cmd} deve sair 0`);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, "");
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------- .gitconfig isolado do motor --

test("writeIsolatedGitconfig: helper isolado citado + [user] noreply", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-gitconfig-"));
  try {
    writeIsolatedGitconfig(homeDir, {
      username: "marco",
      displayName: "Marco Silva",
      userId: 12345,
    });
    const file = gitconfigPath(homeDir);
    assert.ok(existsSync(file));
    const content = readFileSync(file, "utf8");
    const lines = content.split("\n");

    // helper literal vazio PRIMEIRO em [credential]: zera helper funcional de
    // escopo sistema (testado empiricamente com git 2.47.1).
    assert.equal(lines[0], "[credential]");
    assert.equal(lines[1], "\thelper =");
    // seção literal por host + helper vazio primeiro nela também.
    const credIdx = lines.indexOf('[credential "https://github.com"]');
    assert.ok(credIdx > 0);
    assert.equal(lines[credIdx + 1], "\thelper =");
    const helperLine = lines[credIdx + 2];
    assert.ok(helperLine, "linha do helper presente");
    assert.ok(helperLine.startsWith('\thelper = "!'));
    assert.ok(content.includes("\tuseHttpPath = false"));

    // Valor do helper: aspas citadas com internas escapadas (!\"node\" \"script\")
    // e caminhos SEMPRE com barras / (funcionam no sh do Git for Windows).
    const nodeFwd = process.execPath.replace(/\\/g, "/");
    const scriptFwd = gitCredentialHelperPath(homeDir).replace(/\\/g, "/");
    const expectedHelper = `!\\"${nodeFwd}\\" \\"${scriptFwd}\\"`;
    assert.ok(
      helperLine.includes(`helper = "${expectedHelper}"`),
      `formato do helper: ${helperLine}`,
    );

    // [user] com display name e e-mail noreply com id.
    assert.ok(content.includes("[user]"));
    assert.ok(content.includes("\tname = Marco Silva"));
    assert.ok(content.includes("\temail = 12345+marco@users.noreply.github.com"));
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("writeIsolatedGitconfig: fallbacks de nome/e-mail e remoção em desconectar", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-gitconfig-"));
  try {
    // Sem displayName => name = username; sem userId => e-mail sem prefixo.
    writeIsolatedGitconfig(homeDir, { username: "marco", displayName: null, userId: null });
    let content = readFileSync(gitconfigPath(homeDir), "utf8");
    assert.ok(content.includes("\tname = marco"));
    assert.ok(content.includes("\temail = marco@users.noreply.github.com"));

    // Desconectar (user=null): remove [user] mas MANTÉM o isolamento de
    // credencial (helper vazio + helper custom + useHttpPath).
    writeIsolatedGitconfig(homeDir, null);
    content = readFileSync(gitconfigPath(homeDir), "utf8");
    assert.ok(!content.includes("[user]"));
    assert.ok(content.includes("[credential]"));
    assert.ok(content.includes('[credential "https://github.com"]'));
    assert.ok(content.includes("\tuseHttpPath = false"));
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- erro ----

test("AccountsError carrega o status HTTP mapeado pela rota", () => {
  const err = new AccountsError("aguarde os turnos", 409);
  assert.ok(err instanceof Error);
  assert.equal(err.name, "AccountsError");
  assert.equal(err.httpStatus, 409);
  assert.equal(err.message, "aguarde os turnos");
});
