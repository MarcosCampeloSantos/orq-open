// Adapter HTTP/SSE do side-car OpenCode (`opencode serve` v2.6.7).
// Descoberta validada empiricamente (discovery 9–15):
// - Auth: HTTP Basic com username fixo "opencode" (senha local gerada pelo SidecarManager).
// - Toda chamada exige o query param `location[directory]` apontando para o workspace
//   isolado; sem ele o lookup de integrações devolve 404/e-lista vazia.
// - Rotas usadas: /api/info, /api/provider, /api/model, /api/session,
//   /api/session/{id}/prompt, /api/session/{id}/interrupt, /api/event (SSE),
//   /api/integration, /api/credential, /api/config.

export type SidecarHttpError = Error & { status: number; body: string };

export type SidecarInfo = {
  version: string;
  pid?: number;
  hostname?: string;
};

// Provider.Info (subconjunto usado pelo sync).
export type SidecarProviderInfo = {
  id: string;
  integrationID?: string;
  name: string;
  activation?: string;
  package?: string;
  settings?: { baseURL?: string } & Record<string, unknown>;
};

// Model.Info (subconjunto usado pelo sync).
export type SidecarModelInfo = {
  id: string;
  modelID?: string;
  providerID: string;
  name: string;
  capabilities?: { input?: string[] } & Record<string, unknown>;
  variants?: { id: string }[];
  limit?: { context?: number; output?: number };
};

// Session.Info (subconjunto exposto pela API local).
export type SidecarSessionInfo = {
  id: string;
  title?: string | null;
  parentID?: string | null;
  time?: { created?: number; updated?: number };
  location?: { directory?: string };
};

// Integration.Info (catálogo de integrações do OpenCode).
// Methods discriminate por 'type': key | oauth | command | external | env.
export type SidecarIntegrationMethod = {
  type?: string;
  id?: string;
  label?: string;
} & Record<string, unknown>;

// Connection.Info: credencial ('credential') ou variável de ambiente ('env').
export type SidecarIntegrationConnection = {
  type: string;
  id?: string;
  label?: string;
  method?: string;
  name?: string;
  status?: string;
};

export type SidecarIntegrationInfo = {
  id: string;
  name: string;
  metadata?: Record<string, unknown>;
  methods: SidecarIntegrationMethod[];
  connections: SidecarIntegrationConnection[];
};

// Credential.Entry — o schema real traz 'value' (o segredo); o adapter
// descarta esse campo de propósito para que nunca chegue às camadas acima.
export type SidecarCredentialEntry = {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
};

// Config.Entry (GET /api/config): document | directory, com info normalizada.
// info.providers segue Config.ProviderEncoded (providers do config isolado).
export type SidecarConfigDocument = {
  type: string;
  path?: string;
  info?: {
    providers?: Record<string, Record<string, unknown>>;
  } & Record<string, unknown>;
};

export type SidecarEventFrame = {
  event: string;
  data: unknown;
  id?: string;
};

export type OpencodeAdapterOptions = {
  baseUrl: string; // ex.: http://127.0.0.1:4097
  username: string; // fixo: "opencode"
  password: string;
  directory: string; // workspace isolado (location[directory])
  timeoutMs?: number;
};

function makeHttpError(status: number, body: string): SidecarHttpError {
  const error = new Error(`side-car OpenCode respondeu ${status}: ${body.slice(0, 300)}`) as SidecarHttpError;
  error.status = status;
  error.body = body;
  return error;
}

export class OpencodeAdapter {
  private readonly opts: Required<Pick<OpencodeAdapterOptions, "timeoutMs">> & OpencodeAdapterOptions;
  private readonly authHeader: string;

  constructor(opts: OpencodeAdapterOptions) {
    this.opts = { timeoutMs: 15_000, ...opts };
    this.authHeader = `Basic ${Buffer.from(`${opts.username}:${opts.password}`, "utf8").toString("base64")}`;
  }

