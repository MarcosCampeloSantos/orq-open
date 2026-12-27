// Adapter HTTP/SSE do side-car OpenCode (`opencode serve` v2.6.7).
// Descoberta validada empiricamente (discovery probes 1–5):
// - Auth: HTTP Basic com username fixo "opencode" (senha local gerada pelo SidecarManager).
// - Toda chamada exige o query param `location[directory]`; sessões de workflow
//   podem viver em outro diretório (repoPath da demanda) — directory per-call.
// - POST /api/session aceita {title, agent, model:{id,providerID}, location:{directory}};
//   agente inexistente na config NÃO causa erro (200 + fallback do side-car).
// - POST /api/session/{id}/prompt enfileira (delivery steer) e devolve a inbox message.
// - POST /api/session/{id}/interrupt?resume=false para o turno; POST
//   /api/experimental/session/{id}/wait bloqueia até a sessão parar ("returns at
//   once when idle" — OpenAPI); GET /api/session/{id}/message lista mensagens.
// - SSE /api/event: frames `data: {json}\n\n` SEM linha `event:` (tipo no campo
//   `type` do JSON: session.text.delta, session.execution.succeeded etc.);
//   heartbeat é comentário ":".
// - Rotas usadas: /api/info, /api/provider, /api/model, /api/session,
//   /api/session/{id}/prompt, /api/session/{id}/interrupt, /api/session/active,
//   /api/experimental/session/{id}/wait, /api/session/{id}/message, /api/event,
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

// Session.Info (subconjunto exposto pela API local). `model` é o vínculo
// fixado na criação da sessão (visível no GET /api/session/{id}): trocar o
// modelo do agente NÃO altera sessões antigas — o scheduler compara e recria.
export type SidecarSessionInfo = {
  id: string;
  title?: string | null;
  parentID?: string | null;
  model?: { id?: string; providerID?: string } & Record<string, unknown>;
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

// Tentativa de login por conta (device flow) — POST /api/integration/{id}/
// connect/oauth. `url` + `instructions` vão para o usuário autorizar no
// navegador; mode "auto" = o motor consulta o provedor sozinho até resolver.
export type SidecarOauthAttempt = {
  attemptID: string;
  url: string;
  instructions?: string;
  mode?: string;
  paste?: boolean;
  notice?: string;
  time?: { created?: number; expires?: number };
} & Record<string, unknown>;

// Integration.AttemptStatus — status da tentativa enquanto o usuário autoriza
// no navegador (pendente | concluída | falhou | expirada; o schema do motor é
// um union por status, mantemos `string` para não rejeitar estados novos).
export type SidecarOauthAttemptStatus = {
  status: string;
  message?: string;
  time?: { created?: number; expires?: number };
} & Record<string, unknown>;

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

// Frame SSE real: `data: {id?,created?,type,data?}` — o tipo do evento fica no
// campo `type` do JSON (não há linha `event:`).
export type SidecarEventFrame = {
  type: string;
  data?: Record<string, unknown>;
  id?: string;
  created?: number;
};

// Parte do content[] de uma mensagem assistant. Além de texto/reasoning,
// tool calls (sonda real do motor v2.6.7): {type:"tool", id, name, executed,
// state:{status:"completed"|"error"|"running"|"streaming", input, content,
// error, metadata}} — base das atividades detalhadas do chat (Fase 1).
export type SidecarMessagePart = {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  executed?: boolean;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    content?: { type?: string; text?: string; uri?: string; mime?: string }[];
    error?: { type?: string; message?: string } & Record<string, unknown>;
    metadata?: Record<string, unknown>;
  };
};

