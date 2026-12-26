// Heurística local/cloud a partir do id do provider: o catálogo de integrações
// mistura runtimes locais e APIs em nuvem, e o id costuma carregar a dica.
// Usada para defaults de concorrência (1 local / 3 nuvem) e visibilidade.
export type ProviderKindHint = "local" | "cloud";

export function inferProviderKind(id: string): ProviderKindHint {
  const lower = id.toLowerCase();
  if (
    lower.includes("local") ||
    lower.includes("lmstudio") ||
    lower.includes("vllm") ||
    lower.includes("llama")
  ) {
    return "local";
  }
  if (lower.includes("ollama") && !lower.includes("cloud")) return "local";
  return "cloud";
}

export function defaultMaxConcurrency(kind: ProviderKindHint): number {
  return kind === "local" ? 1 : 3;
}
