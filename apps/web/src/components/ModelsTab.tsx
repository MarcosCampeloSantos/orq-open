import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type {
  CatalogIntegration,
  ModelAccessProgress,
  ModelProviderCard,
  ModelsListResult,
  ModelsRefreshResult,
  OauthAttempt,
  OauthAttemptStatus,
  ProviderModel,
  ProviderTestResult,
} from "@orq-open/shared";
import { deleteJson, getJson, patchJson, postJson } from "../api";
import { useApi } from "../hooks";
import { useOrqStore } from "../store/useOrqStore";
import { confirmAction, promptAction } from "./confirm";
import { ErrorPanel } from "./OfficeTab";
import { Alert, Badge, Spinner } from "./ui";

// Aba Providers: cards derivados da fonte única (config isolada do projeto +
// catálogo do motor + metadados próprios). O que se cadastra aqui são
// PROVIDERS (endpoints/integrações) — os modelos vêm de dentro deles. O
// provider da base do motor vem cadastrado por padrão e não pode ser excluído;
// integrações sem credencial oferecem "Autenticar" (conta pelo navegador —
// device flow — ou chave de API). Ações: testar, configurar o contexto/saída
// de cada modelo, excluir o provider (só custom) e desconectar (integrações) —
// não há remoção por modelo (os modelos são gerenciados pelo endpoint).
// Detalhes dos modelos são automáticos (descobertos do endpoint no cadastro);
// o refresh renova o contexto — salvo quando configurado à mão (manual vence).
// Toda mutação termina com useOrqStore.getState().hydrate() + refresh dos
// cards; o motor aplica a config em ~2s (hot-reload) — nada aqui reinicia o
// motor.

type TestState = { loading: boolean; result: ProviderTestResult | null; error: string | null };

const EMPTY_TEST: TestState = { loading: false, result: null, error: null };

// Verificação de acesso em voo (por card): POST inicia + polling curto até
// o server concluir; ao final os modelos trazem `access` (badges de acesso:
// danger = sem acesso; success = ok ou "gratuito").
type AccessCheckState = { running: boolean; done: number; total: number };

// Motivos da verificação de acesso (códigos do server) -> rótulo do badge
// (curto: o sentido "sem acesso" já vem do tom danger e da tinta da linha).
const ACCESS_REASON_LABELS: Record<string, string> = {
  billing: "requer saldo",
  auth: "sem permissão",
  quota: "cota atingida",
  other: "sem acesso",
};

const INPUT_CLASS =
  "mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100";
const BTN_GHOST =
  "rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40";
const BTN_DANGER =
  "rounded-md border border-rose-400/25 px-2 py-1 text-xs text-rose-300/90 hover:bg-rose-400/10 disabled:opacity-40";

function formatTokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}K` : String(value);
}

// Origem nunca expõe o literal interno: custom vs integração.
function sourceLabel(card: ModelProviderCard): string {
  return card.source === "custom" ? "custom" : "integração";
}

// ------------------------------------------------------------------ helpers --

function LoadingLine({ text }: { text: string }) {
  return (
    <p className="flex items-center gap-2 text-sm text-slate-400">
      <Spinner />
      {text}
    </p>
  );
}

type IntegrationGroup = { integrationId: string; name: string; cards: ModelProviderCard[] };

// Agrupa cards pela integração de origem (na ordem de aparição). Provider
// custom (integrationId null) fica fora — é renderizado sozinho.
function groupByIntegration(cards: ModelProviderCard[]): IntegrationGroup[] {
  const groups: IntegrationGroup[] = [];
  const groupById = new Map<string, IntegrationGroup>();
  for (const card of cards) {
    if (!card.integrationId) continue;
    let group = groupById.get(card.integrationId);
    if (!group) {
      group = {
        integrationId: card.integrationId,
        name: card.integrationName ?? card.integrationId,
        cards: [],
      };
      groupById.set(card.integrationId, group);
      groups.push(group);
    }
    group.cards.push(card);
  }
  return groups;
}

// Ramificação da integração: os providers que ela carregou ficam sob um
// cabeçalho comum, ligados por conectores (árvore) — deixa claro que vieram
// todos da mesma origem e quantos são. A credencial é da integração inteira:
// um único "Desconectar" no cabeçalho (não por card).
function IntegrationBranch({
  group,
  onDisconnect,
  disconnecting,
  renderCard,
}: {
  group: IntegrationGroup;
  onDisconnect: () => void;
  disconnecting: boolean;
  renderCard: (card: ModelProviderCard) => ReactNode;
}) {
  const connected = group.cards.some((card) => card.hasApiKey);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 pb-2.5">
        <span aria-hidden className="h-2 w-2 rounded-full bg-indigo-400" />
        <p className="text-xs font-semibold text-slate-200">Integração {group.name}</p>
        <Badge tone="accent">{group.cards.length} provider(s)</Badge>
        <p className="text-[11px] text-slate-500">
          {connected
            ? "conectada — providers carregados automaticamente"
            : "sem credencial — autentique-se para liberar providers e modelos"}
        </p>
        {connected && (
          <button
            type="button"
            onClick={onDisconnect}
            disabled={disconnecting}
            className={`${BTN_DANGER} ml-auto`}
          >
            {disconnecting ? "desconectando…" : "Desconectar"}
          </button>
        )}
      </div>
      <div className="space-y-2">
        {group.cards.map((card, position) => {
          const isLast = position === group.cards.length - 1;
          return (
            <div key={card.id} className="relative pl-5">
              <span aria-hidden className="absolute -top-2 left-1.5 h-9 w-px bg-slate-700/70" />
              <span aria-hidden className="absolute left-1.5 top-7 h-px w-3.5 bg-slate-700/70" />
              {!isLast && (
                <span aria-hidden className="absolute bottom-0 left-1.5 top-7 w-px bg-slate-700/70" />
              )}
              {renderCard(card)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ModelsTab() {
  const models = useApi(() => getJson<ModelsListResult>("/api/models"));
  const [registerOpen, setRegisterOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const [editProvider, setEditProvider] = useState<ModelProviderCard | null>(null);
  const [editModel, setEditModel] = useState<{ card: ModelProviderCard; model: ProviderModel } | null>(
    null,
  );
  const [authCard, setAuthCard] = useState<ModelProviderCard | null>(null);
  // Janela "carregando providers" após conectar uma integração: o motor leva
  // ~2s para carregar os providers; a UI avisa e faz polling curto até os
  // cards novos aparecerem (o diff abaixo encerra assim que chegam).
  const [integrationLoading, setIntegrationLoading] = useState<{ id: string; tick: number } | null>(
    null,
  );
  // Integração com "Desconectar" em voo (o server espera o motor assentar
  // antes de responder — ~1-2s): botão desabilitado com rótulo de progresso.
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  // Verificações de acesso em voo (por provider custom).
  const [accessChecks, setAccessChecks] = useState<Record<string, AccessCheckState>>({});
  const prevProviderIds = useRef<Set<string> | null>(null);

  function startIntegrationLoading(integrationId: string) {
    setIntegrationLoading({ id: integrationId, tick: 0 });
  }

  // Polling curto enquanto os providers da integração recém-conectada chegam
  // (desiste após ~10s — o aviso da mutação permanece na tela).
  useEffect(() => {
    if (!integrationLoading) return;
    if (integrationLoading.tick >= 7) {
      setIntegrationLoading(null);
      toast.info(
        'se os providers da integração não aparecerem em instantes, use "Atualizar" para recarregar a lista',
      );
      return;
    }
    const timer = window.setTimeout(() => {
      models.refresh();
      setIntegrationLoading((current) =>
        current ? { ...current, tick: current.tick + 1 } : current,
      );
    }, 1_500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [integrationLoading]);

  // Diff de providers entre loads: novos providers de integração geram aviso
  // ("N providers novos carregados da integração X") e encerram o polling.
  useEffect(() => {
    const providers = models.data?.providers;
    if (!providers) return;
    const currentIds = new Set(providers.map((card) => card.id));
    const previousIds = prevProviderIds.current;
    prevProviderIds.current = currentIds;
    if (!previousIds || previousIds.size === 0) return; // primeiro load: sem diff
    const added = providers.filter((card) => !previousIds.has(card.id) && card.integrationId);
    if (added.length === 0) return;
    const byIntegration = new Map<string, { name: string; cards: ModelProviderCard[] }>();
    for (const card of added) {
      const key = card.integrationId as string;
      const entry = byIntegration.get(key) ?? { name: card.integrationName ?? key, cards: [] };
      entry.cards.push(card);
      byIntegration.set(key, entry);
    }
    const parts = [...byIntegration.values()].map(
      (entry) =>
        `${entry.cards.length === 1 ? "1 provider" : `${entry.cards.length} providers`} da integração '${entry.name}': ${entry.cards
          .map((card) => card.name)
          .join(", ")}`,
    );
    toast.success(
      `${added.length === 1 ? "1 provider novo carregado" : `${added.length} providers novos carregados`} — ${parts.join(" | ")}`,
    );
    setIntegrationLoading(null);
  }, [models.data]);

  // Toda mutação: feedback via toast + hidrata o snapshot global + atualiza os cards.
  function afterMutation(message: string) {
    toast.success(message);
    void useOrqStore.getState().hydrate();
    models.refresh();
  }

  // Botão "Atualizar": renova o tamanho do contexto dos modelos nos endpoints
  // locais (modelos novos entram automaticamente; modelos com contexto
  // configurado à mão mantêm o valor manual; ignora o cooldown do servidor)
  // + hidrata o snapshot global + recarrega os cards. A falha do refresh não
  // bloqueia: os cards são recarregados do último estado bom.
  async function refreshModels() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await postJson<ModelsRefreshResult>("/api/models/refresh", {});
    } catch {
      // best-effort: segue com o reload da listagem.
    } finally {
      setRefreshing(false);
    }
    void useOrqStore.getState().hydrate();
    models.refresh();
  }

  function setTestState(providerId: string, state: TestState) {
    setTestStates((current) => ({ ...current, [providerId]: state }));
  }

  async function runTest(providerId: string) {
    setTestState(providerId, { loading: true, result: null, error: null });
    try {
      const result = await postJson<ProviderTestResult>("/api/models/test", { providerId });
      setTestState(providerId, { loading: false, result, error: null });
    } catch (err) {
      setTestState(providerId, {
        loading: false,
        result: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Verificação de acesso: o server sonda cada modelo (requisição mínima) e
  // marca os que a conta atual não pode usar (informativo em vermelho). O
  // progresso é acompanhado por polling curto até concluir; ao final os cards
  // recarregam com os marcadores (persistidos no SQLite).
  async function runAccessCheck(providerId: string) {
    if (accessChecks[providerId]?.running) return;
    const url = `/api/models/${encodeURIComponent(providerId)}/check-access`;
    const clear = () =>
      setAccessChecks((current) => {
        const next = { ...current };
        delete next[providerId];
        return next;
      });
    setAccessChecks((current) => ({
      ...current,
      [providerId]: { running: true, done: 0, total: 0 },
    }));
    try {
      try {
        await postJson<{ started: true; total: number }>(url, {});
      } catch (err) {
        // Job já em voo no server (ex.: após reload da página): segue p/ polling.
        const progress = await getJson<ModelAccessProgress>(url);
        if (!progress.running) throw err;
      }
      for (let tick = 0; tick < 400; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const progress = await getJson<ModelAccessProgress>(url);
        setAccessChecks((current) => ({
          ...current,
          [providerId]: { running: progress.running, done: progress.done, total: progress.total },
        }));
        if (!progress.running) {
          clear();
          const summary = progress.summary;
          afterMutation(
            summary
              ? `acesso verificado — ${summary.ok} ok, ${summary.blocked} sem acesso, ${summary.unknown} falha(s) ao verificar`
              : "acesso verificado",
          );
          return;
        }
      }
      clear();
      toast.warning("verificação de acesso demorou demais — os marcadores nos modelos mostram o resultado");
    } catch (err) {
      clear();
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function patchProvider(card: ModelProviderCard, body: Record<string, unknown>, message: string) {
    try {
      await patchJson(`/api/models/${encodeURIComponent(card.id)}`, body);
      afterMutation(message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function removeProvider(card: ModelProviderCard) {
    const confirmed = await confirmAction({
      title: "Remover provider",
      message: `Remover o provider '${card.id}' e todos os seus modelos?`,
      confirmLabel: "Remover",
      danger: true,
    });
    if (!confirmed) return;
    try {
      const result = await deleteJson<{ deleted: true; affectedAgents: number }>(
        `/api/models/${encodeURIComponent(card.id)}`,
      );
      afterMutation(
        `provider removido${
          result.affectedAgents > 0 ? ` — ${result.affectedAgents} agente(s) atualizados` : ""
        }`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  // As credenciais pertencem à INTEGRAÇÃO (todos os cards do grupo a
  // compartilham) — por isso o "Desconectar" é único, no cabeçalho do grupo.
  async function disconnectIntegration(integrationId: string, name: string) {
    const confirmed = await confirmAction({
      title: `Desconectar a integração '${name}'?`,
      message: "As credenciais conectadas serão removidas.",
      confirmLabel: "Desconectar",
      danger: true,
    });
    if (!confirmed) return;
    setDisconnectingId(integrationId);
    try {
      const result = await deleteJson<{ ok: true; removed: number }>(
        `/api/models/disconnect/${encodeURIComponent(integrationId)}`,
      );
      afterMutation(`credenciais removidas (${result.removed})`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnectingId(null);
    }
  }

  const data = models.data;
  const groups = data ? groupByIntegration(data.providers) : [];
  const renderedGroupIds = new Set<string>();

  function renderCard(card: ModelProviderCard) {
    return (
      <ProviderCard
        key={card.id}
        card={card}
        test={testStates[card.id] ?? EMPTY_TEST}
        accessCheck={accessChecks[card.id]}
        onTest={() => void runTest(card.id)}
        onCheckAccess={() => void runAccessCheck(card.id)}
        onToggleEnabled={(enabled) =>
          void patchProvider(
            card,
            { enabled },
            enabled ? `provider '${card.id}' ativado` : `provider '${card.id}' desabilitado`,
          )
        }
        onConcurrency={(value) =>
          void patchProvider(card, { maxConcurrency: value }, `concorrência de '${card.id}' = ${value}`)
        }
        onEditProvider={() => setEditProvider(card)}
        onEditModel={(model) => setEditModel({ card, model })}
        onRemoveProvider={() => void removeProvider(card)}
        onAuthenticate={() => setAuthCard(card)}
      />
    );
  }

  return (
    <section className="space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Providers</h2>
          <p className="text-sm text-slate-400">
            Providers que disponibilizam modelos para os agentes — fonte única do projeto
          </p>
        </div>
        <div className="flex items-center gap-2">
          {models.loading && data && (
            <span className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <Spinner />
              atualizando lista…
            </span>
          )}
          <button
            type="button"
            onClick={() => void refreshModels()}
            disabled={refreshing}
            className={BTN_GHOST}
            title="Renovar o contexto dos modelos nos endpoints locais (modelos novos entram sozinhos; configurados à mão mantêm o valor manual) e recarregar a lista"
          >
            {refreshing ? "atualizando…" : "Atualizar"}
          </button>
          <button
            type="button"
            onClick={() => setRegisterOpen(true)}
            className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
          >
            + Cadastrar provider
          </button>
        </div>
      </header>

      {integrationLoading && (
        <Alert tone="info" icon={<Spinner className="mt-0.5" />}>
          Integração conectada — os providers serão carregados automaticamente em instantes…
        </Alert>
      )}

      {data && !data.engineOnline && (
        <Alert tone="warning">
          Motor de execução indisponível no momento — exibindo o último estado conhecido.
        </Alert>
      )}

      {models.loading && !data && (
        <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3 text-sm text-slate-400">
          <Spinner className="h-4 w-4" />
          <span>carregando providers…</span>
        </div>
      )}
      {models.error && <ErrorPanel message={models.error} onRetry={models.refresh} />}

      {data && (
        <div className="space-y-3">
          {data.providers.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-700 p-8 text-center text-sm text-slate-500">
              Nenhum provider visível. Use "+ Cadastrar provider" para adicionar um endpoint
              custom ou conectar uma integração por chave de API.
            </div>
          )}
          {data.providers.map((card) => {
            if (!card.integrationId) return renderCard(card);
            if (renderedGroupIds.has(card.integrationId)) return null;
            renderedGroupIds.add(card.integrationId);
            const group = groups.find((item) => item.integrationId === card.integrationId);
            if (!group) return renderCard(card);
            return (
              <IntegrationBranch
                key={group.integrationId}
                group={group}
                onDisconnect={() => void disconnectIntegration(group.integrationId, group.name)}
                disconnecting={disconnectingId === group.integrationId}
                renderCard={renderCard}
              />
            );
          })}
        </div>
      )}

      {registerOpen && (
        <RegisterProviderModal
          onClose={() => setRegisterOpen(false)}
          onDone={(message, meta) => {
            setRegisterOpen(false);
            if (meta?.integrationId) startIntegrationLoading(meta.integrationId);
            afterMutation(message);
          }}
        />
      )}

      {editProvider && (
        <EditProviderModal
          card={editProvider}
          onClose={() => setEditProvider(null)}
          onSaved={(message) => {
            setEditProvider(null);
            afterMutation(message);
          }}
        />
      )}

      {editModel && (
        <EditModelLimitsModal
          providerId={editModel.card.id}
          model={editModel.model}
          onClose={() => setEditModel(null)}
          onSaved={(message) => {
            setEditModel(null);
            afterMutation(message);
          }}
        />
      )}

      {authCard && (
        <AuthenticateModal
          card={authCard}
          onClose={() => setAuthCard(null)}
          onDone={(message) => {
            const integrationId = authCard.integrationId;
            setAuthCard(null);
            if (integrationId) startIntegrationLoading(integrationId);
            afterMutation(message);
          }}
        />
      )}
    </section>
  );
}

function ProviderCard({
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

// ---------------------------------------------------------------- cadastro --

type RegisterMode = "custom" | "integracao";

function RegisterProviderModal({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (message: string, meta?: { integrationId?: string }) => void;
}) {
  const [mode, setMode] = useState<RegisterMode>("custom");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">Cadastrar provider</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="mb-4 flex items-center gap-2">
          {(
            [
              ["custom", "Endpoint custom (URL)"],
              ["integracao", "Integração (API key)"],
            ] as [RegisterMode, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              className={`rounded-md px-3 py-1.5 text-xs ${
                mode === value
                  ? "bg-indigo-500/20 text-indigo-300"
                  : "text-slate-400 hover:bg-slate-800"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {mode === "custom" ? (
          <CustomRegisterForm onDone={onDone} />
        ) : (
          <IntegrationRegisterForm onDone={onDone} />
        )}

        <p className="mt-4 text-[10px] text-slate-500">
          Providers de integração também podem ser autenticados direto no card (botão
          "Autenticar") — conta pelo navegador ou chave de API.
        </p>
      </div>
    </div>
  );
}