// Mensagem de sessão (GET /api/session/{id}/message): user traz payload.text;
// assistant traz content[] com partes {type:"text",text}, {type:"reasoning",
// text} (quando o modelo raciocina) e {type:"tool",...} (tool calls); o turno
// ainda traz tokens reais {input, output, reasoning, cache:{read, write}}
// (confirmado no storage do motor v2.6.7; reasoning NÃO é subconjunto de
// output). type "idle" é o desfecho do turno (outcome "succeeded"|"failed";
// em falha, error com {type, message} — ex.: provider.no-route). A API devolve
// MAIS RECENTE PRIMEIRO: consumidores não devem depender da ordem.
export type SidecarSessionMessage = {
  id?: string;
  sessionID?: string;
  type?: string;
  outcome?: string;
  error?: { type?: string; message?: string } & Record<string, unknown>;
  time?: { created?: number };
  payload?: { text?: string } & Record<string, unknown>;
  content?: SidecarMessagePart[];
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
};

// Permission.Request (GET /api/permission/request): demanda de permissão
// pendente. action =Permission.Action (string, ex.: "edit"/"read"); resources =
// alvos (caminhos etc.); save = opções "lembrar sempre"; source = origem
// ({type:"tool", messageID, id}); message = contexto extra (opcional).
export type SidecarPermissionRequest = {
  id: string;
  sessionID?: string;
  action?: string;
  resources?: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  source?: { type?: string; messageID?: string; id?: string } & Record<string, unknown>;
  message?: string | null;
};

// PermissionSaved.Info (GET /api/permission/saved): permissão "always" salva.
export type SidecarSavedPermission = {
  id: string;
  projectID?: string;
  action?: string;
  resource?: string;
  time?: { created?: number; updated?: number };
};

