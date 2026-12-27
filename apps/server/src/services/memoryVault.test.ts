import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  checkGlobalAgentRules,
  composeAgentSystemPrompt,
  ensureVaultStructure,
  inspectVault,
  projectRoot,
  validateVaultPath,
} from "./memoryVault.js";

// Testes do serviço da memória persistente (cofre Obsidian). O serviço é
// autocontido (não abre o SQLite): projectRoot é calculado localmente.

// Pasta temporária isolada por teste (apagada no final via t.after).
function makeTempVault(): string {
  return mkdtempSync(join(tmpdir(), "orq-vault-test-"));
}

function readText(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

// UTF-8 sem BOM: os 3 primeiros bytes NÃO podem ser EF BB BF.
function assertNoBom(filePath: string): void {
  const buf = readFileSync(filePath);
  assert.ok(
    !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
    `BOM UTF-8 detectado em ${filePath}`,
  );
}

test("cria a estrutura padrão completa em pasta vazia (sem BOM + wikilinks)", (t) => {
  const dir = makeTempVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const result = ensureVaultStructure(dir);

  assert.equal(result.path, dir);
  assert.deepEqual(
    [...result.created].sort(),
    [
      "arquivo/",
      "global/",
      "global/preferencias.md",
      "global/ambiente.md",
      "global/decisoes.md",
      "indice.md",
      "projetos/",
      "referencias/",
    ].sort(),
  );
  assert.deepEqual(result.preserved, []);

  // Pastas padrão existem no disco.
  for (const sub of ["global", "projetos", "referencias", "arquivo"]) {
    assert.ok(existsSync(join(dir, sub)), `pasta ausente: ${sub}`);
  }

  // Todos os .md gerados: UTF-8 sem BOM + frontmatter atualizado/status.
  const mdFiles = [
    "indice.md",
    "global/preferencias.md",
    "global/ambiente.md",
    "global/decisoes.md",
  ];
  for (const rel of mdFiles) {
    const full = join(dir, rel);
    assertNoBom(full);
    const content = readText(full);
    assert.ok(content.startsWith("---\n"), `${rel} sem frontmatter`);
    assert.match(content, /atualizado: \d{4}-\d{2}-\d{2}/);
    assert.match(content, /status: ativo/);
  }

  // Wikilinks relativos no indice.md.
  const indice = readText(join(dir, "indice.md"));
  assert.ok(indice.includes("[[global/preferencias|preferencias]]"));
  assert.ok(indice.includes("[[global/ambiente|ambiente]]"));
  assert.ok(indice.includes("[[global/decisoes|decisoes]]"));
});

test("reexecução idempotente preserva conteúdo editado pelo usuário", (t) => {
  const dir = makeTempVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  ensureVaultStructure(dir);

  // Usuário edita uma nota gerada e cria arquivo próprio no cofre.
  const indicePath = join(dir, "indice.md");
  const editedIndice = "# Índice editado pelo usuário\n- conteúdo pessoal\n";
  writeFileSync(indicePath, editedIndice, "utf8");
  writeFileSync(join(dir, "minha-nota.md"), "anotação do usuário\n", "utf8");

  const second = ensureVaultStructure(dir);
  // Nada novo a criar: toda a estrutura já existe.
  assert.deepEqual(second.created, []);
  assert.ok(second.preserved.includes("indice.md"));
  assert.ok(second.preserved.includes("global/"));

  // Conteúdo do usuário intacto (nunca sobrescrever).
  assert.equal(readText(indicePath), editedIndice);
  assert.equal(readText(join(dir, "minha-nota.md")), "anotação do usuário\n");

  // Terceira execução permanece estável.
  const third = ensureVaultStructure(dir);
  assert.deepEqual(third.created, []);
});

test("inspectVault é 100% passivo (não cria nem modifica arquivos)", (t) => {
  const dir = makeTempVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Pasta existente e vazia: inspecionar não pode criar/apagar nada no disco.
  const before = readdirSync(dir);
  const empty = inspectVault(dir);
  assert.equal(empty.valid, true);
  assert.equal(empty.exists, true);
  assert.equal(empty.willCreate, false);
  assert.equal(empty.writable, true);
  assert.equal(empty.items.length, 8);
  assert.ok(empty.items.every((item) => item.present === false));
  assert.deepEqual(readdirSync(dir), before);

  // Pasta ainda inexistente (pai existe): willCreate sem criar de fato.
  const future = join(dir, "cofre-futuro");
  const planned = inspectVault(future);
  assert.equal(planned.valid, true);
  assert.equal(planned.exists, false);
  assert.equal(planned.willCreate, true);
  assert.equal(planned.writable, false);
  assert.ok(planned.items.every((item) => item.present === false));
  // Passividade: a inspeção NÃO criou a pasta.
  assert.equal(existsSync(future), false);

  // Estrutura completa: tudo presente + gravável; inspeção não altera nada.
  ensureVaultStructure(dir);
  const snapshotBefore = readdirSync(dir);
  const full = inspectVault(dir);
  assert.equal(full.exists, true);
  assert.equal(full.writable, true);
  assert.equal(full.willCreate, false);
  assert.ok(full.items.every((item) => item.present === true));
  assert.deepEqual(readdirSync(dir), snapshotBefore);

  // Path inválido: relatório de erro sem tocar o disco.
  const invalid = inspectVault("caminho/relativo");
  assert.equal(invalid.valid, false);
  assert.ok(invalid.error !== null && invalid.error.length > 0);
  assert.deepEqual(invalid.items, []);
});

test("validateVaultPath rejeita caminhos perigosos e aceita data/memory", () => {
  // Vazio (só espaços).
  const empty = validateVaultPath("   ");
  assert.equal(empty.ok, false);

  // Relativo.
  const relative = validateVaultPath("data/memory");
  assert.equal(relative.ok, false);
  if (!relative.ok) assert.match(relative.error, /absoluto/);

  // Raiz de disco.
  const driveRoot = validateVaultPath("C:\\");
  assert.equal(driveRoot.ok, false);
  if (!driveRoot.ok) assert.match(driveRoot.error, /raiz de disco/);

  // Pasta crítica do SO.
  const windows = validateVaultPath("C:\\Windows");
  assert.equal(windows.ok, false);
  if (!windows.ok) assert.match(windows.error, /crítica/);

  // Home direta do usuário.
  const home = validateVaultPath(homedir());
  assert.equal(home.ok, false);

  // Raiz direta do repositório (onde ficam .git e apps/).
  const repoRoot = validateVaultPath(projectRoot);
  assert.equal(repoRoot.ok, false);
  if (!repoRoot.ok) assert.match(repoRoot.error, /raiz do repositório/);

  // Pasta portátil padrão é aceita (sem verifyWrite: zero escrita em disco).
  const portable = join(projectRoot, "data", "memory");
  const accepted = validateVaultPath(portable);
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.path, resolve(portable));
});

