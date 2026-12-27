import { useState } from "react";
import { toast } from "sonner";
import { Check, FolderOpen, Minus, TriangleAlert } from "lucide-react";
import type { AppSettings, EnsureVaultResult, MemoryVaultStatus, VaultInspection } from "@orq-open/shared";
import { getJson, postJson, putJson } from "../api";
import { useApi } from "../hooks";
import { useOrqStore } from "../store/useOrqStore";
import { Alert, Badge, Spinner, type BadgeTone } from "./ui";
import { BTN_GHOST, INPUT_CLASS } from "./models/shared";
import { WorkflowEditor } from "./WorkflowEditor";
import { ConnectedAccountsSection } from "./ConnectedAccountsSection";

// Aba Configurações:
// 1. Memória persistente (Obsidian) — cofre do orq-open: caminho + status,
//    checklist da estrutura padrão, alteração de caminho com pré-visualização
//    passiva e botão "Garantir estrutura padrão" (idempotente: só cria o que
//    falta; cofres existentes são preservados).
// 2. Regras gerais dos agentes — texto opcional (teto 4000 chars) que entra
//    em TODOS os turnos de todos os agentes (chat manual e demandas) via
//    hot-reload da config isolada; não sobrescreve travas estruturais.
// 3. Fluxo de trabalho padrão — editor visual versionado (WorkflowEditor):
//    estágios/etapas com drag & drop, gates de aprovação e novo nome.
// 4. Contas conectadas — conexões externas isoladas (GitHub: tile compacto
//    que abre as opções/detalhes em modal); componente extraído para manter
//    esta aba enxuta.

type SettingsResponse = { settings: AppSettings; inspect: VaultInspection | null };

type PickFolderResult =
  | { path: string }
  | { cancelled: true }
  | { supported: false; error: string };

const STATUS_META: Record<MemoryVaultStatus, { label: string; tone: BadgeTone }> = {
  ok: { label: "ok", tone: "success" },
  missing: { label: "pasta não encontrada", tone: "warning" },
  not_writable: { label: "sem permissão de escrita", tone: "danger" },
  unconfigured: { label: "não configurado", tone: "neutral" },
};

