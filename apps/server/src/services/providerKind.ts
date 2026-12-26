// Heurística local/cloud: uma baseUrl VÁLIDA tem precedência — hostname
// loopback/privado -> "local", qualquer outro hostname -> "cloud". Sem baseUrl
// utilizável (null/vazia/inválida), mantém-se a heurística legada por id: o
// catálogo de integrações mistura runtimes locais e APIs em nuvem, e o id
// costuma carregar a dica. Usada para defaults de concorrência (1 local /
// 3 nuvem) e visibilidade.
export type ProviderKindHint = "local" | "cloud";

// Loopback/privado: localhost, *.local (mDNS), 0.0.0.0, ::1, 127.0.0.0/8 e
// RFC1918 (10/8, 192.168/16, 172.16/12). URL.hostname devolve IPv6 entre
// colchetes ("[::1]").
function isLocalHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host === "0.0.0.0") return true;
  if (host === "[::1]" || host === "::1") return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const first = Number(ipv4[1]);
  const second = Number(ipv4[2]);
  if (first === 127) return true; // 127.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if (first === 192 && second === 168) return true; // 192.168.0.0/16
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12
  return false;
}

export function inferProviderKind(id: string, baseUrl?: string | null): ProviderKindHint {
  // baseUrl válida decide pelo hostname — servidor local com id qualquer não
  // pode ser classificado como nuvem (atropela GPU local max-running: 1).
  if (baseUrl) {
    try {
      const url = new URL(baseUrl);
      return isLocalHostname(url.hostname) ? "local" : "cloud";
    } catch {
      // URL inválida: segue para a heurística por id (legado).
    }
  }
  const lower = id.toLowerCase();
  // "ollama" contém "llama": a exceção "ollama ... cloud" precisa ser
  // verificada antes do bloco genérico (senão "ollama-cloud" cairia em
  // "llama" e viraria local).
  if (lower.includes("ollama")) return lower.includes("cloud") ? "cloud" : "local";
  if (
    lower.includes("local") ||
    lower.includes("lmstudio") ||
    lower.includes("vllm") ||
    lower.includes("llama")
  ) {
    return "local";
  }
  return "cloud";
}

export function defaultMaxConcurrency(kind: ProviderKindHint): number {
  return kind === "local" ? 1 : 3;
}
