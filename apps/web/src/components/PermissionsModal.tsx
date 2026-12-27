import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { BadgeCheck, HelpCircle, MessageSquare, ShieldAlert, ShieldCheck, Trash2, TriangleAlert, X } from "lucide-react";
import type { SavedPermission } from "@orq-open/shared";
import { deleteJson, getJson } from "../api";
import { useOrqStore } from "../store/useOrqStore";
import { Alert, Spinner } from "./ui";
import { confirmAction } from "./confirm";

// Modal de permissões salvas ("Permitir sempre") + interações pendentes —
// aberto pelo botão Permissões do Escritório (OfficeTab).
// - Bloco "Aguardando resposta agora": permissões, perguntas e aprovações
//   pendentes por agente (vivo via useOrqStore — SSE mantém atualizado com o
//   modal aberto); cada item tem "Abrir chat" que fecha o modal e abre o chat
//   do agente (onOpenChat do OfficeTab). Some quando nada está pendente;
// - Lista de permissões salvas: GET /api/permissions/saved (o servidor agrega
//   workspace + repoPath das demandas com dedup por id), agrupada por pasta do
//   projeto (caminho em monospace);
// - Remoção com confirmação (confirmAction danger) + toast de sucesso;
//   DELETE com ?directory= do item: o servidor sabe onde buscar;
// - Fecha com Esc, clique no fundo ou o X (componente montado só quando
//   aberto — o OfficeTab controla a visibilidade).

type SavedListResponse = { permissions: SavedPermission[] };

// Rótulo do grupo quando o item vem sem pasta (defensivo — o servidor sempre
// preenche directory a partir dos locations consultados).
const NO_DIRECTORY_LABEL = "local padrão";

type PendingKind = "permissao" | "pergunta" | "aprovacao";

type PendingRow = { key: string; kind: PendingKind; title: string };

type PendingGroup = { agentId: string; rows: PendingRow[] };

// Metadados visuais por tipo de interação (mesma família de cores dos cards
// do chat: âmbar = permissão, índigo = pergunta, violeta = aprovação).
const PENDING_KIND_META: Record<
  PendingKind,
  { label: string; icon: typeof ShieldAlert; chipClass: string }
> = {
  permissao: {
    label: "Permissão",
    icon: ShieldAlert,
    chipClass: "border-amber-400/25 bg-amber-400/10 text-amber-200",
  },
  pergunta: {
    label: "Pergunta",
    icon: HelpCircle,
    chipClass: "border-indigo-400/25 bg-indigo-400/10 text-indigo-200",
  },
  aprovacao: {
    label: "Aprovação",
    icon: BadgeCheck,
    chipClass: "border-violet-400/25 bg-violet-400/10 text-violet-200",
  },
};

