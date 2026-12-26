import type {
  OpencodeAdapter,
  SidecarOauthAttempt,
  SidecarOauthAttemptStatus,
} from "../opencode/OpencodeAdapter.js";
import { engineAdapter, errorMessage, retryOn404 } from "./modelShared.js";

// ---------------------------------------------------------------- catálogo --

// Integration.Info -> entrada pública do catálogo (sem segredos; labels/ids
// de conexão apenas, nunca o valor da credencial).
export function toCatalogEntry(integration: {
  id: string;
  name: string;
  methods: { type?: string }[];
  connections: { id?: string; label?: string; name?: string; method?: string; type?: string; status?: string }[];
}) {
  const methods = integration.methods.map((method) =>
    typeof method.type === "string" ? method.type : "unknown",
  );
  return {
    id: integration.id,
    name: integration.name,
    connected: integration.connections.length > 0,
    supportsKey: methods.includes("key"),
    methods,
    connections: integration.connections.map((connection) => ({
      id: typeof connection.id === "string" ? connection.id : null,
      label: connection.label ?? connection.name ?? "",
      method: connection.method ?? connection.type ?? null,
      status: connection.status ?? null,
    })),
  };
}

export type CatalogQueryResult =
  | { total: number; data: ReturnType<typeof toCatalogEntry>[] }
  | { status: number; error: string };

// Catálogo de integrações com busca (q) e limite. O registro real tem ~341
// integrações: limite máximo precisa cobri-las.
export async function catalogQuery(q: string, limitRaw: number | undefined): Promise<CatalogQueryResult> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    const integrations = await retryOn404(() => adapter.listIntegrations());
    const query = q.trim().toLowerCase();
    const limit =
      limitRaw !== undefined && Number.isInteger(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, 500)
        : 50;

    let entries = integrations.map(toCatalogEntry);
    if (query) {
      entries = entries.filter(
        (entry) => entry.id.toLowerCase().includes(query) || entry.name.toLowerCase().includes(query),
      );
    }
    return { total: entries.length, data: entries.slice(0, limit) };
  } catch (error) {
    return { status: 502, error: `falha ao consultar o catálogo: ${errorMessage(error)}` };
  }
}

export type ConnectOutcome = { ok: true } | { status: number; error: string };

// Conecta chave de API de uma integração no motor
// (POST /api/integration/{id}/connect/key -> 204).
export async function connectIntegration(
  integrationId: string,
  key: string,
  label?: string,
): Promise<ConnectOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    await retryOn404(() => adapter.connectIntegrationKey(integrationId, key, label));
    return { ok: true };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
    }
    if (status === 400) {
      return { status: 400, error: `chave rejeitada pelo motor: ${errorMessage(error)}` };
    }
    return { status: 502, error: `falha ao conectar a integração '${integrationId}': ${errorMessage(error)}` };
  }
}

// Após remover credenciais o motor recarrega os providers (~1,5s de hot-
// reload): durante a janela, /api/provider pode devolver lista incompleta
// (providers da integração ainda não removidos, builtin ainda não
// re-registrado). Responder na hora faz a UI atualizar exatamente nesse
// estado transitório e o card builtin (sempre visível) some até o próximo
// reload. Espera a lista assentar (duas leituras idênticas consecutivas,
// não vazia) antes de responder; teto ~5s — esgotado, responde do mesmo
// jeito (a UI mostra o que o motor devolver).
const SETTLE_TIMEOUT_MS = 5_000;
const SETTLE_INTERVAL_MS = 500;

async function waitForEngineSettle(adapter: OpencodeAdapter): Promise<void> {
  const started = Date.now();
  let previous = "";
  while (Date.now() - started < SETTLE_TIMEOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
    try {
      const providers = await adapter.listProviders();
      const snapshot = providers.map((provider) => provider.id).sort().join(",");
      if (snapshot !== "" && snapshot === previous) return;
      previous = snapshot;
    } catch {
      previous = ""; // leitura falhou (motor recarregando): não conta
    }
  }
}

export type DisconnectOutcome =
  | { ok: true; removed: number }
  | { status: number; error: string };

