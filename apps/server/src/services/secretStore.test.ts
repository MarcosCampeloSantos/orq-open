import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GITHUB_SECRET_NAME,
  deleteSecret,
  readSecret,
  saveSecret,
  secretsDir,
} from "./secretStore.js";

// Cofre de segredos: round-trip REAL (DPAPI CurrentUser via powershell.exe em
// win32; arquivo 0o600 em outras plataformas) em pasta temporária apagada no
// finally. O arquivo .dpapi nunca contém texto puro.

function secretFile(homeDir: string): string {
  return join(secretsDir(homeDir), `${GITHUB_SECRET_NAME}.dpapi`);
}

test("saveSecret/readSecret: round-trip real com caracteres especiais UTF-8", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-secrets-"));
  try {
    const value = "ghp_café-çáéíóú__中文-🔒-Ünïcodé";
    await saveSecret(homeDir, GITHUB_SECRET_NAME, value);
    assert.ok(existsSync(secretFile(homeDir)), "arquivo do segredo criado");
    const raw = readFileSync(secretFile(homeDir), "utf8");
    if (process.platform === "win32") {
      // No Windows o arquivo é Base64 do blob DPAPI — o texto puro NUNCA
      // aparece (o padrão base64 nem tem underscore, logo "ghp_" é impossível).
      assert.ok(!raw.includes("ghp_"), "texto puro não pode aparecer no arquivo");
      assert.match(raw, /^[A-Za-z0-9+/=]+$/, "conteúdo é Base64 válido");
    }
    assert.equal(await readSecret(homeDir, GITHUB_SECRET_NAME), value);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("saveSecret sobrescreve o segredo anterior", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-secrets-"));
  try {
    await saveSecret(homeDir, GITHUB_SECRET_NAME, "primeiro-valor");
    await saveSecret(homeDir, GITHUB_SECRET_NAME, "segundo-token");
    assert.equal(await readSecret(homeDir, GITHUB_SECRET_NAME), "segundo-token");
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("readSecret/deleteSecret: ausentes devolvem null/false sem lançar", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-secrets-"));
  try {
    assert.equal(await readSecret(homeDir, GITHUB_SECRET_NAME), null);
    assert.equal(await deleteSecret(homeDir, GITHUB_SECRET_NAME), false);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("readSecret: arquivo corrompido devolve null (graceful, nunca lança)", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-secrets-"));
  try {
    mkdirSync(secretsDir(homeDir), { recursive: true });
    // Base64 inválido (o powershell sai 1 na decodificação).
    writeFileSync(secretFile(homeDir), "não-é-base64!!!", "utf8");
    assert.equal(await readSecret(homeDir, GITHUB_SECRET_NAME), null);
    // Base64 válido mas sem ser blob DPAPI (Unprotect falha => exit 1 => null).
    writeFileSync(
      secretFile(homeDir),
      Buffer.from("lixo que não é um blob DPAPI", "utf8").toString("base64"),
      "utf8",
    );
    assert.equal(await readSecret(homeDir, GITHUB_SECRET_NAME), null);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("deleteSecret apaga o arquivo e é idempotente", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "orq-secrets-"));
  try {
    await saveSecret(homeDir, GITHUB_SECRET_NAME, "token-para-apagar");
    assert.equal(await deleteSecret(homeDir, GITHUB_SECRET_NAME), true);
    assert.ok(!existsSync(secretFile(homeDir)), "arquivo removido");
    assert.equal(await deleteSecret(homeDir, GITHUB_SECRET_NAME), false);
    assert.equal(await readSecret(homeDir, GITHUB_SECRET_NAME), null);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
