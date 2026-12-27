import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildProtectedDataPermissions,
  buildRuntimeGuardrails,
  extractLocalProviderPorts,
  type RuntimeGuardrailContext,
} from "./runtimeGuardrails.js";

// Camada pura: ctx sintético com portas/paths que NÃO são os do projeto real
// (3100/4097/5173/8080, marcas de provider, path pessoal) — assim os testes
// provam que o texto gerado deriva TUDO do runtime, sem literais fixos.
const baseCtx: RuntimeGuardrailContext = {
  appRoot: "C:\\Projetos\\app-x",
  dataDir: "C:\\Projetos\\app-x\\data",
  apiPort: 4100,
  sidecarPort: 4200,
  webDevPort: 4300,
  localProviderPorts: [],
};

test("extractLocalProviderPorts: local com porta explícita entra; cloud/sem porta/inválida ficam fora", () => {
  const doc = {
    providers: {
      "local-a": { settings: { baseURL: "http://127.0.0.1:8081/v1" } },
      "local-b": { settings: { baseURL: "http://localhost:9999/" } },
      "cloud-x": { settings: { baseURL: "https://api.exemplo.com/v1" } },
      "sem-porta": { settings: { baseURL: "http://127.0.0.1/v1" } },
      "url-invalida": { settings: { baseURL: "://nonsense" } },
      "sem-settings": {},
    },
  };
  assert.deepEqual(extractLocalProviderPorts(doc), [
    { id: "local-a", port: 8081 },
    { id: "local-b", port: 9999 },
  ]);
});

test("extractLocalProviderPorts: doc null ou sem providers -> lista vazia", () => {
  assert.deepEqual(extractLocalProviderPorts(null), []);
  assert.deepEqual(extractLocalProviderPorts({}), []);
});

test("buildRuntimeGuardrails: deriva portas/paths do ctx e não embute literais do projeto real", () => {
  const text = buildRuntimeGuardrails({
    ...baseCtx,
    localProviderPorts: [{ id: "gpu-local", port: 4400 }],
  });
  // Valores do ctx presentes.
  assert.ok(text.includes(baseCtx.appRoot));
  assert.ok(text.includes(baseCtx.dataDir));
  assert.ok(text.includes("4100"));
  assert.ok(text.includes("4200"));
  assert.ok(text.includes("4300"));
  assert.ok(text.includes("4400"));
  assert.ok(text.includes("gpu-local"));
  // Exceções que nunca são bloqueadas.
  assert.ok(text.includes(join(baseCtx.dataDir, "memory")));
  assert.ok(text.includes(join(baseCtx.dataDir, "opencode-home", "workspace")));
  // Nenhum literal de porta/marca/path pessoal do projeto real no texto.
  for (const forbidden of ["3100", "4097", "5173", "8080", "basalt", "qwen4", "C:\\Users\\marco"]) {
    assert.ok(!text.includes(forbidden), `texto gerado não deve conter "${forbidden}"`);
  }
});

test("buildRuntimeGuardrails: produção (webDevPort null) omite a linha do Vite", () => {
  const text = buildRuntimeGuardrails({ ...baseCtx, webDevPort: null });
  assert.ok(!text.includes("web dev"));
  assert.ok(text.includes("4100"));
  assert.ok(text.includes("4200"));
});

test("buildRuntimeGuardrails: sem provedores locais omite a linha; sem portas -> nenhuma detectada", () => {
  const text = buildRuntimeGuardrails(baseCtx);
  assert.ok(!text.includes("provedores locais"));
  assert.ok(text.includes("4100, 4200, 4300"));
  const vazio = buildRuntimeGuardrails({
    ...baseCtx,
    apiPort: null,
    sidecarPort: null,
    webDevPort: null,
  });
  assert.ok(vazio.includes("(nenhuma detectada)"));
});

test("buildProtectedDataPermissions: denies primeiro, exceções simétricas depois", () => {
  const dataDir = "C:\\Projetos\\app-x\\data";
  const rules = buildProtectedDataPermissions(dataDir);
  const dataGlob = join(dataDir, "**");
  const memoryGlob = join(dataDir, "memory", "**");
  const workspaceGlob = join(dataDir, "opencode-home", "workspace", "**");
  const workspaceExato = join(dataDir, "opencode-home", "workspace");

  // Deny edit/read/shell sob dataDir.
  for (const action of ["edit", "read", "shell"]) {
    assert.ok(
      rules.some((r) => r.action === action && r.resource === dataGlob && r.effect === "deny"),
      `deny ${action} ausente`,
    );
  }
  // Toda exceção vem depois de todo deny (a última regra que casa vence).
  const lastDeny = Math.max(...rules.flatMap((r, i) => (r.effect === "deny" ? [i] : [])));
  for (const [i, r] of rules.entries()) {
    if (r.effect === "allow") {
      assert.ok(i > lastDeny, `allow ${r.action} ${r.resource} antes do último deny`);
    }
  }
  // Exceções simétricas (edit/read/shell) para memory/** e workspace/**.
  for (const action of ["edit", "read", "shell"]) {
    assert.ok(
      rules.some((r) => r.action === action && r.resource === memoryGlob && r.effect === "allow"),
      `allow ${action} memory ausente`,
    );
    assert.ok(
      rules.some((r) => r.action === action && r.resource === workspaceGlob && r.effect === "allow"),
      `allow ${action} workspace ausente`,
    );
  }
  // Allow EXATO do workspace para shell: o cwd dos chats não tem barra final
  // e o glob "workspace\**" não casaria o diretório puro.
  assert.ok(
    rules.some((r) => r.action === "shell" && r.resource === workspaceExato && r.effect === "allow"),
    "allow exato do workspace (shell) ausente",
  );
});
