import { useState } from "react";
import type { ModelProviderCard, ProviderModel } from "@orq-open/shared";
import { Alert, Badge } from "../ui";
import {
  ACCESS_REASON_LABELS,
  BTN_DANGER,
  BTN_GHOST,
  formatTokens,
  sourceLabel,
  type AccessCheckState,
  type TestState,
} from "./shared";

export function ProviderCard({
  card,
  test,
  accessCheck,
  onTest,
  onCheckAccess,
  onToggleEnabled,
  onConcurrency,
  onEditProvider,
  onEditModel,
  onRemoveProvider,
  onAuthenticate,
}: {
  card: ModelProviderCard;
  test: TestState;
  accessCheck?: AccessCheckState;
  onTest: () => void;
  onCheckAccess: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onConcurrency: (value: number) => void;
  onEditProvider: () => void;
  onEditModel: (model: ProviderModel) => void;
  onRemoveProvider: () => void;
  onAuthenticate: () => void;
}) {
  const [concurrencyDraft, setConcurrencyDraft] = useState(String(card.maxConcurrency));
  // Modelos que o endpoint expõe mas o motor mantém bloqueados até autenticar
  // (builtin sem credencial): exibidos desabilitados na lista.
  const blockedCount = card.models.filter((model) => model.available === false).length;
  // Modelos marcados pela verificação de acesso: a conta atual não pode usá-los.
  const accessBlockedCount = card.models.filter(
    (model) => model.access?.status === "blocked",
  ).length;

  function commitConcurrency() {
    const value = Number(concurrencyDraft);
    if (!Number.isInteger(value) || value < 1) {
      setConcurrencyDraft(String(card.maxConcurrency));
      return;
    }
    if (value !== card.maxConcurrency) onConcurrency(value);
  }

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-semibold">{card.name}</p>
          <span className="font-mono text-[10px] text-slate-500">{card.id}</span>
          <Badge tone="neutral">{sourceLabel(card)}</Badge>
          <Badge tone={card.kind === "local" ? "cyan" : "violet"}>
            {card.kind === "local" ? "Local" : "Nuvem"}
          </Badge>
          <Badge tone={card.hasApiKey ? "success" : "neutral"}>
            {card.source === "custom"
              ? card.hasApiKey
                ? "chave definida"
                : "sem chave"
              : card.hasApiKey
                ? "autenticado"
                : "não autenticado"}
          </Badge>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-300">
            <input
              type="checkbox"
              checked={card.enabled}
              onChange={(event) => onToggleEnabled(event.target.checked)}
            />
            ativo
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
            máx. concorrente
            <input
              type="number"
              min={1}
              value={concurrencyDraft}
              onChange={(event) => setConcurrencyDraft(event.target.value)}
              onBlur={commitConcurrency}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitConcurrency();
              }}
              className="w-16 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
            />
          </label>
        </div>
      </div>

      <p className="mt-1 font-mono text-[11px] text-slate-500">{card.group ?? card.baseUrl ?? "—"}</p>

      {!card.editable && !card.hasApiKey && card.integrationId && (
        <Alert tone="warning" className="mt-2">
          {blockedCount > 0
            ? `Sem credencial conectada — ${blockedCount} modelo(s) ficam desabilitados até autenticar (conta ou chave de API).`
            : "Sem credencial conectada — autentique-se para usar os modelos deste provider."}
        </Alert>
      )}

      {accessBlockedCount > 0 && (
        <Alert tone="warning" className="mt-2">
          {accessBlockedCount} modelo(s) sem acesso com a conta/credencial atual — saldo, cota ou
          permissão (o motivo aparece no badge de cada modelo).
        </Alert>
      )}

      <div className="mt-3 max-h-72 space-y-1.5 overflow-y-auto pr-1">
        {card.models.length === 0 && (
          <p className="text-[11px] text-slate-500">nenhum modelo carregado ainda</p>
        )}
        {card.models.map((model) => {
          const blocked = model.available === false;
          const access = model.access;
          const accessBlocked = access?.status === "blocked";
          return (
            <div
              key={model.id}
              className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                blocked
                  ? "border-slate-800/60 bg-slate-950/40"
                  : accessBlocked
                    ? "border-rose-400/15 bg-rose-400/[0.04]"
                    : "border-slate-800 bg-slate-950/60"
              }`}
              title={
                blocked
                  ? "Bloqueado até autenticar (conta ou chave de API) — sem credencial o motor só expõe os gratuitos"
                  : accessBlocked
                    ? (access?.detail ?? "A conta/credencial atual não pode usar este modelo")
                    : undefined
              }
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`font-mono text-xs ${
                      blocked ? "text-slate-500" : accessBlocked ? "text-rose-200/80" : "text-slate-200"
                    }`}
                  >
                    {model.id}
                  </span>
                  <span className="text-[11px] text-slate-400">{model.name}</span>
                  {blocked && <Badge tone="warning">requer autenticação</Badge>}
                  {accessBlocked && (
                    <Badge tone="danger">
                      {ACCESS_REASON_LABELS[access?.reason ?? ""] ?? "sem acesso"}
                    </Badge>
                  )}
                  {access?.status === "ok" && access?.reason === "free_engine" && (
                    <Badge
                      tone="success"
                      title={
                        access.detail ??
                        "Gratuito — via motor OpenCode (funciona no app); chamada direta de API é bloqueada pelo gateway."
                      }
                    >
                      gratuito
                    </Badge>
                  )}
                  {access?.status === "unknown" && (
                    <Badge tone="neutral" title={access.detail}>
                      falha ao verificar
                    </Badge>
                  )}
                </div>
                {!blocked && (
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-slate-500">
                    <span>ctx {formatTokens(model.contextLimit)}</span>
                    <span>saída {formatTokens(model.outputLimit)}</span>
                    {model.supportsImages && <span>imagem</span>}
                    {model.reasoningEfforts.length > 0 && (
                      <span>reasoning: {model.reasoningEfforts.join(", ")}</span>
                    )}
                  </div>
                )}
              </div>
              {card.editable && (
                <button
                  type="button"
                  onClick={() => onEditModel(model)}
                  className={BTN_GHOST}
                  title="Configurar o tamanho do contexto e da saída (manual vence o refresh)"
                >
                  editar
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button type="button" onClick={onTest} disabled={test.loading} className={BTN_GHOST}>
            {test.loading ? "testando…" : "Testar"}
          </button>
          {card.source === "custom" && (
            <button
              type="button"
              onClick={onCheckAccess}
              disabled={accessCheck?.running}
              className={BTN_GHOST}
              title="Sonda cada modelo com uma requisição mínima (1 token) para identificar os que a conta atual não pode usar — pode consumir uma fração de cota/créditos"
            >
              {accessCheck?.running
                ? `verificando… ${accessCheck.done}/${accessCheck.total}`
                : "Verificar acesso"}
            </button>
          )}
          {test.error && <span className="truncate text-[11px] text-rose-300/90">{test.error}</span>}
          {test.result && (
            <span
              className={`truncate text-[11px] ${test.result.ok ? "text-emerald-300/90" : "text-rose-300/90"}`}
            >
              {test.result.ok
                ? `ok · ${test.result.latencyMs}ms · ${test.result.discoveredModels.length} modelo(s) descoberto(s)`
                : (test.result.error ?? "falhou")}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {card.editable && (
            <button type="button" onClick={onEditProvider} className={BTN_GHOST}>
              Editar provider
            </button>
          )}
          {card.removable && (
            <button type="button" onClick={onRemoveProvider} className={BTN_DANGER}>
              Remover
            </button>
          )}
          {!card.editable && !card.hasApiKey && card.integrationId && (
            <button
              type="button"
              onClick={onAuthenticate}
              className="rounded-md bg-indigo-500 px-2 py-1 text-xs font-semibold text-white hover:bg-indigo-400"
            >
              Autenticar
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
