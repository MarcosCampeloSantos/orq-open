import test from "node:test";
import assert from "node:assert/strict";
import { buildOfficeGuide, formatDelegatedPrompt } from "./officeGuide.js";

// Guia de fluxo da equipe (injetado no system de TODOS os agentes via
// sidecar/configGenerator.syncAgentsSection). Regra de ouro: linguagem 100%
// humana — nenhum termo interno (motor, side-car, provider, JSON-RPC, SQLite).

test("buildOfficeGuide: cabeçalho + as 4 tools + regra do 'origem'", () => {
  const guide = buildOfficeGuide();
  assert.ok(guide.startsWith("## Guia de fluxo da equipe"));
  for (const tool of ["listar_agentes", "delegar", "pedir_aprovacao", "listar_demandas"]) {
    assert.ok(guide.includes(tool), `guia cita '${tool}'`);
  }
  // Regras de uso: origem = próprio id; encerrou o turno após pedir aprovação.
  assert.ok(guide.includes("origem"));
  assert.ok(guide.includes("ENCERRE"));
  // Delegação tem caminho de volta documentado: o resultado volta ao origem
  // (nova mensagem no chat) e o guia manda encerrar o turno após delegar.
  assert.ok(guide.includes("resultado volta"));
  // Sem termo interno (case-insensitive).
  const lower = guide.toLowerCase();
  for (const forbidden of ["motor", "side-car", "provider", "json-rpc", "sqlite", "scheduler"]) {
    assert.ok(!lower.includes(forbidden), `guia não cita '${forbidden}'`);
  }
});

test("formatDelegatedPrompt: contexto de origem + mensagem do delegante", () => {
  assert.equal(
    formatDelegatedPrompt("Tech Lead", "Revise o PR 42"),
    "Mensagem delegada por Tech Lead:\n\nRevise o PR 42",
  );
});
