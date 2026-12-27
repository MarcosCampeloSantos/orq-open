import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GLOBAL_AGENT_RULES_MAX_LENGTH,
  type EnsureVaultResult,
  type VaultInspection,
} from "@orq-open/shared";

// Serviço da memória persistente do orq-open (cofre Obsidian):
// - validateVaultPath: validação defensiva do caminho escolhido pelo usuário;
// - inspectVault: pré-visualização 100% PASSIVA (fs.stat/fs.access — nunca
//   cria/apaga arquivo, para não disparar watchers do Obsidian/Git);
// - ensureVaultStructure: bootstrap idempotente da estrutura padrão (só cria o
//   que falta; nunca sobrescreve arquivo existente; UTF-8 sem BOM);
// - composeAgentSystemPrompt: composição pura do system efetivo do agente
//   (regras gerais do operador + prompt próprio, sem tocar o SQLite).
//
// apps/server/{src|dist}/services -> raiz do projeto (mesma convenção de
// db/index.ts; mantido local para o serviço ser testável sem abrir o SQLite).
const here = dirname(fileURLToPath(import.meta.url));
export const projectRoot = resolve(here, "..", "..", "..", "..");

export type VaultValidationOptions = {
  // Aceita criar a pasta quando o diretório pai existe (default: true).
  createIfMissing?: boolean;
  // Teste real de escrita (criar + apagar arquivo temporário). Usado SOMENTE
  // no PUT/ensure — nunca em GET/inspect (regra de I/O passivo).
  verifyWrite?: boolean;
};

export type VaultValidation =
  | { ok: true; path: string; exists: boolean }
  | { ok: false; error: string };

// Estrutura padrão do cofre (inspeção + bootstrap).
const STANDARD_DIRECTORIES = ["global", "projetos", "referencias", "arquivo"] as const;
const STANDARD_ITEMS: { name: string; kind: "file" | "directory" }[] = [
  { name: "indice.md", kind: "file" },
  { name: "global/", kind: "directory" },
  { name: "projetos/", kind: "directory" },
  { name: "referencias/", kind: "directory" },
  { name: "arquivo/", kind: "directory" },
  { name: "global/preferencias.md", kind: "file" },
  { name: "global/ambiente.md", kind: "file" },
  { name: "global/decisoes.md", kind: "file" },
];

