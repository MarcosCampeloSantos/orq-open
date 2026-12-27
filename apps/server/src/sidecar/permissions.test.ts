import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyDirectoryPermissions,
  applyOfficeToolPermissions,
  applyProtectedDataPermissions,
  buildOfficeToolPermissions,
  extraAllowDirsFromEnv,
} from "./permissions.js";
import { buildProtectedDataPermissions } from "./runtimeGuardrails.js";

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

test("applyProtectedDataPermissions: idempotente (re-sync não duplica) e preserva regras alheias", () => {
  const rules = buildProtectedDataPermissions("C:\\proj\\data");
  const doc: Record<string, unknown> = {
    permissions: [
      { action: "external_directory", resource: "E:\\vault", effect: "allow" },
      { action: "browser", resource: "*", effect: "deny" },
    ],
  };
  applyProtectedDataPermissions(doc, rules);
  applyProtectedDataPermissions(doc, rules); // re-sync: não acumula
  const kept = rulesOf(doc);
  assert.equal(kept.length, 2 + rules.length);
  assert.deepEqual(kept[0], { action: "external_directory", resource: "E:\\vault", effect: "allow" });
  assert.deepEqual(kept[1], { action: "browser", resource: "*", effect: "deny" });
  // Regras geradas no FIM, na ordem (a última regra que casa vence).
  assert.deepEqual(kept.slice(2), rules);
});

test("applyProtectedDataPermissions: match case-insensitive remove as geradas velhas", () => {
  const doc: Record<string, unknown> = {};
  applyProtectedDataPermissions(doc, buildProtectedDataPermissions("D:\\Proj\\data"));
  applyProtectedDataPermissions(doc, buildProtectedDataPermissions("d:\\proj\\data"));
  const kept = rulesOf(doc);
  assert.equal(kept.length, buildProtectedDataPermissions("d:\\proj\\data").length);
});

test("buildOfficeToolPermissions: regra office_* allow (pré-aprova as tools MCP)", () => {
  assert.deepEqual(buildOfficeToolPermissions(), [
    { action: "office_*", resource: "*", effect: "allow" },
  ]);
});

test("applyOfficeToolPermissions: reinsere no fim, idempotente, preserva alheias", () => {
  const doc: Record<string, unknown> = {
    permissions: [
      { action: "external_directory", resource: "E:\\vault", effect: "allow" },
      { action: "browser", resource: "*", effect: "deny" },
    ],
  };
  applyOfficeToolPermissions(doc);
  applyOfficeToolPermissions(doc); // re-sync: não acumula
  const kept = rulesOf(doc);
  assert.equal(kept.length, 3);
  assert.deepEqual(kept[0], { action: "external_directory", resource: "E:\\vault", effect: "allow" });
  assert.deepEqual(kept[1], { action: "browser", resource: "*", effect: "deny" });
  // Regra office no FIM (a última regra que casa vence).
  assert.deepEqual(kept[2], { action: "office_*", resource: "*", effect: "allow" });
});

test("applyOfficeToolPermissions: remove família office_ antiga (substitui)", () => {
  const doc: Record<string, unknown> = {
    permissions: [
      { action: "office_legado", resource: "x", effect: "allow" },
      { action: "bash", resource: "*", effect: "ask" },
    ],
  };
  applyOfficeToolPermissions(doc);
  assert.deepEqual(rulesOf(doc), [
    { action: "bash", resource: "*", effect: "ask" },
    { action: "office_*", resource: "*", effect: "allow" },
  ]);
});