  // URL com location[directory] em toda chamada (URLSearchParams codifica os colchetes).
  private url(path: string): string {
    const url = new URL(path, this.opts.baseUrl);
    url.searchParams.set("location[directory]", this.opts.directory);
    return url.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const res = await fetch(this.url(path), {
      method,
      headers: {
        Authorization: this.authHeader,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs ?? this.opts.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw makeHttpError(res.status, text);
    if (text.trim() === "") return undefined as T;
    return JSON.parse(text) as T;
  }

  // GET /api/info — requer apenas auth (não depende de location).
  async health(): Promise<SidecarInfo> {
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/api/info`, {
      headers: { Authorization: this.authHeader },
      signal: AbortSignal.timeout(5_000),
    });
    const text = await res.text();
    if (!res.ok) throw makeHttpError(res.status, text);
    return JSON.parse(text) as SidecarInfo;
  }

  // GET /api/provider — provedores conectados/ativos no side-car.
  async listProviders(): Promise<SidecarProviderInfo[]> {
    const res = await this.request<{ data?: SidecarProviderInfo[] }>("GET", "/api/provider");
    return res.data ?? [];
  }

  // GET /api/model — catálogo de modelos dos provedores ativos.
  async listModels(): Promise<SidecarModelInfo[]> {
    const res = await this.request<{ data?: SidecarModelInfo[] }>("GET", "/api/model");
    return res.data ?? [];
  }

  // GET /api/integration — catálogo de integrações (provedores nativos OpenCode).
  async listIntegrations(): Promise<SidecarIntegrationInfo[]> {
    const res = await this.request<{ data?: SidecarIntegrationInfo[] }>("GET", "/api/integration");
    return res.data ?? [];
  }

  // POST /api/integration/{id}/connect/key — conecta chave de API (204).
  async connectIntegrationKey(integrationId: string, key: string, label?: string): Promise<void> {
    await this.request("POST", `/api/integration/${encodeURIComponent(integrationId)}/connect/key`, {
      key,
      ...(label ? { label } : {}),
    });
  }

  // GET /api/credential — credenciais armazenadas. O campo 'value' (segredo)
  // existe no schema real mas é descartado aqui: nunca passa do adapter.
  async listCredentials(): Promise<SidecarCredentialEntry[]> {
    const res = await this.request<{ data?: unknown[] }>("GET", "/api/credential");
    const entries = res.data ?? [];
    return entries
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .map((entry) => ({
        id: String(entry.id ?? ""),
        integrationID: String(entry.integrationID ?? ""),
        label: String(entry.label ?? ""),
        active: Boolean(entry.active),
      }))
      .filter((entry) => entry.id.length > 0);
  }

  // DELETE /api/credential/{id} — remove credencial (204). É o caminho real
  // de disconnect: o OpenCode 2.6.7 não expõe disconnect de integração.
  async deleteCredential(credentialId: string): Promise<void> {
    await this.request("DELETE", `/api/credential/${encodeURIComponent(credentialId)}`);
  }

  // GET /api/config — documentos de config carregados pelo side-car
  // (array cru, não envelope { data }). Base da validação da config isolada.
  async listConfigDocuments(): Promise<SidecarConfigDocument[]> {
    const res = await this.request<SidecarConfigDocument[]>("GET", "/api/config");
    return Array.isArray(res) ? res : [];
  }

  // GET /api/session — sessões do workspace isolado.
  async listSessions(): Promise<SidecarSessionInfo[]> {
    const res = await this.request<{ data?: SidecarSessionInfo[] }>("GET", "/api/session");
    return res.data ?? [];
  }

  // POST /api/session — cria sessão (id opcional para retry seguro).
  async createSession(input: {
    id?: string;
    title?: string;
    model?: { id: string; providerID: string };
  }): Promise<SidecarSessionInfo> {
    const res = await this.request<{ data?: SidecarSessionInfo }>("POST", "/api/session", input);
    if (res.data) return res.data;
    return input as SidecarSessionInfo;
  }

  // POST /api/session/{id}/prompt — envia mensagem de texto.
  async sendPrompt(sessionId: string, text: string): Promise<unknown> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text });
  }

  // POST /api/session/{id}/interrupt — interrompe a sessão (sem body).
  async abortSession(sessionId: string): Promise<void> {
    await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`, undefined);
  }

  // GET /api/event — stream SSE de eventos do workspace. Devolve função de unsubscribe.
  subscribeEvents(
    onEvent: (frame: SidecarEventFrame) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    const controller = new AbortController();

    void (async () => {
      try {
        const res = await fetch(this.url("/api/event"), {
          headers: { Authorization: this.authHeader, Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw makeHttpError(res.status, await res.text().catch(() => ""));
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          // Frames SSE são separados por linha em branco.
          let separator = buffer.indexOf("\n\n");
          while (separator !== -1) {
            const frame = buffer.slice(0, separator);
            buffer = buffer.slice(separator + 2);
            const parsed = parseSseFrame(frame);
            if (parsed) onEvent(parsed);
            separator = buffer.indexOf("\n\n");
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) onError?.(error);
      }
    })();

    return () => controller.abort();
  }
}

// Interpreta um frame SSE ("event: X\ndata: {...}"): só emite quando há event+data.
function parseSseFrame(frame: string): SidecarEventFrame | null {
  let event: string | null = null;
  let id: string | undefined;
  const dataLines: string[] = [];

  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("id:")) id = line.slice(3).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }

  if (!event || dataLines.length === 0) return null;
  const raw = dataLines.join("\n");
  let data: unknown = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // data não-JSON: mantém como string.
  }
  return { event, data, id };
}
