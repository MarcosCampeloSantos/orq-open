import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDirectoryPermissions, extraAllowDirsFromEnv } from "./permissions.js";

type Rule = { action: string; resource: string; effect: string };

function rulesOf(doc: Record<string, unknown>): Rule[] {
  return (doc.permissions as Rule[] | undefined) ?? [];
}

test("extraAllowDirsFromEnv: sem env retorna lista vazia", () => {
  const saved = process.env.ORQ_ALLOW_DIRS;
  delete process.env.ORQ_ALLOW_DIRS;
  try {
    assert.deepEqual(extraAllowDirsFromEnv(), []);
  } finally {
    if (saved !== undefined) process.env.ORQ_ALLOW_DIRS = saved;
  }
});

test("extraAllowDirsFromEnv: separa por ';', remove vazios e espaços", () => {
  const saved = process.env.ORQ_ALLOW_DIRS;
  process.env.ORQ_ALLOW_DIRS = " C:\\Projetos ; ;D:\\dev ;";
  try {
    assert.deepEqual(extraAllowDirsFromEnv(), ["C:\\Projetos", "D:\\dev"]);
  } finally {
    if (saved === undefined) delete process.env.ORQ_ALLOW_DIRS;
    else process.env.ORQ_ALLOW_DIRS = saved;
  }
});

test("applyDirectoryPermissions: cofre + pastas extras viram regras allow", () => {
  const doc: Record<string, unknown> = {};
  applyDirectoryPermissions(doc, "E:\\vault", ["C:\\Projetos"]);
  assert.deepEqual(rulesOf(doc), [
    { action: "external_directory", resource: "E:\\vault", effect: "allow" },
    { action: "external_directory", resource: "C:\\Projetos", effect: "allow" },
  ]);
});

test("applyDirectoryPermissions: re-sincronização substitui regras velhas (não acumula)", () => {
  const doc: Record<string, unknown> = {};
  applyDirectoryPermissions(doc, "E:\\vault-velho", ["C:\\pasta-1"]);
  applyDirectoryPermissions(doc, "E:\\vault-novo", ["C:\\pasta-2"]);
  assert.deepEqual(rulesOf(doc), [
    { action: "external_directory", resource: "E:\\vault-novo", effect: "allow" },
    { action: "external_directory", resource: "C:\\pasta-2", effect: "allow" },
  ]);
});

test("applyDirectoryPermissions: cofre null sem extras remove a chave permissions", () => {
  const doc: Record<string, unknown> = {
    permissions: [{ action: "external_directory", resource: "X", effect: "allow" }],
  };
  applyDirectoryPermissions(doc, null, []);
  assert.equal("permissions" in doc, false);
});

test("applyDirectoryPermissions: preserva regras de outras actions e deduplica", () => {
  const doc: Record<string, unknown> = {
    permissions: [{ action: "bash", resource: "*", effect: "ask" }],
  };
  applyDirectoryPermissions(doc, "C:\\mesma", ["C:\\mesma"]);
  assert.deepEqual(rulesOf(doc), [
    { action: "bash", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "C:\\mesma", effect: "allow" },
  ]);
});
