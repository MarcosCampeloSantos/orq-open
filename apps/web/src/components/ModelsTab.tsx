import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  ModelAccessProgress,
  ModelProviderCard,
  ModelsListResult,
  ModelsRefreshResult,
  ProviderModel,
  ProviderTestResult,
} from "@orq-open/shared";
import { deleteJson, getJson, patchJson, postJson } from "../api";
import { useApi } from "../hooks";
import { useOrqStore } from "../store/useOrqStore";
import { confirmAction } from "./confirm";
import { ErrorPanel } from "./OfficeTab";
import { Alert, Spinner } from "./ui";
import { AuthenticateModal } from "./models/AuthenticateModal";
import { EditModelLimitsModal } from "./models/EditModelLimitsModal";
import { EditProviderModal } from "./models/EditProviderModal";
import { IntegrationBranch } from "./models/IntegrationBranch";
import { ProviderCard } from "./models/ProviderCard";
import { RegisterProviderModal } from "./models/RegisterProviderModal";
import {
  BTN_GHOST,
  EMPTY_TEST,
  groupByIntegration,
  type AccessCheckState,
  type TestState,
} from "./models/shared";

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
//
// Fatia modular (zero mudança de comportamento): card, ramificação da
// integração e modais vivem em ./models/; este arquivo fica com a orquestração
// (estado, mutações, polling e composição).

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
