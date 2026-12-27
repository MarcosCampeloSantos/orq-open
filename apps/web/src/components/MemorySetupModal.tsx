import { useState } from "react";
import { toast } from "sonner";
import { FolderOpen, TriangleAlert } from "lucide-react";
import type { AppSettings, VaultInspection } from "@orq-open/shared";
import { putJson, postJson } from "../api";
import { useOrqStore } from "../store/useOrqStore";
import { Alert, Spinner } from "./ui";
import { BTN_GHOST, INPUT_CLASS } from "./models/shared";

// Modal bloqueante de primeiro acesso (cofre Obsidian):
// - Sem botão fechar, não fecha com Esc nem com clique fora — a única saída é
//   salvar um caminho válido;
// - Foco exclusivo no cofre (regras gerais ficam na aba Configurações);
// - A pré-visualização (inspect) é 100% passiva no servidor: nada é criado
//   antes de o usuário salvar.
// Renderizado pelo App somente quando o snapshot já hidratou e o cofre ainda
// não está configurado (sem flash durante F5).

type PutVaultResult = {
  settings: AppSettings;
  created: string[];
  preserved: string[];
  inspect: VaultInspection;
};

type PickFolderResult =
  | { path: string }
  | { cancelled: true }
  | { supported: false; error: string };

export function MemorySetupModal() {
  const settings = useOrqStore((s) => s.snapshot?.settings);
  const hydrate = useOrqStore((s) => s.hydrate);

  const [path, setPath] = useState("");
  const [inspection, setInspection] = useState<VaultInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!settings) return null;

  const runInspect = async (candidate: string): Promise<void> => {
    const trimmed = candidate.trim();
    if (trimmed === "") {
      setInspection(null);
      setError(null);
      return;
    }
    setInspecting(true);
    setError(null);
    try {
      const result = await postJson<{ inspect: VaultInspection }>(
        "/api/settings/memory-vault/inspect",
        { path: trimmed },
      );
      setInspection(result.inspect);
      if (!result.inspect.valid) setError(result.inspect.error);
      else setError(null);
    } catch (err) {
      setInspection(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  const pickFolder = async (): Promise<void> => {
    setPicking(true);
    setError(null);
    try {
      const result = await postJson<PickFolderResult>("/api/settings/pick-folder");
      if ("path" in result) {
        setPath(result.path);
        void runInspect(result.path);
      }
      // { cancelled: true }: usuário fechou o diálogo — mantém o estado atual.
      // { supported: false, error }: mostra o motivo sem derrubar a UI.
      else if ("error" in result) setError(result.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const useDefaultPath = (): void => {
    setPath(settings.defaultPortablePath);
    void runInspect(settings.defaultPortablePath);
  };

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      // PUT valida com teste real de escrita e cria a estrutura padrão
      // idempotente (cofres existentes são preservados).
      const result = await putJson<PutVaultResult>("/api/settings/memory-vault", {
        path: path.trim(),
      });
      toast.success(
        result.created.length > 0
          ? `Cofre configurado — ${result.created.length} itens criados`
          : "Cofre configurado — estrutura existente preservada",
      );
      await hydrate(); // snapshot novo -> o App deixa de renderizar o modal
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const standardPresent = inspection?.items.filter((item) => item.present).length ?? 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/95 p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Configuração da memória persistente"
    >
      <div className="w-full max-w-xl rounded-xl border border-slate-800 bg-slate-900 p-6 shadow-2xl">
        <h2 className="text-lg font-bold tracking-tight">Memória persistente do orq-open</h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          Os agentes guardam decisões, arquitetura, armadilhas e preferências em arquivos
          Markdown (<code className="text-slate-300">.md</code>) compatíveis com o Obsidian —
          assim o conhecimento atravessa as sessões. Escolha a pasta do seu cofre:
        </p>

        <ul className="mt-3 space-y-1 text-xs text-slate-400">
          <li>
            <code className="text-slate-300">indice.md</code> — mapa do cofre (leitura em 1 passo)
          </li>
          <li>
            <code className="text-slate-300">global/</code> — preferências, ambiente e decisões
            globais
          </li>
          <li>
            <code className="text-slate-300">projetos/</code> — notas por projeto
          </li>
          <li>
            <code className="text-slate-300">referencias/</code> — playbooks e material de apoio
          </li>
          <li>
            <code className="text-slate-300">arquivo/</code> — histórico
          </li>
        </ul>
        <p className="mt-3 text-xs text-slate-500">
          Cofres já existentes são preservados: nada é sobrescrito — apenas o que falta é criado.
        </p>

        <div className="mt-5">
          <label htmlFor="vault-path" className="text-xs font-medium text-slate-400">
            Pasta do cofre (caminho absoluto)
          </label>
          <div className="mt-1 flex gap-2">
            <input
              id="vault-path"
              className={INPUT_CLASS}
              value={path}
              onChange={(event) => setPath(event.target.value)}
              onBlur={() => void runInspect(path)}
              placeholder="Ex.: D:\Cofres\meu-cofre"
              disabled={saving}
              autoFocus
            />
            <button
              type="button"
              onClick={() => void pickFolder()}
              disabled={picking || saving}
              className={`${BTN_GHOST} flex shrink-0 items-center gap-2 whitespace-nowrap px-3`}
            >
              {picking ? <Spinner /> : <FolderOpen aria-hidden className="h-3.5 w-3.5" />}
              {picking ? "abrindo…" : "Escolher pasta…"}
            </button>
          </div>
          <button
            type="button"
            onClick={useDefaultPath}
            disabled={saving}
            className="mt-2 text-xs text-indigo-300/90 transition-colors hover:text-indigo-200 disabled:opacity-40"
          >
            Usar pasta local padrão
          </button>
        </div>

        {inspecting && (
          <p className="mt-3 flex items-center gap-2 text-xs text-slate-400">
            <Spinner /> analisando pasta…
          </p>
        )}

        {!inspecting && inspection?.valid && inspection.exists && inspection.writable && (
          <Alert tone="success" className="mt-3">
            Pasta existente encontrada — {standardPresent}{" "}
            {standardPresent === 1 ? "item padrão será preservado" : "itens padrão serão preservados"}
            .
          </Alert>
        )}
        {!inspecting && inspection?.valid && !inspection.exists && (
          <Alert tone="info" className="mt-3">
            Pasta ainda não existe — será criada com a estrutura padrão ao salvar.
          </Alert>
        )}
        {!inspecting && inspection?.valid && inspection.exists && !inspection.writable && (
          <Alert tone="danger" className="mt-3">
            A pasta existe mas não tem permissão de escrita — escolha outra pasta ou ajuste as
            permissões.
          </Alert>
        )}
        {error && (
          <Alert
            tone="danger"
            className="mt-3"
            icon={<TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
          >
            {error}
          </Alert>
        )}

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || path.trim() === ""}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? (
              <span className="flex items-center gap-2">
                <Spinner /> salvando…
              </span>
            ) : (
              "Salvar e continuar"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
