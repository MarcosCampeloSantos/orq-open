import { useEffect, useState } from "react";
import type {
  CatalogIntegration,
  ModelProviderCard,
  OauthAttempt,
  OauthAttemptStatus,
} from "@orq-open/shared";
import { deleteJson, getJson, postJson } from "../../api";
import { useApi } from "../../hooks";
import { Alert } from "../ui";
import { BTN_GHOST, INPUT_CLASS, LoadingLine } from "./shared";

// ------------------------------------------------------------- autenticação --

// Autenticação de provider de integração sem credencial: login por conta pelo
// navegador (device flow — o motor resolve sozinho, mode "auto"; a UI só
// acompanha o status da tentativa) ou chave de API. Os métodos disponíveis
// vêm do catálogo da integração (genérico — nenhum id de marca fixo).
export function AuthenticateModal({
  card,
  onClose,
  onDone,
}: {
  card: ModelProviderCard;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const integrationId = card.integrationId;
  const catalog = useApi(
    () =>
      getJson<{ total: number; data: CatalogIntegration[] }>(
        `/api/models/catalog?q=${encodeURIComponent(integrationId ?? "")}&limit=20`,
      ),
    [integrationId],
  );
  const integration = catalog.data?.data.find((item) => item.id === integrationId) ?? null;
  const supportsAccount = integration?.methods.includes("oauth") ?? false;
  const supportsKey = integration?.supportsKey ?? false;

  const [attempt, setAttempt] = useState<OauthAttempt | null>(null);
  const [attemptStatus, setAttemptStatus] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Polling da tentativa: enquanto "pending", o usuário autoriza no navegador
  // e o motor resolve sozinho; esta janela só acompanha o status.
  useEffect(() => {
    if (!attempt || !integrationId) return;
    const attemptId = attempt.attemptID;
    const integ = integrationId; // narrowing não atravessa o closure do polling
    let active = true;
    let timer: number | undefined;
    async function poll() {
      try {
        const status = await getJson<OauthAttemptStatus>(
          `/api/models/oauth/${encodeURIComponent(integ)}/${encodeURIComponent(attemptId)}`,
        );
        if (!active) return;
        setAttemptStatus(status.status);
        if (status.status === "complete") {
          onDone("credencial conectada");
          return;
        }
        if (status.status === "failed") {
          setError(status.message ?? "o provedor rejeitou o login — tente novamente");
          return;
        }
        if (status.status === "expired") {
          setError("tempo esgotado — inicie o login novamente");
          return;
        }
        timer = window.setTimeout(() => void poll(), 2_000);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
    }
    void poll();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, integrationId]);

  async function startLogin() {
    if (!integrationId) return;
    setStarting(true);
    setError(null);
    try {
      const started = await postJson<OauthAttempt>(
        `/api/models/oauth/${encodeURIComponent(integrationId)}/start`,
        {},
      );
      setAttempt(started);
      setAttemptStatus("pending");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }

  async function cancelLogin() {
    if (!attempt || !integrationId) return;
    try {
      await deleteJson(
        `/api/models/oauth/${encodeURIComponent(integrationId)}/${encodeURIComponent(attempt.attemptID)}`,
      );
    } catch {
      // best-effort: a tentativa expira sozinha (~10 min).
    }
    setAttempt(null);
    setAttemptStatus(null);
    setError(null);
  }

  async function connectKey() {
    if (!integrationId) return;
    const key = apiKey.trim();
    if (!key) return;
    setConnecting(true);
    setError(null);
    try {
      await postJson(`/api/models/connect/${encodeURIComponent(integrationId)}`, { key });
      onDone(`integração '${integrationId}' conectada`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">Autenticar — {card.name}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        {catalog.loading && <LoadingLine text="carregando métodos de autenticação…" />}
        {catalog.error && <p className="text-xs text-rose-300/90">{catalog.error}</p>}

        {integration && !attempt && (
          <div className="space-y-4">
            {supportsAccount && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-slate-200">Conta (pelo navegador)</p>
                <p className="text-[11px] text-slate-500">
                  Inicie o login e autorize na página que abrir — esta janela detecta sozinha
                  quando estiver pronto.
                </p>
                <button
                  type="button"
                  onClick={() => void startLogin()}
                  disabled={starting}
                  className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
                >
                  {starting ? "iniciando…" : "Iniciar login"}
                </button>
              </div>
            )}
            {supportsKey && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-slate-200">Chave de API</p>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    placeholder="cole a chave de API"
                    className={INPUT_CLASS}
                  />
                  <button
                    type="button"
                    onClick={() => void connectKey()}
                    disabled={connecting || apiKey.trim() === ""}
                    className={BTN_GHOST}
                  >
                    {connecting ? "conectando…" : "Conectar"}
                  </button>
                </div>
              </div>
            )}
            {(supportsAccount || supportsKey) && (
              <p className="border-t border-slate-800 pt-3 text-[11px] text-slate-500">
                Depois de conectar, a integração pode carregar providers automaticamente — a
                lista avisa quando estiverem prontos.
              </p>
            )}
            {!supportsAccount && !supportsKey && (
              <p className="text-xs text-slate-500">
                Esta integração não oferece métodos de autenticação conhecidos.
              </p>
            )}
          </div>
        )}

        {attempt && (
          <div className="space-y-3">
            <p className="text-xs font-semibold text-slate-200">
              Login por conta — aguardando autorização
            </p>
            {attempt.instructions && (
              <p className="text-[11px] text-slate-400">{attempt.instructions}</p>
            )}
            <a
              href={attempt.url}
              target="_blank"
              rel="noreferrer"
              className="block truncate rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-indigo-300 hover:bg-slate-800"
            >
              {attempt.url}
            </a>
            <p className="text-[11px] text-slate-500">
              Status: {attemptStatus ?? "pending"} — conclua no navegador; esta janela se
              atualiza sozinha.
            </p>
            <div className="flex justify-end">
              <button type="button" onClick={() => void cancelLogin()} className={BTN_GHOST}>
                cancelar
              </button>
            </div>
          </div>
        )}

        {error && (
          <Alert tone="danger" className="mt-3">
            {error}
          </Alert>
        )}
      </div>
    </div>
  );
}