// Desconecta integração removendo as credenciais armazenadas. O motor 2.6.7
// não expõe disconnect de integração; remoção da credencial é o caminho real.
export async function disconnectIntegration(integrationId: string): Promise<DisconnectOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    const integrations = await retryOn404(() => adapter.listIntegrations());
    const integration = integrations.find((candidate) => candidate.id === integrationId);
    if (!integration) {
      return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
    }
    const credentials = (await adapter.listCredentials()).filter(
      (credential) => credential.integrationID === integrationId,
    );
    for (const credential of credentials) {
      await adapter.deleteCredential(credential.id);
    }
    if (credentials.length > 0) await waitForEngineSettle(adapter);
    return { ok: true, removed: credentials.length };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração ou credencial '${integrationId}' não encontrada no motor` };
    }
    return { status: 502, error: `falha ao desconectar a integração '${integrationId}': ${errorMessage(error)}` };
  }
}

// ------------------------------------------------- autenticação (integrações) --

export type OauthStartOutcome =
  | { ok: true; attempt: SidecarOauthAttempt }
  | { status: number; error: string };

// Inicia login por conta (device flow) de uma integração. Sem methodId, usa o
// primeiro método oauth da integração (genérico — nenhum id de marca fixo).
// A tentativa devolve url + instruções para o usuário autorizar no navegador;
// o motor resolve sozinho (mode "auto") — a UI só acompanha o status.
export async function startIntegrationOauth(
  integrationId: string,
  methodId?: string,
  label?: string,
): Promise<OauthStartOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    let method = methodId;
    if (!method) {
      const integrations = await retryOn404(() => adapter.listIntegrations());
      const integration = integrations.find((candidate) => candidate.id === integrationId);
      if (!integration) {
        return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
      }
      const oauth = integration.methods.find(
        (candidate) => candidate.type === "oauth" && typeof candidate.id === "string" && candidate.id !== "",
      );
      if (!oauth?.id) {
        return { status: 400, error: `integração '${integrationId}' não oferece login por conta` };
      }
      method = oauth.id;
    }
    const attempt = await adapter.startIntegrationOauth(integrationId, method, label);
    return { ok: true, attempt };
  } catch (error) {
    const status = error instanceof Error ? (error as { status?: number }).status : 0;
    if (status === 404) {
      return { status: 404, error: `integração '${integrationId}' não encontrada no motor` };
    }
    if (status === 400) {
      return { status: 400, error: `motor rejeitou o início do login: ${errorMessage(error)}` };
    }
    return { status: 502, error: `falha ao iniciar login de '${integrationId}': ${errorMessage(error)}` };
  }
}

export type OauthStatusOutcome =
  | { ok: true; attemptStatus: SidecarOauthAttemptStatus }
  | { status: number; error: string };

// Consulta o status de uma tentativa de login (a UI faz polling enquanto
// "pending"; o motor resolve sozinho em mode "auto").
export async function getOauthAttemptStatus(
  integrationId: string,
  attemptId: string,
): Promise<OauthStatusOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    const attemptStatus = await adapter.getOauthAttemptStatus(integrationId, attemptId);
    return { ok: true, attemptStatus };
  } catch (error) {
    const httpStatus = error instanceof Error ? (error as { status?: number }).status : 0;
    if (httpStatus === 404) {
      return { status: 404, error: `tentativa '${attemptId}' não encontrada (cancelada ou expirada)` };
    }
    return { status: 502, error: `falha ao consultar a tentativa: ${errorMessage(error)}` };
  }
}

export type OauthCancelOutcome = { ok: true } | { status: number; error: string };

// Cancela uma tentativa de login (descarta o attempt; GET posterior -> 404).
export async function cancelOauthAttempt(
  integrationId: string,
  attemptId: string,
): Promise<OauthCancelOutcome> {
  const adapter = engineAdapter();
  if (!adapter) {
    return { status: 409, error: "motor de execução indisponível no momento" };
  }
  try {
    await adapter.cancelOauthAttempt(integrationId, attemptId);
    return { ok: true };
  } catch (error) {
    const httpStatus = error instanceof Error ? (error as { status?: number }).status : 0;
    if (httpStatus === 404) {
      return { status: 404, error: `tentativa '${attemptId}' não encontrada (já cancelada ou expirada)` };
    }
    return { status: 502, error: `falha ao cancelar a tentativa: ${errorMessage(error)}` };
  }
}