function CustomRegisterForm({ onDone }: { onDone: (message: string) => void }) {
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [protocol, setProtocol] = useState<"openai-compatible" | "anthropic-compatible">(
    "openai-compatible",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Cadastro 100% automático: o servidor testa a connectivity, descobre os
  // modelos do endpoint e registra TODOS com os detalhes reais — sem seleção
  // nem edição manual.
  async function register() {
    setSaving(true);
    setError(null);
    try {
      const result = await postJson<{ ok: true; id: string; models: string[] }>("/api/models/custom", {
        name: name.trim() === "" ? undefined : name.trim(),
        baseUrl,
        apiKey: apiKey === "" ? null : apiKey,
        protocol,
      });
      onDone(
        `endpoint '${result.id}' cadastrado — ${result.models.length} modelo(s) descoberto(s) automaticamente; o motor aplica a config em ~2s`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="block text-xs text-slate-400">
          Nome (opcional)
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="ex.: Meu endpoint local"
            className={INPUT_CLASS}
          />
        </label>
        <label className="block text-xs text-slate-400">
          Protocolo
          <select
            value={protocol}
            onChange={(event) => setProtocol(event.target.value as typeof protocol)}
            className={INPUT_CLASS}
          >
            <option value="openai-compatible">openai-compatible</option>
            <option value="anthropic-compatible">anthropic-compatible</option>
          </select>
        </label>
      </div>
      <label className="block text-xs text-slate-400">
        URL base *
        <input
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder="http://127.0.0.1:8080/v1"
          className={INPUT_CLASS}
        />
      </label>
      <label className="block text-xs text-slate-400">
        Chave de API (opcional)
        <input
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="deixe vazio se o endpoint não exigir"
          className={INPUT_CLASS}
        />
      </label>

      <p className="text-[11px] text-slate-500">
        Cadastro automático: o endpoint é testado e todos os modelos descobertos entram com os
        detalhes reais (nome, saída, imagens, reasoning). Depois, cada modelo pode ter o contexto e
        a saída configurados à mão (botão "editar") — o manual vence o refresh; sem configuração
        manual, o contexto é renovado pelo botão "Atualizar".
      </p>

      {error && (
        <Alert tone="danger">{error}</Alert>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void register()}
          disabled={saving || baseUrl.trim() === ""}
          className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {saving ? "cadastrando…" : "Cadastrar endpoint"}
        </button>
      </div>
    </div>
  );
}

function IntegrationRegisterForm({
  onDone,
}: {
  onDone: (message: string, meta?: { integrationId?: string }) => void;
}) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const catalog = useApi(
    () =>
      getJson<{ total: number; data: CatalogIntegration[] }>(
        `/api/models/catalog?q=${encodeURIComponent(term)}&limit=50`,
      ),
    [term],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function connect(integration: CatalogIntegration) {
    const key = await promptAction({
      title: `Chave de API para '${integration.name}'`,
      type: "password",
      placeholder: "cole a chave de API",
      confirmLabel: "Conectar",
    });
    if (!key) return;
    setBusyId(integration.id);
    setError(null);
    try {
      await postJson(`/api/models/connect/${encodeURIComponent(integration.id)}`, { key });
      onDone(`integração '${integration.id}' conectada`, { integrationId: integration.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function disconnect(integration: CatalogIntegration) {
    setBusyId(integration.id);
    setError(null);
    try {
      const result = await deleteJson<{ ok: true; removed: number }>(
        `/api/models/disconnect/${encodeURIComponent(integration.id)}`,
      );
      onDone(`integração '${integration.id}' desconectada (${result.removed} credencial(is) removida(s))`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setTerm(query);
        }}
        className="flex gap-2"
      >
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="buscar integração (id ou nome)…"
          className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
        />
        <button
          type="submit"
          className="rounded-md border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
        >
          Buscar
        </button>
      </form>

      {error && (
        <Alert tone="danger">{error}</Alert>
      )}

      {catalog.loading && <LoadingLine text="carregando catálogo…" />}
      {catalog.error && <p className="text-xs text-red-300">{catalog.error}</p>}

      {catalog.data && (
        <>
          <p className="text-xs text-slate-500">
            exibindo {catalog.data.data.length} de {catalog.data.total} integração(ões)
          </p>
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {catalog.data.data.map((integration) => (
              <div
                key={integration.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-xs font-semibold text-slate-200">{integration.name}</p>
                    <span className="font-mono text-[10px] text-slate-500">{integration.id}</span>
                    {integration.connected && <Badge tone="success">conectada</Badge>}
                  </div>
                  <p className="mt-0.5 text-[10px] text-slate-500">
                    métodos: {integration.methods.join(", ") || "—"}
                  </p>
                </div>
                {integration.connected ? (
                  <button
                    type="button"
                    disabled={busyId === integration.id}
                    onClick={() => void disconnect(integration)}
                    className={BTN_DANGER}
                  >
                    {busyId === integration.id ? "desconectando…" : "desconectar"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyId === integration.id || !integration.supportsKey}
                    onClick={() => void connect(integration)}
                    className={BTN_GHOST}
                    title={
                      integration.supportsKey
                        ? "conectar com chave de API"
                        : "integração sem suporte a chave de API"
                    }
                  >
                    {busyId === integration.id ? "conectando…" : "conectar"}
                  </button>
                )}
              </div>
            ))}
            {catalog.data.data.length === 0 && (
              <p className="rounded-lg border border-dashed border-slate-700 p-4 text-center text-xs text-slate-500">
                Nenhuma integração encontrada para "{term}".
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- autenticação --

// Autenticação de provider de integração sem credencial: login por conta pelo
// navegador (device flow — o motor resolve sozinho, mode "auto"; a UI só
// acompanha o status da tentativa) ou chave de API. Os métodos disponíveis
// vêm do catálogo da integração (genérico — nenhum id de marca fixo).
function AuthenticateModal({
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

// ------------------------------------------------------------------ edições --

function EditProviderModal({
  card,
  onClose,
  onSaved,
}: {
  card: ModelProviderCard;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [name, setName] = useState(card.name);
  const [baseUrl, setBaseUrl] = useState(card.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await patchJson(`/api/models/${encodeURIComponent(card.id)}`, {
        name,
        baseUrl,
        // undefined preserva a chave atual; null remove.
        apiKey: clearKey ? null : apiKey === "" ? undefined : apiKey,
      });
      onSaved(`provider '${card.id}' atualizado — o motor aplica a config em ~2s`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">Editar provider — {card.id}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="space-y-3">
          <label className="block text-xs text-slate-400">
            Nome
            <input value={name} onChange={(event) => setName(event.target.value)} className={INPUT_CLASS} />
          </label>
          <label className="block text-xs text-slate-400">
            URL base
            <input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="block text-xs text-slate-400">
            Chave de API
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              disabled={clearKey}
              placeholder={card.hasApiKey ? "definida — deixe vazio para manter" : "opcional"}
              className={`${INPUT_CLASS} disabled:opacity-50`}
            />
          </label>
          {card.hasApiKey && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={clearKey}
                onChange={(event) => setClearKey(event.target.checked)}
              />
              remover a chave atual
            </label>
          )}
        </div>

        {error && (
          <Alert tone="danger" className="mt-3">
            {error}
          </Alert>
        )}

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || name.trim() === "" || baseUrl.trim() === ""}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : "Salvar alterações"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Configuração manual do tamanho do contexto e da saída de um modelo. O valor
// gravado vence o refresh ("manual vence"); modelos novos seguem registrando
// com os defaults do endpoint.
function EditModelLimitsModal({
  providerId,
  model,
  onClose,
  onSaved,
}: {
  providerId: string;
  model: ProviderModel;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [context, setContext] = useState(String(model.contextLimit));
  const [output, setOutput] = useState(String(model.outputLimit));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const contextLimit = Number(context);
    const outputLimit = Number(output);
    if (
      !Number.isInteger(contextLimit) ||
      contextLimit < 1 ||
      !Number.isInteger(outputLimit) ||
      outputLimit < 1
    ) {
      setError("contexto e saída devem ser inteiros positivos");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await patchJson(
        `/api/models/${encodeURIComponent(providerId)}/${encodeURIComponent(model.id)}`,
        { contextLimit, outputLimit },
      );
      onSaved(`limites de '${model.id}' atualizados — o motor aplica a config em ~2s`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">
            Editar modelo — <span className="font-mono">{model.id}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="block text-xs text-slate-400">
            Contexto (tokens)
            <input
              type="number"
              min={1}
              value={context}
              onChange={(event) => setContext(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="block text-xs text-slate-400">
            Saída (tokens)
            <input
              type="number"
              min={1}
              value={output}
              onChange={(event) => setOutput(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
        </div>

        <p className="mt-3 text-[11px] text-slate-500">
          Manual vence: o botão "Atualizar" não sobrescreve o contexto deste modelo. Modelos novos
          são registrados com os valores do endpoint.
        </p>

        {error && (
          <Alert tone="danger" className="mt-3">
            {error}
          </Alert>
        )}

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : "Salvar limites"}
          </button>
        </div>
      </div>
    </div>
  );
}