import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Copy, ExternalLink, Eye, EyeOff, GitBranch, X } from "lucide-react";
import type { AccountConnectorInfo, GithubOauthAttempt } from "@orq-open/shared";
import { deleteJson, getJson, postJson } from "../api";
import { useApi } from "../hooks";
import { Alert, Badge, Spinner } from "./ui";
import { BTN_DANGER, BTN_GHOST, INPUT_CLASS } from "./models/shared";
import { confirmAction } from "./confirm";

// Seção "Contas conectadas" (aba Configurações): registro extensível de
// conexões externas. Primeiro conector: GitHub — login pelo navegador (device
// flow) ou token de acesso pessoal.
//
// Apresentação: o GitHub é UM quadradinho compacto; clicar abre um modal com
// as opções (desconectado: os dois métodos de conexão; conectado/com erro:
// detalhes da conta + ações). O modal usa z-40 para o host de confirmação
// (z-50, components/confirm.tsx) ficar sempre por cima.
//
// Textos 100% livres de termos internos. O token NUNCA aparece aqui: o server
// só expõe AccountConnectorInfo/GithubOauthAttempt (schemas sem segredo); o
// segredo fica criptografado (DPAPI) no diretório de dados do app.

type ConnectMode = "chooser" | "browser" | "token";

const BTN_PRIMARY =
  "rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 disabled:opacity-50";

const OVERLAY_CLASS = "fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4";
const DIALOG_CLASS = "w-full max-w-sm rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl";

function methodLabel(method: AccountConnectorInfo["method"]): string {
  return method === "gh-oauth" ? "navegador" : "token";
}