// Form.Info (GET /api/form): pergunta pendente. fields segue Form.Field
// (union por type) — mantemos cru (Record) para não rejeitar tipos novos.
export type SidecarFormInfo = {
  id: string;
  sessionID?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  fields?: Record<string, unknown>[];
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
  // directory per-call: sessões de workflow usam o repoPath da demanda; o default
  // é o workspace isolado.
  private url(path: string, directory?: string): string {
    const url = new URL(path, this.opts.baseUrl);
    url.searchParams.set("location[directory]", directory ?? this.opts.directory);
    return url.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    directory?: string,
  ): Promise<T> {
    const res = await fetch(this.url(path, directory), {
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

  // POST /api/integration/{id}/connect/oauth — inicia login por conta (device
  // flow): o motor devolve a tentativa (url + instruções) para o usuário
  // autorizar no navegador; com mode "auto" o motor consulta o provedor
  // sozinho até resolver (a UI apenas acompanha o status).
  async startIntegrationOauth(
    integrationId: string,
    methodId?: string,
    label?: string,
  ): Promise<SidecarOauthAttempt> {
    const res = await this.request<{ data?: SidecarOauthAttempt }>(
      "POST",
      `/api/integration/${encodeURIComponent(integrationId)}/connect/oauth`,
      {
        ...(methodId ? { methodID: methodId } : {}),
        ...(label ? { label } : {}),
      },
    );
    if (!res?.data?.attemptID || !res.data.url) {
      throw new Error(`resposta inesperada ao iniciar login de '${integrationId}'`);
    }
    return res.data;
  }

  // GET /api/integration/{id}/connect/oauth/{attemptID} — status da tentativa
  // (pending | complete | failed | expired).
  async getOauthAttemptStatus(
    integrationId: string,
    attemptId: string,
  ): Promise<SidecarOauthAttemptStatus> {
    const res = await this.request<{ data?: SidecarOauthAttemptStatus }>(
      "GET",
      `/api/integration/${encodeURIComponent(integrationId)}/connect/oauth/${encodeURIComponent(attemptId)}`,
    );
    if (!res?.data?.status) {
      throw new Error(`resposta inesperada ao consultar a tentativa '${attemptId}'`);
    }
    return res.data;
  }

  // DELETE /api/integration/{id}/connect/oauth/{attemptID} — cancela a
  // tentativa (204); GET posterior devolve 404.
  async cancelOauthAttempt(integrationId: string, attemptId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/api/integration/${encodeURIComponent(integrationId)}/connect/oauth/${encodeURIComponent(attemptId)}`,
    );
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

  // GET /api/session/{id} — detalhes da sessão (inclui o vínculo `model`
  // fixado na criação). 404 (sessão morta após restart do side-car) vira
  // null; demais erros são propagados.
  async getSession(sessionId: string, directory?: string): Promise<SidecarSessionInfo | null> {
    try {
      const res = await this.request<SidecarSessionInfo | { data?: SidecarSessionInfo }>(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}`,
        undefined,
        undefined,
        directory,
      );
      if (res && typeof res === "object" && "data" in res && res.data) return res.data;
      return (res as SidecarSessionInfo | null) ?? null;
    } catch (error) {
      if ((error as SidecarHttpError)?.status === 404) return null;
      throw error;
    }
  }

  // POST /api/session — cria sessão. Body real (probe 1–5):
  // {title, agent, model:{id, providerID}, location:{directory}}.
  // Agente inexistente na config isolada NÃO causa erro (o side-car cai no
  // default) — a validação de agente é responsabilidade do scheduler.
  async createSession(input: {
    id?: string;
    title?: string;
    agent?: string;
    model?: { id: string; providerID: string };
    directory?: string;
  }): Promise<SidecarSessionInfo> {
    const { directory, ...rest } = input;
    const body: Record<string, unknown> = { ...rest };
    if (directory) body.location = { directory };
    const res = await this.request<{ data?: SidecarSessionInfo }>(
      "POST",
      "/api/session",
      body,
      undefined,
      directory,
    );
    if (res.data) return res.data;
    return input as SidecarSessionInfo;
  }

  // POST /api/session/{id}/prompt — enfileira mensagem de texto (delivery
  // padrão steer). Devolve a inbox message ({id, time:{created}}).
  async sendPrompt(
    sessionId: string,
    text: string,
    directory?: string,
  ): Promise<{ id?: string; time?: { created?: number } }> {
    const res = await this.request<{ data?: { id?: string; time?: { created?: number } } }>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      { text },
      undefined,
      directory,
    );
    return res.data ?? {};
  }

  // POST /api/session/{id}/interrupt?resume=false — interrompe sem retomar
  // itens pendentes. {interrupted:false} = nada estava rodando.
  async abortSession(sessionId: string, directory?: string): Promise<boolean> {
    const res = await this.request<{ interrupted?: boolean }>(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=false`,
      undefined,
      undefined,
      directory,
    );
    return Boolean(res.interrupted);
  }

  // POST /api/experimental/session/{id}/wait — bloqueia até a sessão parar;
  // 204 imediato quando ociosa. Timeout vira AbortError do fetch.
  // CUIDADO: blocos acima do headersTimeout padrão do undici (~300s) morrem
  // com "TypeError: fetch failed" genérico (o signal nem dispara) — esperas
  // longas devem pollar isSessionActive em blocos curtos (ver Scheduler.awaitTurn).
  async waitSession(sessionId: string, directory?: string, timeoutMs = 5_000): Promise<void> {
    await this.request(
      "POST",
      `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`,
      undefined,
      timeoutMs,
      directory,
    );
  }

  // GET /api/session/active — {data: {sessionID: {type: "running"|...}}}.
  async isSessionActive(sessionId: string, directory?: string): Promise<boolean> {
    const res = await this.request<{ data?: Record<string, { type?: string }> }>(
      "GET",
      "/api/session/active",
      undefined,
      undefined,
      directory,
    );
    return Boolean(res.data?.[sessionId]);
  }

  // GET /api/session/{id}/message — histórico da sessão (itens ainda na inbox
  // não aparecem).assistant: content[{type:"text",text}].
  async listSessionMessages(
    sessionId: string,
    directory?: string,
  ): Promise<SidecarSessionMessage[]> {
    const res = await this.request<{ data?: SidecarSessionMessage[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionId)}/message`,
      undefined,
      undefined,
      directory,
    );
    return res.data ?? [];
  }

  // GET /api/permission/request — demandas de permissão pendentes do
  // location (envelope {location, data}).
  async listPermissionRequests(directory?: string): Promise<SidecarPermissionRequest[]> {
    const res = await this.request<{ data?: SidecarPermissionRequest[] }>(
      "GET",
      "/api/permission/request",
      undefined,
      undefined,
      directory,
    );
    return res.data ?? [];
  }

  // POST /api/session/{sessionID}/permission/{requestID}/reply — responde a
  // demanda (204). decision = Permission.Reply ("once"|"always"|"reject");
  // message = feedback opcional para quem perguntou.
  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: "once" | "always" | "reject",
    message?: string,
    directory?: string,
  ): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      { decision, ...(message !== undefined ? { message } : {}) },
      undefined,
      directory,
    );
  }

  // GET /api/permission/saved — permissões salvas ("always") do location
  // (PermissionSaved.Info).
  async listSavedPermissions(directory?: string): Promise<SidecarSavedPermission[]> {
    const res = await this.request<{ data?: SidecarSavedPermission[] }>(
      "GET",
      "/api/permission/saved",
      undefined,
      undefined,
      directory,
    );
    return res.data ?? [];
  }

  // DELETE /api/permission/saved/{id} — remove permissão salva (204).
  async deleteSavedPermission(savedId: string, directory?: string): Promise<void> {
    await this.request(
      "DELETE",
      `/api/permission/saved/${encodeURIComponent(savedId)}`,
      undefined,
      undefined,
      directory,
    );
  }

  // GET /api/form — perguntas (formulários) pendentes do location.
  async listForms(directory?: string): Promise<SidecarFormInfo[]> {
    const res = await this.request<{ data?: SidecarFormInfo[] }>(
      "GET",
      "/api/form",
      undefined,
      undefined,
      directory,
    );
    return res.data ?? [];
  }

  // POST /api/session/{sessionID}/form/{formID}/reply — responde a pergunta
  // (204). answer = Record<key, Form.Value> (string|number|boolean|string[]).
  async replyForm(
    sessionId: string,
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
    directory?: string,
  ): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
      { answer },
      undefined,
      directory,
    );
  }

  // GET /api/event — stream SSE de eventos do workspace. Devolve função de
  // unsubscribe. Reconexão automática (backoff 1s→5s) enquanto ativo: o bridge
  // do scheduler não pode perder frames por queda transitória do stream.
  subscribeEvents(
    onEvent: (frame: SidecarEventFrame) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    const controller = new AbortController();

    void (async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          await this.consumeEventStream(controller.signal, onEvent);
          attempt = 0; // stream encerrou limpo (side-car parou): tenta de novo
        } catch (error) {
          if (controller.signal.aborted) break;
          onError?.(error);
        }
        if (controller.signal.aborted) break;
        attempt += 1;
        await sleep(Math.min(1_000 * attempt, 5_000), controller.signal);
      }
    })();

    return () => controller.abort();
  }

  private async consumeEventStream(
    signal: AbortSignal,
    onEvent: (frame: SidecarEventFrame) => void,
  ): Promise<void> {
    const res = await fetch(this.url("/api/event"), {
      headers: { Authorization: this.authHeader, Accept: "text/event-stream" },
      signal,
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
  }
}

// Interpreta um frame SSE real: `data: {json}` com o tipo no campo `type`
// (não há linha `event:`). Comentários (":" heartbeat) são ignorados.
function parseSseFrame(frame: string): SidecarEventFrame | null {
  const dataLines: string[] = [];

  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue; // heartbeat/comentário
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }

  if (dataLines.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join("\n"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const envelope = parsed as Record<string, unknown>;
  if (typeof envelope.type !== "string") return null;

  const data =
    envelope.data && typeof envelope.data === "object"
      ? (envelope.data as Record<string, unknown>)
      : undefined;
  return {
    type: envelope.type,
    data,
    ...(typeof envelope.id === "string" ? { id: envelope.id } : {}),
    ...(typeof envelope.created === "number" ? { created: envelope.created } : {}),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