export function SettingsTab() {
  const settings = useOrqStore((s) => s.snapshot?.settings);
  const hydrate = useOrqStore((s) => s.hydrate);

  // Inspeção passiva do caminho salvo (checklist da estrutura padrão).
  const api = useApi(() => getJson<SettingsResponse>("/api/settings"));

  // --- Seção 1: cofre ---
  const [changingPath, setChangingPath] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newInspection, setNewInspection] = useState<VaultInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [savingVault, setSavingVault] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [ensuring, setEnsuring] = useState(false);
  const [ensureResult, setEnsureResult] = useState<EnsureVaultResult | null>(null);

  // --- Seção 2: regras gerais ---
  // null = usuário ainda não editou (mostra o valor salvo do snapshot).
  const [rulesDraft, setRulesDraft] = useState<string | null>(null);
  const [savingRules, setSavingRules] = useState(false);
  const [rulesSavedFlash, setRulesSavedFlash] = useState(false);

  if (!settings) {
    return <p className="text-sm text-slate-400">carregando configurações…</p>;
  }

  const status = STATUS_META[settings.memoryVaultStatus];
  const items = api.data?.inspect?.items ?? [];

  const runInspectNew = async (candidate: string): Promise<void> => {
    const trimmed = candidate.trim();
    if (trimmed === "") {
      setNewInspection(null);
      setVaultError(null);
      return;
    }
    setInspecting(true);
    setVaultError(null);
    try {
      const result = await postJson<{ inspect: VaultInspection }>(
        "/api/settings/memory-vault/inspect",
        { path: trimmed },
      );
      setNewInspection(result.inspect);
      setVaultError(result.inspect.valid ? null : result.inspect.error);
    } catch (err) {
      setNewInspection(null);
      setVaultError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  const pickFolder = async (): Promise<void> => {
    setPicking(true);
    setVaultError(null);
    try {
      const result = await postJson<PickFolderResult>("/api/settings/pick-folder");
      if ("path" in result) {
        setNewPath(result.path);
        void runInspectNew(result.path);
      } else if ("error" in result) {
        setVaultError(result.error);
      }
      // cancelado: mantém o estado atual.
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const startChangePath = (): void => {
    setChangingPath(true);
    setNewPath(settings.memoryVaultPath ?? settings.defaultPortablePath);
    setNewInspection(null);
    setVaultError(null);
    void runInspectNew(settings.memoryVaultPath ?? settings.defaultPortablePath);
  };

  const saveNewPath = async (): Promise<void> => {
    setSavingVault(true);
    setVaultError(null);
    try {
      // PUT: teste real de escrita + estrutura idempotente no caminho novo.
      // A pasta anterior NÃO é apagada.
      await putJson<{ settings: AppSettings }>(
        "/api/settings/memory-vault",
        { path: newPath.trim() },
      );
      toast.success("Caminho do cofre atualizado");
      setChangingPath(false);
      setNewInspection(null);
      api.refresh();
      await hydrate();
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingVault(false);
    }
  };

  const ensureStructure = async (): Promise<void> => {
    setEnsuring(true);
    setVaultError(null);
    try {
      const result = await postJson<EnsureVaultResult & { settings: AppSettings }>(
        "/api/settings/memory-vault/ensure",
      );
      setEnsureResult(result);
      toast.success(
        result.created.length > 0
          ? `Estrutura garantida — ${result.created.length} itens criados`
          : "Estrutura já completa — nada foi alterado",
      );
      api.refresh();
      await hydrate();
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnsuring(false);
    }
  };

  // --- regras gerais ---
  const rulesValue = rulesDraft ?? settings.globalAgentRules;
  const overLimit = rulesValue.length > settings.globalAgentRulesMaxLength;

  const saveRules = async (rules: string): Promise<void> => {
    setSavingRules(true);
    try {
      await putJson<{ settings: AppSettings }>("/api/settings/agent-rules", { rules });
      setRulesDraft(null);
      setRulesSavedFlash(true);
      setTimeout(() => setRulesSavedFlash(false), 2_500);
      toast.success("Regras gerais salvas");
      await hydrate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingRules(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      {/* ---------- Seção 1: memória persistente ---------- */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-200">Memória persistente (Obsidian)</h2>
          <Badge tone={status.tone} dot>
            {status.label}
          </Badge>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-slate-400">
          Arquivos Markdown onde os agentes guardam decisões, arquitetura, armadilhas e
          preferências entre sessões.
        </p>

        <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2">
          <p className="text-[10px] uppercase tracking-wide text-slate-500">caminho atual</p>
          <p className="mt-0.5 break-all font-mono text-xs text-slate-200">
            {settings.memoryVaultPath ?? "(nenhum — configure pelo aviso de primeiro acesso)"}
          </p>
        </div>

        {/* Checklist da estrutura padrão (inspeção passiva do servidor). */}
        {items.length > 0 && (
          <ul className="mt-3 grid grid-cols-1 gap-1 sm:grid-cols-2">
            {items.map((item) => (
              <li key={item.name} className="flex items-center gap-2 text-xs">
                {item.present ? (
                  <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <Minus aria-hidden className="h-3.5 w-3.5 shrink-0 text-slate-600" />
                )}
                <span className={item.present ? "text-slate-300" : "text-slate-500"}>
                  {item.name}
                </span>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void ensureStructure()}
            disabled={ensuring || settings.memoryVaultPath === null}
            className={BTN_GHOST}
          >
            {ensuring ? (
              <span className="flex items-center gap-2">
                <Spinner /> verificando…
              </span>
            ) : (
              "Garantir estrutura padrão"
            )}
          </button>
          {!changingPath && (
            <button
              type="button"
              onClick={startChangePath}
              disabled={settings.memoryVaultPath === null}
              className={BTN_GHOST}
            >
              Alterar caminho…
            </button>
          )}
        </div>

        {ensureResult && (
          <Alert tone={ensureResult.created.length > 0 ? "success" : "info"} className="mt-3">
            {ensureResult.created.length > 0 && (
              <span>
                Criados: {ensureResult.created.join(", ")}.{" "}
              </span>
            )}
            Preservados: {ensureResult.preserved.length} itens existentes (nada foi sobrescrito).
          </Alert>
        )}

        {changingPath && (
          <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <label htmlFor="new-vault-path" className="text-xs font-medium text-slate-400">
              Novo caminho do cofre
            </label>
            <div className="mt-1 flex gap-2">
              <input
                id="new-vault-path"
                className={INPUT_CLASS}
                value={newPath}
                onChange={(event) => setNewPath(event.target.value)}
                onBlur={() => void runInspectNew(newPath)}
                placeholder="Ex.: D:\Cofres\meu-cofre"
                disabled={savingVault}
              />
              <button
                type="button"
                onClick={() => void pickFolder()}
                disabled={picking || savingVault}
                className={`${BTN_GHOST} flex shrink-0 items-center gap-2 whitespace-nowrap px-3`}
              >
                {picking ? <Spinner /> : <FolderOpen aria-hidden className="h-3.5 w-3.5" />}
                {picking ? "abrindo…" : "Escolher pasta…"}
              </button>
            </div>
            <p className="mt-2 text-[11px] text-slate-500">
              A pasta anterior não será apagada — apenas o novo caminho passa a ser usado.
            </p>

            {inspecting && (
              <p className="mt-2 flex items-center gap-2 text-xs text-slate-400">
                <Spinner /> analisando pasta…
              </p>
            )}
            {!inspecting && newInspection?.valid && newInspection.exists && newInspection.writable && (
              <Alert tone="success" className="mt-2">
                Pasta existente encontrada —{" "}
                {newInspection.items.filter((item) => item.present).length} itens padrão serão
                preservados.
              </Alert>
            )}
            {!inspecting && newInspection?.valid && !newInspection.exists && (
              <Alert tone="info" className="mt-2">
                Pasta ainda não existe — será criada com a estrutura padrão ao salvar.
              </Alert>
            )}
            {!inspecting && newInspection?.valid && newInspection.exists && !newInspection.writable && (
              <Alert tone="danger" className="mt-2">
                A pasta existe mas não tem permissão de escrita.
              </Alert>
            )}
            {vaultError && (
              <Alert
                tone="danger"
                className="mt-2"
                icon={<TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
              >
                {vaultError}
              </Alert>
            )}

            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setChangingPath(false);
                  setNewInspection(null);
                  setVaultError(null);
                }}
                disabled={savingVault}
                className={BTN_GHOST}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void saveNewPath()}
                disabled={savingVault || newPath.trim() === ""}
                className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 disabled:opacity-50"
              >
                {savingVault ? (
                  <span className="flex items-center gap-2">
                    <Spinner /> salvando…
                  </span>
                ) : (
                  "Salvar novo caminho"
                )}
              </button>
            </div>
          </div>
        )}

        {api.error && (
          <Alert tone="danger" className="mt-3">
            {api.error}
          </Alert>
        )}
      </section>

      {/* ---------- Seção 2: regras gerais dos agentes ---------- */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-200">Regras gerais dos agentes</h2>
          {rulesSavedFlash && (
            <Badge tone="success" dot>
              salvo
            </Badge>
          )}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          O texto entra em <span className="text-slate-400">todos os turnos de todos os agentes</span>{" "}
          (chat manual e demandas). Mantenha curto — guardrails invariantes; para contexto
          longo/histórico, use o cofre Obsidian. Não sobrescreve restrições de leitura nem
          gates de aprovação.
        </p>

        <textarea
          value={rulesValue}
          onChange={(event) => {
            setRulesDraft(event.target.value);
            setRulesSavedFlash(false);
          }}
          rows={6}
          disabled={savingRules}
          placeholder="Ex.: responder sempre em PT-BR; evitar dependências novas sem pedido…"
          className={`${INPUT_CLASS} resize-y font-mono text-xs leading-relaxed`}
        />
        <div className="mt-1 flex items-center justify-between">
          <span
            className={`text-[11px] ${overLimit ? "font-semibold text-rose-400" : "text-slate-500"}`}
          >
            {rulesValue.length} / {settings.globalAgentRulesMaxLength}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void saveRules("")}
              disabled={savingRules}
              className="text-[11px] text-slate-500 transition-colors hover:text-slate-300 disabled:opacity-40"
            >
              Limpar
            </button>
            <button
              type="button"
              onClick={() => void saveRules(rulesValue)}
              disabled={savingRules || overLimit || rulesValue === settings.globalAgentRules}
              className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 disabled:opacity-50"
            >
              {savingRules ? (
                <span className="flex items-center gap-2">
                  <Spinner /> salvando…
                </span>
              ) : (
                "Salvar regras"
              )}
            </button>
          </div>
        </div>
        {overLimit && (
          <Alert tone="danger" className="mt-2">
            Texto acima do limite de {settings.globalAgentRulesMaxLength} caracteres — reduza
            antes de salvar.
          </Alert>
        )}
      </section>

      {/* ---------- Seção 3: fluxo de trabalho padrão ---------- */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
        <h2 className="text-sm font-semibold text-slate-200">Fluxo de trabalho padrão</h2>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          Como as demandas avançam: estágios em sequência e etapas do mesmo estágio em
          paralelo. Gates de aprovação param o fluxo até a sua decisão.
        </p>
        <div className="mt-4">
          <WorkflowEditor />
        </div>
      </section>

      {/* ---------- Seção 4: contas conectadas ---------- */}
      <ConnectedAccountsSection />
    </div>
  );
}