export function ConnectedAccountsSection() {
  const { data, error, loading, refresh } = useApi(
    () => getJson<{ connectors: AccountConnectorInfo[] }>("/api/accounts"),
    [],
  );
  const github = data?.connectors.find((connector) => connector.id === "github") ?? null;

  const [modalOpen, setModalOpen] = useState(false);
  const [mode, setMode] = useState<ConnectMode>("chooser");
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<GithubOauthAttempt | null>(null);
  const [startingOauth, setStartingOauth] = useState(false);
  const [tokenValue, setTokenValue] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [connectingToken, setConnectingToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [avatarBroken, setAvatarBroken] = useState(false);

  // Polling da tentativa de login (2s). Cleanup obrigatório: o timer só existe
  // enquanto há tentativa ativa e não-terminal; statuses finais encerram o
  // polling. Em "complete" o modal fecha sozinho (o toast já anuncia).
  useEffect(() => {
    if (attemptId === null) return;
    const timer = setInterval(() => {
      getJson<{ attempt: GithubOauthAttempt }>(`/api/accounts/github/oauth/${attemptId}`)
        .then(({ attempt: next }) => {
          setAttempt(next);
          if (next.status === "complete") {
            setAttemptId(null);
            setMode("chooser");
            setModalOpen(false);
            toast.success("Conexão com o GitHub estabelecida.");
            refresh();
          } else if (next.status === "failed" || next.status === "expired") {
            setAttemptId(null); // mantém o aviso com o erro na tela
          } else if (next.status === "cancelled") {
            setAttemptId(null);
            setAttempt(null);
            setMode("chooser");
          }
        })
        .catch((err: unknown) => {
          setAttemptId(null);
          toast.error(err instanceof Error ? err.message : String(err));
        });
    }, 2000);
    return () => clearInterval(timer);
  }, [attemptId, refresh]);

  const startOauth = async () => {
    setStartingOauth(true);
    try {
      const { attempt: next } = await postJson<{ attempt: GithubOauthAttempt }>(
        "/api/accounts/github/oauth/start",
        {},
      );
      setAttempt(next);
      setAttemptId(next.attemptId);
      setMode("browser");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingOauth(false);
    }
  };

  const cancelOauth = async () => {
    if (attemptId !== null) {
      try {
        await deleteJson<{ ok: boolean }>(`/api/accounts/github/oauth/${attemptId}`);
      } catch {
        // a tentativa pode ter terminado sozinha; o estado local é limpo de qualquer forma
      }
    }
    setAttemptId(null);
    setAttempt(null);
    setMode("chooser");
  };

  // Fechar o modal com tentativa ativa cancela o gh (mata o processo + apaga a
  // pasta temp) e zera o estado do fluxo.
  const closeModal = () => {
    if (attemptId !== null) void cancelOauth();
    setAttempt(null);
    setTokenValue("");
    setShowToken(false);
    setMode("chooser");
    setModalOpen(false);
  };

  // Esc fecha o modal usando SEMPRE a versão atual de closeModal (ref).
  const closeRef = useRef<() => void>(() => {});
  useEffect(() => {
    closeRef.current = closeModal;
  });
  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

  const copyCode = async () => {
    if (attempt?.userCode === null || attempt?.userCode === undefined) return;
    try {
      await navigator.clipboard.writeText(attempt.userCode);
      toast.success("Código copiado.");
    } catch {
      toast.error("Não foi possível copiar — selecione o código e copie manualmente.");
    }
  };

  const connectToken = async () => {
    const token = tokenValue.trim();
    if (token.length < 10) {
      toast.error("O token precisa ter pelo menos 10 caracteres.");
      return;
    }
    setConnectingToken(true);
    try {
      await postJson<{ connector: AccountConnectorInfo }>("/api/accounts/github/token", { token });
      setTokenValue("");
      setShowToken(false);
      setMode("chooser");
      setModalOpen(false);
      toast.success("GitHub conectado.");
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingToken(false);
    }
  };

  const testConnection = async () => {
    setTesting(true);
    try {
      const { connector } = await postJson<{ connector: AccountConnectorInfo }>(
        "/api/accounts/github/test",
        {},
      );
      if (connector.status === "connected") {
        toast.success("Conexão validada com o GitHub.");
      } else {
        toast.error(connector.error ?? "A conexão precisa de atenção.");
      }
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const applyRestart = async () => {
    setApplying(true);
    try {
      await postJson<{ connector: AccountConnectorInfo }>("/api/accounts/github/apply", {});
      toast.success("Conexão aplicada — o motor reiniciou.");
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const disconnect = async () => {
    const confirmed = await confirmAction({
      title: "Desconectar o GitHub?",
      message:
        "O token salvo será apagado deste aplicativo e a conexão removida. É possível conectar de novo a qualquer momento.",
      confirmLabel: "Desconectar",
      danger: true,
    });
    if (!confirmed) return;
    setDisconnecting(true);
    try {
      await deleteJson<{ connector: AccountConnectorInfo }>("/api/accounts/github");
      setModalOpen(false);
      toast.success("GitHub desconectado.");
      refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const avatar = (size: string) =>
    github?.avatarUrl !== null && github?.avatarUrl !== undefined && !avatarBroken ? (
      <img
        src={github.avatarUrl}
        alt=""
        className={`${size} shrink-0 rounded-full border border-slate-700`}
        onError={() => setAvatarBroken(true)}
      />
    ) : (
      <span
        className={`flex ${size} shrink-0 items-center justify-center rounded-full border border-slate-700 bg-slate-950 text-slate-400`}
      >
        <GitBranch className="h-3.5 w-3.5" aria-hidden />
      </span>
    );

  const tileBorder =
    github === null
      ? "border-slate-800"
      : github.status === "connected"
        ? "border-emerald-400/25"
        : github.status === "error"
          ? "border-rose-400/30"
          : "border-slate-800";
  const tileStatus =
    github === null
      ? { text: "", tone: "" }
      : github.status === "connected"
        ? {
            text: github.username !== null ? `@${github.username}` : "conectado",
            tone: "text-emerald-300/80",
          }
        : github.status === "error"
          ? { text: "com erro", tone: "text-rose-300/80" }
          : { text: "desconectado", tone: "text-slate-500" };

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
      <h2 className="text-sm font-semibold text-slate-200">Contas conectadas</h2>
      <p className="mt-2 text-xs leading-relaxed text-slate-500">
        As conexões ficam isoladas neste aplicativo e não usam nem alteram seus logins pessoais
        do computador.
      </p>

      {loading && data === null ? (
        <div className="mt-4 flex items-center gap-2 text-xs text-slate-500">
          <Spinner /> carregando conexões…
        </div>
      ) : error !== null && data === null ? (
        <Alert
          tone="danger"
          className="mt-4"
          action={
            <button type="button" onClick={refresh} className={BTN_GHOST}>
              Tentar novamente
            </button>
          }
        >
          Não foi possível carregar as conexões.
        </Alert>
      ) : (
        github !== null && (
          <div className="mt-4">
            {/* ---------- quadradinho do conector ---------- */}
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              title={
                github.status === "disconnected"
                  ? "Conectar o GitHub"
                  : "Gerenciar conexão do GitHub"
              }
              className={`flex h-24 w-24 flex-col items-center justify-center gap-1 rounded-xl border bg-slate-950/60 p-2 text-center transition-colors hover:bg-slate-900 ${tileBorder}`}
            >
              {avatar("h-7 w-7")}
              <span className="max-w-full truncate text-[11px] font-semibold leading-tight text-slate-200">
                GitHub
              </span>
              <span
                className={`max-w-full truncate text-[10px] leading-tight ${tileStatus.tone}`}
              >
                {tileStatus.text}
              </span>
            </button>
          </div>
        )
      )}

      {/* ---------- modal de opções/detalhes ---------- */}
      {modalOpen && github !== null && (
        <div className={OVERLAY_CLASS} onClick={closeModal}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Conexão do GitHub"
            className={DIALOG_CLASS}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center gap-3">
              {avatar("h-9 w-9")}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-slate-100">
                    {github.status === "disconnected"
                      ? "GitHub"
                      : (github.displayName ?? "GitHub")}
                  </h3>
                  {github.status === "connected" && (
                    <Badge tone="success" dot>
                      conectado
                    </Badge>
                  )}
                  {github.status === "error" && (
                    <Badge tone="danger" dot>
                      com erro
                    </Badge>
                  )}
                </div>
                <p className="mt-0.5 truncate text-[11px] text-slate-500">
                  {github.status === "disconnected"
                    ? "Conecte para os agentes trabalharem com git."
                    : (github.username !== null ? `@${github.username}` : "conectado")}
                </p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                aria-label="fechar"
                title="fechar"
                className="shrink-0 text-slate-500 transition-colors hover:text-slate-300"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>

            <div className="mt-4">
              {github.status === "disconnected" ? (
                /* ---------- opções de conexão ---------- */
                mode === "chooser" ? (
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => void startOauth()}
                      disabled={startingOauth || !github.ghInstalled}
                      className="w-full rounded-lg border border-slate-700 p-3 text-left transition-colors hover:bg-slate-800 disabled:opacity-40"
                    >
                      <span className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                        {startingOauth ? (
                          <Spinner />
                        ) : (
                          <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                        )}
                        Entrar pelo navegador
                      </span>
                      <span className="mt-1 block text-[11px] leading-relaxed text-slate-500">
                        Abre a página do GitHub para autorizar este aplicativo — recomendado.
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode("token")}
                      className="w-full rounded-lg border border-slate-700 p-3 text-left transition-colors hover:bg-slate-800"
                    >
                      <span className="text-xs font-semibold text-slate-100">
                        Usar token de acesso pessoal
                      </span>
                      <span className="mt-1 block text-[11px] leading-relaxed text-slate-500">
                        Cole um token gerado no GitHub (fine-grained ou clássico).
                      </span>
                    </button>
                    {!github.ghInstalled && (
                      <p className="text-[11px] leading-relaxed text-slate-600">
                        O login pelo navegador requer o GitHub CLI instalado no computador — use o
                        token de acesso pessoal.
                      </p>
                    )}
                    <p className="text-[11px] leading-relaxed text-slate-600">
                      Ao conectar, o motor reinicia em ~2–3s para aplicar a conexão.
                    </p>
                  </div>
                ) : mode === "browser" ? (
                  /* ---------- device flow ---------- */
                  <div className="space-y-3">
                    {attempt !== null &&
                    (attempt.status === "failed" || attempt.status === "expired") ? (
                      <Alert
                        tone="danger"
                        action={
                          <button
                            type="button"
                            onClick={() => void startOauth()}
                            disabled={startingOauth}
                            className={BTN_GHOST}
                          >
                            Tentar de novo
                          </button>
                        }
                      >
                        {attempt.error ??
                          (attempt.status === "expired"
                            ? "o código expirou — inicie o login novamente."
                            : "o login falhou — tente novamente.")}
                      </Alert>
                    ) : attempt?.userCode !== null && attempt?.userCode !== undefined ? (
                      <>
                        <div>
                          <p className="text-[11px] font-medium text-slate-500">
                            Código de verificação
                          </p>
                          <div className="mt-1 flex items-center gap-2">
                            <span className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-center font-mono text-xl font-bold tracking-[0.15em] text-slate-100">
                              {attempt.userCode}
                            </span>
                            <button
                              type="button"
                              onClick={() => void copyCode()}
                              className={BTN_GHOST}
                            >
                              <span className="flex items-center gap-1.5">
                                <Copy className="h-3 w-3" aria-hidden /> Copiar
                              </span>
                            </button>
                          </div>
                        </div>
                        {attempt.verificationUri !== null &&
                          attempt.verificationUri !== undefined && (
                            <a
                              href={attempt.verificationUri}
                              target="_blank"
                              rel="noreferrer"
                              className={`${BTN_PRIMARY} flex w-full items-center justify-center gap-2`}
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                              Continuar no GitHub
                            </a>
                          )}
                        <p className="flex items-center gap-2 text-xs text-slate-400">
                          <Spinner /> Aguardando autorização…
                        </p>
                      </>
                    ) : (
                      <p className="flex items-center gap-2 text-xs text-slate-400">
                        <Spinner /> Preparando o login…
                      </p>
                    )}
                    <div className="flex gap-2">
                      {attemptId !== null && (
                        <button type="button" onClick={() => void cancelOauth()} className={BTN_GHOST}>
                          Cancelar
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (attemptId !== null) void cancelOauth();
                          else setMode("chooser");
                        }}
                        className={BTN_GHOST}
                      >
                        Voltar
                      </button>
                    </div>
                  </div>
                ) : (
                  /* ---------- token ---------- */
                  <div className="space-y-3">
                    <div>
                      <label htmlFor="github-pat" className="text-xs font-medium text-slate-300">
                        Token de acesso pessoal
                      </label>
                      <div className="relative mt-1">
                        <input
                          id="github-pat"
                          type={showToken ? "text" : "password"}
                          value={tokenValue}
                          onChange={(event) => setTokenValue(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void connectToken();
                          }}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="ghp_… ou github_pat_…"
                          className={`${INPUT_CLASS} pr-10`}
                        />
                        <button
                          type="button"
                          onClick={() => setShowToken((current) => !current)}
                          aria-label={showToken ? "ocultar token" : "mostrar token"}
                          title={showToken ? "ocultar token" : "mostrar token"}
                          className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-slate-500 transition-colors hover:text-slate-300"
                        >
                          {showToken ? (
                            <EyeOff className="h-4 w-4" aria-hidden />
                          ) : (
                            <Eye className="h-4 w-4" aria-hidden />
                          )}
                        </button>
                      </div>
                      <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600">
                        Fine-grained: permissões Contents e Pull requests (leitura/escrita) +
                        Metadata. Clássico: escopo repo.
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => void connectToken()}
                        disabled={connectingToken || tokenValue.trim().length < 10}
                        className={BTN_PRIMARY}
                      >
                        {connectingToken ? (
                          <span className="flex items-center gap-2">
                            <Spinner /> Conectando…
                          </span>
                        ) : (
                          "Conectar"
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMode("chooser")}
                        disabled={connectingToken}
                        className={BTN_GHOST}
                      >
                        Voltar
                      </button>
                    </div>
                  </div>
                )
              ) : (
                /* ---------- conectado / com erro ---------- */
                <div className="space-y-3">
                  <div>
                    <p className="text-[11px] font-medium text-slate-500">Conexão</p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <Badge tone="info">{methodLabel(github.method)}</Badge>
                      {github.tokenType !== null && github.tokenType !== undefined && (
                        <Badge>{github.tokenType === "classic" ? "clássico" : "fine-grained"}</Badge>
                      )}
                    </div>
                  </div>

                  {github.scopes.length > 0 && (
                    <div>
                      <p className="text-[11px] font-medium text-slate-500">Permissões</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {github.scopes.map((scope) => (
                          <Badge key={scope}>{scope}</Badge>
                        ))}
                      </div>
                    </div>
                  )}

                  {github.error !== null && github.error !== undefined && (
                    <Alert tone="danger">{github.error}</Alert>
                  )}

                  {github.restartRequired && (
                    <Alert
                      tone="warning"
                      action={
                        <button
                          type="button"
                          onClick={() => void applyRestart()}
                          disabled={applying}
                          className="rounded-md border border-amber-400/30 px-2 py-1 text-[11px] font-semibold text-amber-200 transition-colors hover:bg-amber-400/10 disabled:opacity-50"
                        >
                          {applying ? (
                            <span className="flex items-center gap-1.5">
                              <Spinner className="h-3 w-3" /> Aplicando…
                            </span>
                          ) : (
                            "Aplicar agora"
                          )}
                        </button>
                      }
                    >
                      A conexão foi salva, mas o motor ainda não foi reiniciado para aplicá-la.
                    </Alert>
                  )}

                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void testConnection()}
                      disabled={testing || disconnecting}
                      className={BTN_GHOST}
                    >
                      {testing ? (
                        <span className="flex items-center gap-1.5">
                          <Spinner /> Testar…
                        </span>
                      ) : (
                        "Testar"
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void disconnect()}
                      disabled={testing || disconnecting}
                      className={BTN_DANGER}
                    >
                      {disconnecting ? "Desconectando…" : "Desconectar"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