// Comparação de caminhos ignorando caixa e separador no Windows.
function samePath(a: string, b: string): boolean {
  const norm = (p: string) =>
    process.platform === "win32" ? p.toLowerCase().replace(/\//g, "\\") : p;
  return norm(a) === norm(b);
}

function isDriveRoot(p: string): boolean {
  return /^[A-Za-z]:[\\/]?$/.test(p) || p === "/" || p === "\\";
}

// Pastas críticas do SO que nunca podem virar cofre (comparação exata).
const CRITICAL_PATHS = [
  "C:\\Windows",
  "C:\\Program Files",
  "C:\\Program Files (x86)",
  "C:\\ProgramData",
];

// Teste real de escrita: cria e apaga um arquivo temporário de verificação.
// Só é chamado com verifyWrite === true (PUT/ensure).
function writeTest(resolvedPath: string): string | null {
  const tmpPath = join(resolvedPath, `.orq-write-check-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, "orq-open: verificação de escrita do cofre\n", "utf8");
    unlinkSync(tmpPath);
    return null;
  } catch (error) {
    return `sem permissão de escrita no cofre: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// Valida o caminho do cofre escolhido pelo usuário.
// Regras: absoluto, não vazio, não é raiz de disco/pasta crítica do SO/home
// direta/raiz direta do repositório. Aceita <raiz-do-projeto>/data/memory.
// Com verifyWrite === true executa o teste real de escrita (cria a pasta se
// for o caso); com verifyWrite === false é 100% passivo.
export function validateVaultPath(rawPath: string, options: VaultValidationOptions = {}): VaultValidation {
  const { createIfMissing = true, verifyWrite = false } = options;
  const trimmed = rawPath.trim();
  if (trimmed === "") return { ok: false, error: "caminho do cofre vazio" };
  if (!isAbsolute(trimmed)) {
    return { ok: false, error: `caminho deve ser absoluto: ${trimmed}` };
  }
  const resolved = resolve(trimmed);

  if (isDriveRoot(resolved)) {
    return { ok: false, error: `raiz de disco não pode ser o cofre: ${resolved}` };
  }
  for (const critical of CRITICAL_PATHS) {
    if (samePath(resolved, critical)) {
      return { ok: false, error: `pasta crítica do sistema não pode ser o cofre: ${critical}` };
    }
  }
  if (samePath(resolved, homedir())) {
    return { ok: false, error: "o diretório home do usuário não pode ser o cofre" };
  }
  if (samePath(resolved, projectRoot)) {
    return {
      ok: false,
      error: `a raiz do repositório não pode ser o cofre (use ${join(projectRoot, "data", "memory")} ou outra pasta)`,
    };
  }

  let exists = false;
  try {
    const stat = statSync(resolved);
    if (!stat.isDirectory()) {
      return { ok: false, error: `o caminho existe mas não é uma pasta: ${resolved}` };
    }
    exists = true;
  } catch {
    exists = false;
  }

  if (!exists) {
    if (!createIfMissing) {
      return { ok: false, error: `a pasta não existe e a criação está desabilitada: ${resolved}` };
    }
    let parentExists = false;
    try {
      parentExists = statSync(dirname(resolved)).isDirectory();
    } catch {
      parentExists = false;
    }
    if (!parentExists) {
      return { ok: false, error: `o diretório pai não existe: ${dirname(resolved)}` };
    }
    if (verifyWrite) {
      try {
        mkdirSync(resolved, { recursive: true });
      } catch (error) {
        return {
          ok: false,
          error: `falha ao criar a pasta do cofre: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      exists = true;
    }
  }

  if (verifyWrite) {
    const writeError = writeTest(resolved);
    if (writeError) return { ok: false, error: writeError };
  }

  return { ok: true, path: resolved, exists };
}

// Inspeção passiva do cofre (pré-visualização da UI): validade, existência,
// permissão de escrita (fs.access), willCreate e presença de cada item padrão.
// ZERO escrita em disco — nunca criar/apagar arquivo temporário aqui.
export function inspectVault(rawPath: string): VaultInspection {
  const trimmed = rawPath.trim();
  const validation = validateVaultPath(trimmed, { createIfMissing: true, verifyWrite: false });
  if (!validation.ok) {
    return {
      path: trimmed,
      valid: false,
      error: validation.error,
      exists: false,
      writable: false,
      willCreate: false,
      parentExists: false,
      items: [],
    };
  }

  const resolved = validation.path;
  let exists = validation.exists;
  let isDirectory = exists;
  if (exists) {
    try {
      isDirectory = statSync(resolved).isDirectory();
    } catch {
      exists = false;
      isDirectory = false;
    }
  }

  let parentExists = false;
  try {
    parentExists = statSync(dirname(resolved)).isDirectory();
  } catch {
    parentExists = false;
  }

  let writable = false;
  if (exists && isDirectory) {
    try {
      accessSync(resolved, constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
  }

  const items = STANDARD_ITEMS.map((item) => {
    const rel = item.name.replace(/[\\/]$/, "");
    let present = false;
    if (exists && isDirectory) {
      try {
        statSync(join(resolved, rel));
        present = true;
      } catch {
        present = false;
      }
    }
    return { name: item.name, kind: item.kind, present };
  });

  return {
    path: resolved,
    valid: true,
    error: null,
    exists,
    writable,
    willCreate: !exists,
    parentExists,
    items,
  };
}

// Data atual (AAAA-MM-DD) para o frontmatter das notas geradas.
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function templateIndice(date: string): string {
  return `---
atualizado: ${date}
status: ativo
---

# Índice

Regra: ler apenas este índice primeiro; abrir somente a nota do tema atual (nunca seguir links em cascata).

## Global
- [[global/preferencias|preferencias]] — estilo de resposta, convenções e preferências gerais
- [[global/ambiente|ambiente]] — sistema, ferramentas e paths fixos
- [[global/decisoes|decisoes]] — decisões globais datadas

## Projetos
- *(nenhum projeto registrado ainda)*

## Referências
- *(nenhuma referência registrada ainda)*
`;
}

function templatePreferencias(date: string): string {
  return `---
atualizado: ${date}
status: ativo
---

# Preferências

- *(idioma, estilo de resposta, padrões de código e revisão)*
`;
}

function templateAmbiente(date: string): string {
  return `---
atualizado: ${date}
status: ativo
---

# Ambiente

- Sistema/shell: *(preencher)*
- Ferramentas principais: *(preencher)*
`;
}

function templateDecisoes(date: string): string {
  return `---
atualizado: ${date}
status: ativo
---

# Decisões globais

Formato: \`AAAA-MM-DD | tópico: decisão — motivo curto\`
`;
}

// Bootstrap idempotente da estrutura padrão do cofre: cria SOMENTE o que
// falta (pastas + 4 notas com frontmatter atualizado/status), nunca
// sobrescreve arquivo existente. Grava em UTF-8 sem BOM (writeFileSync "utf8").
export function ensureVaultStructure(vaultPath: string): EnsureVaultResult {
  const date = today();
  mkdirSync(vaultPath, { recursive: true });

  const created: string[] = [];
  const preserved: string[] = [];

  for (const dir of STANDARD_DIRECTORIES) {
    const target = join(vaultPath, dir);
    if (existsSync(target)) {
      preserved.push(`${dir}/`);
    } else {
      mkdirSync(target);
      created.push(`${dir}/`);
    }
  }

  const files: { rel: string; content: string }[] = [
    { rel: "indice.md", content: templateIndice(date) },
    { rel: "global/preferencias.md", content: templatePreferencias(date) },
    { rel: "global/ambiente.md", content: templateAmbiente(date) },
    { rel: "global/decisoes.md", content: templateDecisoes(date) },
  ];
  for (const file of files) {
    const target = join(vaultPath, file.rel);
    if (existsSync(target)) {
      preserved.push(file.rel);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content, "utf8");
      created.push(file.rel);
    }
  }

  return { path: vaultPath, created, preserved };
}

// Composição PURA do system efetivo do agente: regras gerais do operador são
// anexadas ao prompt próprio (o systemPrompt no SQLite nunca é alterado).
// Sem regras (vazio/branches só com espaços) -> prompt intacto.
//
// runtimeGuardrails (3º parâmetro, opcional, default ""): seção de guardrails
// automáticos da instância em execução (portas/dataDir derivados em runtime —
// sidecar/runtimeGuardrails.ts). teamGuide (4º parâmetro, opcional, default
// ""): guia de fluxo da equipe (services/officeGuide.ts — já traz o próprio
// cabeçalho "## Guia de fluxo da equipe"). Ordem fixa: prompt -> regras ->
// guia -> guardrails; sem os opcionais a composição é idêntica à de 2
// parâmetros (retrocompatibilidade testada).
export function composeAgentSystemPrompt(
  agentSystemPrompt: string,
  globalRules: string,
  runtimeGuardrails = "",
  teamGuide = "",
): string {
  const rules = globalRules.trim();
  const guardrails = runtimeGuardrails.trim();
  const guide = teamGuide.trim();
  let composed = agentSystemPrompt;
  if (rules !== "") {
    composed =
      `${composed}\n\n` +
      `## Regras gerais do operador\n${rules}\n\n` +
      `Essas regras valem para todos os turnos. Elas complementam e nunca sobrescrevem ` +
      `as travas estruturais do agente (restrições de leitura, gates de aprovação e ` +
      `regras de memória do projeto).`;
  }
  if (guide !== "") composed = `${composed}\n\n${guide}`;
  if (guardrails !== "") composed = `${composed}\n\n${guardrails}`;
  return composed;
}

// Validação pura do limite de caracteres das regras gerais (null = ok).
export function checkGlobalAgentRules(rules: string): string | null {
  if (rules.length > GLOBAL_AGENT_RULES_MAX_LENGTH) {
    return `regras excedem o limite de ${GLOBAL_AGENT_RULES_MAX_LENGTH} caracteres`;
  }
  return null;
}