export function PermissionsModal({
  onClose,
  onOpenChat,
}: {
  onClose: () => void;
  onOpenChat: (agentId: string) => void;
}) {
  const [permissions, setPermissions] = useState<SavedPermission[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // id em remoção (trava o botão daquele item até o DELETE voltar).
  const [removingId, setRemovingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await getJson<SavedListResponse>("/api/permissions/saved");
      setPermissions(result.permissions ?? []);
    } catch (err) {
      setPermissions(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Esc fecha (capture não é necessária: não há menu empilhado aqui).
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function remove(item: SavedPermission) {
    if (removingId) return;
    const confirmed = await confirmAction({
      title: "Remover permissão salva",
      message:
        `O motor voltará a pedir confirmação para: ${item.action} → ${item.resource || "(alvo não informado)"}. ` +
        "As demais permissões salvas não mudam.",
      confirmLabel: "Remover",
      danger: true,
    });
    if (!confirmed) return;
    setRemovingId(item.id);
    setError(null);
    try {
      const query = item.directory ? `?directory=${encodeURIComponent(item.directory)}` : "";
      await deleteJson<{ ok: boolean }>(`/api/permissions/saved/${item.id}${query}`);
      // Retirada otimista: some da lista na hora; o servidor já apagou.
      setPermissions((current) => (current ?? []).filter((candidate) => candidate.id !== item.id));
      toast.success("Permissão salva removida");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemovingId(null);
    }
  }

  // Interações pendentes ao vivo (store — SSE mantém o modal atualizado com
  // ele aberto): agrupadas por agente na ordem em que aparecem (permissões ->
  // perguntas -> aprovações). O nome do agente vem do snapshot (fallback: id).
  const pendingPermissions = useOrqStore((s) => s.pendingPermissions);
  const pendingForms = useOrqStore((s) => s.pendingForms);
  const pendingApprovals = useOrqStore((s) => s.pendingApprovals);
  const agents = useOrqStore((s) => s.snapshot?.agents);

  const pendingGroups = useMemo<PendingGroup[]>(() => {
    const ordered: PendingGroup[] = [];
    const byAgent = new Map<string, PendingGroup>();
    const push = (agentId: string, row: PendingRow) => {
      let group = byAgent.get(agentId);
      if (!group) {
        group = { agentId, rows: [] };
        byAgent.set(agentId, group);
        ordered.push(group);
      }
      group.rows.push(row);
    };
    for (const [agentId, items] of Object.entries(pendingPermissions)) {
      for (const item of items) {
        const target = item.resources.join(", ") || "(alvo não informado)";
        push(agentId, {
          key: item.id,
          kind: "permissao",
          title: `${item.action || "ação"} → ${target}`,
        });
      }
    }
    for (const [agentId, items] of Object.entries(pendingForms)) {
      for (const item of items) {
        push(agentId, {
          key: item.id,
          kind: "pergunta",
          title: item.title || "Pergunta do agente",
        });
      }
    }
    for (const [agentId, items] of Object.entries(pendingApprovals)) {
      for (const item of items) {
        push(agentId, {
          key: item.id,
          kind: "aprovacao",
          title: item.pergunta || "Aprovação solicitada",
        });
      }
    }
    return ordered;
  }, [pendingPermissions, pendingForms, pendingApprovals]);

  const pendingCount = pendingGroups.reduce((sum, group) => sum + group.rows.length, 0);
  const agentName = (agentId: string) =>
    agents?.find((candidate) => candidate.id === agentId)?.name ?? agentId;

  // Agrupamento estável por pasta (ordem de chegada preservada).
  const groups: { directory: string; items: SavedPermission[] }[] = [];
  const byDirectory = new Map<string, SavedPermission[]>();
  for (const item of permissions ?? []) {
    const key = item.directory ?? "";
    const bucket = byDirectory.get(key);
    if (bucket) bucket.push(item);
    else {
      byDirectory.set(key, [item]);
      groups.push({ directory: key, items: [item] });
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Permissões salvas"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-slate-700 bg-slate-900 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-slate-800 px-5 py-4">
          <ShieldCheck className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold">Permissões salvas</h2>
            <p className="text-[11px] text-slate-500">
              O motor lembra dessas ações e para de perguntar. Remover volta a pedir
              confirmação.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            title="fechar"
            aria-label="fechar"
            className="shrink-0 rounded-md border border-slate-700 p-1.5 text-slate-400 hover:bg-slate-800"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {pendingCount > 0 && (
            <div className="mb-4">
              <div className="flex items-center gap-2">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                  Aguardando resposta agora
                </p>
                <span className="rounded-full bg-indigo-400/10 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-300">
                  {pendingCount}
                </span>
              </div>
              <ul className="mt-1.5 space-y-1.5">
                {pendingGroups.map((group) => (
                  <li
                    key={group.agentId}
                    className="rounded-md border border-slate-800 bg-slate-950/50 px-3 py-2"
                  >
                    <p className="text-[11px] font-semibold text-slate-200">
                      {agentName(group.agentId)}
                    </p>
                    <ul className="mt-1 space-y-1">
                      {group.rows.map((row) => {
                        const meta = PENDING_KIND_META[row.kind];
                        const Icon = meta.icon;
                        return (
                          <li key={row.key} className="flex items-center gap-2">
                            <span
                              className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${meta.chipClass}`}
                            >
                              <Icon className="h-3 w-3" aria-hidden />
                              {meta.label}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[11px] text-slate-300">
                              {row.title}
                            </span>
                            <button
                              type="button"
                              onClick={() => onOpenChat(group.agentId)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-600 px-2 py-0.5 text-[10px] font-medium text-slate-300 hover:bg-slate-800"
                            >
                              <MessageSquare className="h-3 w-3" aria-hidden />
                              Abrir chat
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ))}
              </ul>
              <div className="mt-4 border-t border-slate-800" />
            </div>
          )}

          {loading && (
            <p className="flex items-center gap-2 text-xs text-slate-400">
              <Spinner /> carregando permissões salvas…
            </p>
          )}

          {!loading && error && (
            <Alert
              tone="danger"
              icon={<TriangleAlert aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
            >
              <p>{error}</p>
              <button
                type="button"
                onClick={() => void load()}
                className="mt-1 rounded-md border border-slate-600 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
              >
                Tentar de novo
              </button>
            </Alert>
          )}

          {!loading && !error && groups.length === 0 && (
            <p className="py-6 text-center text-xs text-slate-500">
              Nenhuma permissão salva — o motor pergunta sempre que precisar.
            </p>
          )}

          {!loading && !error && groups.length > 0 && (
            <div className="space-y-4">
              {groups.map((group) => (
                <div key={group.directory || NO_DIRECTORY_LABEL}>
                  <p className="break-all font-mono text-[10px] uppercase tracking-wide text-slate-500">
                    {group.directory || NO_DIRECTORY_LABEL}
                  </p>
                  <ul className="mt-1.5 space-y-1.5">
                    {group.items.map((item) => (
                      <li
                        key={item.id}
                        className="flex items-center gap-2.5 rounded-md border border-slate-800 bg-slate-950/50 px-3 py-2"
                      >
                        <span className="shrink-0 rounded-md border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
                          {item.action || "ação"}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-300">
                          {item.resource || "(alvo não informado)"}
                        </span>
                        <button
                          type="button"
                          onClick={() => void remove(item)}
                          disabled={removingId !== null}
                          title="remover permissão salva"
                          aria-label={`Remover permissão ${item.action} ${item.resource}`}
                          className="shrink-0 rounded-md border border-rose-400/25 p-1.5 text-rose-300/90 hover:bg-rose-400/10 disabled:opacity-40"
                        >
                          {removingId === item.id ? (
                            <Spinner />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