test("limite de 4000 caracteres e composeAgentSystemPrompt", () => {
  // Limite rígido das regras gerais.
  assert.equal(checkGlobalAgentRules(""), null);
  assert.equal(checkGlobalAgentRules("x".repeat(4000)), null);
  const overflow = checkGlobalAgentRules("x".repeat(4001));
  assert.ok(overflow !== null);
  assert.match(overflow, /4000/);

  // Sem regras: prompt original intacto (inclusive só espaços/branches).
  const base = "Você é o agente X.\nRestrições de leitura: apenas data/.";
  assert.equal(composeAgentSystemPrompt(base, ""), base);
  assert.equal(composeAgentSystemPrompt(base, "  \n  "), base);

  // Com regras: anexa seção clara sem alterar o texto original.
  const composed = composeAgentSystemPrompt(base, "- Responda em PT-BR");
  assert.ok(composed.startsWith(base));
  assert.ok(composed.includes("## Regras gerais do operador"));
  assert.ok(composed.includes("- Responda em PT-BR"));
  assert.ok(composed.includes("nunca sobrescreve"));
  assert.ok(composed.includes("travas estruturais"));
});

test("composeAgentSystemPrompt: guardrails de runtime (3º parâmetro) vêm depois das regras gerais", () => {
  const base = "Você é o agente X.";
  // Default "": composição idêntica à de 2 parâmetros (retrocompatibilidade).
  assert.equal(
    composeAgentSystemPrompt(base, "- Regra A"),
    composeAgentSystemPrompt(base, "- Regra A", ""),
  );
  // Sem regras gerais + guardrails: prompt + guardrails (sem seção vazia).
  assert.equal(composeAgentSystemPrompt(base, "", "## Guardrails"), `${base}\n\n## Guardrails`);
  // Com as duas seções: guardrails DEPOIS das regras gerais.
  const composed = composeAgentSystemPrompt(base, "- Regra A", "## Guardrails");
  assert.ok(composed.startsWith(base));
  assert.ok(composed.includes("## Regras gerais do operador"));
  assert.ok(composed.indexOf("- Regra A") < composed.indexOf("## Guardrails"));
});

test("composeAgentSystemPrompt: guia da equipe (4º parâmetro) entre regras e guardrails", () => {
  const base = "Você é o agente X.";
  // Default "": composição idêntica à de 3 parâmetros (retrocompatibilidade).
  assert.equal(
    composeAgentSystemPrompt(base, "- Regra A", "## Guardrails"),
    composeAgentSystemPrompt(base, "- Regra A", "## Guardrails", ""),
  );
  // Ordem fixa: prompt -> regras -> guia -> guardrails.
  const composed = composeAgentSystemPrompt(
    base,
    "- Regra A",
    "## Guardrails",
    "## Guia de fluxo da equipe",
  );
  assert.ok(composed.startsWith(base));
  assert.ok(composed.indexOf("- Regra A") < composed.indexOf("## Guia de fluxo da equipe"));
  assert.ok(composed.indexOf("## Guia de fluxo da equipe") < composed.indexOf("## Guardrails"));
  // Só guia (sem regras/guardrails): prompt + guia, sem seções vazias.
  assert.equal(composeAgentSystemPrompt(base, "", "", "## Guia"), `${base}\n\n## Guia`);
});
