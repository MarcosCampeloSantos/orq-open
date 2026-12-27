// Permissões de diretório do motor (contrato v2.6.7: chave top-level
// "permissions" = array ordenado de {action, resource, effect}; a última
// regra que casa vence). Camada PUZA (sem fs/SQLite) para testes herméticos;
// o wrapper de leitura/escrita do arquivo é configGenerator.syncVaultPermission.

export type PermissionRule = { action: string; resource: string; effect: string };

// Pastas externas extras permitidas aos agentes — env ORQ_ALLOW_DIRS,
// separador ";" (convenção Windows). SEM valor padrão: sem a env, nenhuma
// regra extra é criada (comportamento idêntico ao histórico). Caso de uso:
// clones de trabalho fora do workspace do motor, decididos por sessão.
export function extraAllowDirsFromEnv(): string[] {
  const raw = process.env.ORQ_ALLOW_DIRS ?? "";
  return raw
    .split(";")
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);
}

// Read-modify-write da chave "permissions" do doc da config isolada: remove
// APENAS regras external_directory antigas (não acumula paths velhos quando
// o cofre ou as pastas extras mudam) e preserva as demais chaves/regras.
// Reinsera cofre (se != null) + pastas extras, deduplicado. Sem allow
// explícito o agente precisaria pedir permissão em runtime — e a UI de
// aprovação ainda não existe (Bloco 2).
export function applyDirectoryPermissions(
  doc: Record<string, unknown>,
  vaultPath: string | null,
  extraAllow: string[] = [],
): void {
  const existing: unknown[] = Array.isArray(doc.permissions) ? doc.permissions : [];
  const kept = existing.filter((rule) => {
    if (typeof rule !== "object" || rule === null) return true;
    return (rule as Record<string, unknown>).action !== "external_directory";
  });
  const dirs: string[] = [];
  if (vaultPath !== null) dirs.push(vaultPath);
  for (const dir of extraAllow) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  for (const resource of dirs) {
    kept.push({ action: "external_directory", resource, effect: "allow" });
  }
  if (kept.length === 0) delete doc.permissions;
  else doc.permissions = kept;
}

// Read-modify-write das regras de proteção de data/ (geradas por
// runtimeGuardrails.buildProtectedDataPermissions): remove APENAS as regras
// geradas próprias (casam action+resource do conjunto atual, comparado em
// minúsculas — paths do Windows são case-insensitive e o matcher do motor
// também) e reinsere o conjunto no FIM do array: a última regra que casa
// vence, logo o deny de data/ precisa ficar depois dos allows amplos do
// motor (ex.: "*:*"). Regras alheias (external_directory do cofre, browser,
// skill etc.) são preservadas — os conjuntos não se sobrepõem.
export function applyProtectedDataPermissions(
  doc: Record<string, unknown>,
  rules: PermissionRule[],
): void {
  const existing: unknown[] = Array.isArray(doc.permissions) ? doc.permissions : [];
  const generated = new Set(
    rules.map((rule) => `${rule.action}\u0000${rule.resource.toLowerCase()}`),
  );
  const kept = existing.filter((rule) => {
    if (typeof rule !== "object" || rule === null) return true;
    const record = rule as Record<string, unknown>;
    if (typeof record.action !== "string" || typeof record.resource !== "string") return true;
    return !generated.has(`${record.action}\u0000${record.resource.toLowerCase()}`);
  });
  kept.push(...rules);
  if (kept.length === 0) delete doc.permissions;
  else doc.permissions = kept;
}
