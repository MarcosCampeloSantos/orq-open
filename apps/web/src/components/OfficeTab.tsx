import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentConfig, ServerStatus } from "@orq-open/shared";
import { getJson } from "../api";
import { useOrqStore } from "../store/useOrqStore";
import { AgentChatDrawer } from "../features/chat/AgentChatDrawer";
import { OfficeScene, type OfficeControls } from "../scene/OfficeScene";
import { WebGLErrorBoundary, isWebGLAvailable } from "../scene/WebGLErrorBoundary";
import { STATE_COLORS, isActiveState } from "../scene/stateColors";
import { deskVisual } from "../scene/waitingVisual";
import { Alert } from "./ui";
import { PermissionsModal } from "./PermissionsModal";
import { RotateCcw, ShieldCheck, TriangleAlert } from "lucide-react";

// Aba Escritório: escritório 3D low-poly com fallback 2D.
// - Estado 100% via useOrqStore (snapshot + SSE ao vivo + handoffs + motor);
// - clicar em um agente (3D ou 2D) destaca a estação e abre o AgentChatDrawer;
// - HUD compacta: status ao vivo, legenda de cores, reset de câmera, toggle 3D/2D;
// - header: botão Permissões (modal de permissões salvas + interações pendentes)
//   com badge âmbar contando as interações aguardando resposta de TODOS os
//   agentes (permissões + perguntas + aprovações — fatias do store).

const MODE_STORAGE_KEY = "orq-office-mode";

type ViewMode = "3d" | "2d";

function readStoredMode(): ViewMode {
  try {
    return localStorage.getItem(MODE_STORAGE_KEY) === "2d" ? "2d" : "3d";
  } catch {
    return "3d";
  }
}

export function OfficeTab() {
  const snapshot = useOrqStore((s) => s.snapshot);
  const connection = useOrqStore((s) => s.connection);
  const engineStatus = useOrqStore((s) => s.engineStatus);
  const setEngineStatus = useOrqStore((s) => s.setEngineStatus);
  const pendingPermissions = useOrqStore((s) => s.pendingPermissions);
  const pendingForms = useOrqStore((s) => s.pendingForms);
  const pendingApprovals = useOrqStore((s) => s.pendingApprovals);

  const [mode, setMode] = useState<ViewMode>(readStoredMode);
  // Motivo do fallback 2D (WebGL indisponível/perdido/erro de render); null = 3D saudável.
  const [webglIssue, setWebglIssue] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [showPermissions, setShowPermissions] = useState(false);
  const controlsRef = useRef<OfficeControls | null>(null);

  // Interações aguardando o usuário em QUALQUER agente (badge do botão
  // Permissões): permissões + perguntas + aprovações somadas por agentId.
  const pendingCount =
    Object.values(pendingPermissions).reduce((sum, list) => sum + list.length, 0) +
    Object.values(pendingForms).reduce((sum, list) => sum + list.length, 0) +
    Object.values(pendingApprovals).reduce((sum, list) => sum + list.length, 0);

  // Seed do motor de execução (o SSE mantém atualizado depois disso).
  useEffect(() => {
    let cancelled = false;
    getJson<ServerStatus>("/api/status")
      .then((status) => {
        if (cancelled) return;
        setEngineStatus(
          status.engine.ready ? "ready" : status.engine.running ? "starting" : "offline",
        );
      })
      .catch(() => {
        // API fora do ar: HUD mostra "offline" (estado inicial null).
      });
    return () => {
      cancelled = true;
    };
  }, [setEngineStatus]);

  // Sem WebGL (GPU bloqueada/ausente): direto para o plano 2D.
  useEffect(() => {
    if (!isWebGLAvailable()) {
      setWebglIssue("WebGL indisponível neste dispositivo — exibindo plano 2D.");
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(MODE_STORAGE_KEY, mode);
    } catch {
      // modo não persistido: sem impacto.
    }
  }, [mode]);

  const handleContextLost = useCallback((reason: string) => {
    setWebglIssue(reason);
  }, []);

  const handleBoundaryFallback = useCallback((reason: string) => {
    setWebglIssue(`falha ao renderizar a cena 3D: ${reason}`);
  }, []);

  const agents = snapshot?.agents ?? [];
  const activeCount = agents.filter((agent) => agent.enabled && isActiveState(agent.state)).length;
  const use3D = mode === "3d" && webglIssue === null;

  return (
    <section className="space-y-4">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold">Escritório</h2>
          <p className="text-sm text-slate-400">
            Clique no Tech Lead para iniciar uma demanda ou em qualquer agente para conversar.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowPermissions(true)}
          title="permissões salvas e interações aguardando resposta — gerencie o que o escritório lembra de parar de perguntar"
          aria-label={
            pendingCount > 0
              ? `Permissões — ${pendingCount} interação(ões) aguardando resposta`
              : "Permissões salvas"
          }
          className="flex shrink-0 items-center gap-1.5 rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
        >
          <ShieldCheck className="h-3.5 w-3.5 text-amber-300" aria-hidden />
          Permissões
          {pendingCount > 0 && (
            <span
              className="rounded-full bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-amber-300"
              title={`${pendingCount} interação(ões) aguardando resposta`}
            >
              {pendingCount}
            </span>
          )}
        </button>
      </header>

      <div className="relative h-[560px] overflow-hidden rounded-xl border border-slate-800 bg-slate-900">
        {use3D ? (
          <WebGLErrorBoundary onFallback={handleBoundaryFallback}>
            <OfficeScene
              agents={agents}
              selectedAgentId={selectedAgentId}
              engineStatus={engineStatus}
              onSelectAgent={setSelectedAgentId}
              controlsRef={controlsRef}
              onContextLost={handleContextLost}
            />
          </WebGLErrorBoundary>
        ) : (
          <FlatOfficeGrid
            agents={agents}
            selectedAgentId={selectedAgentId}
            onSelectAgent={setSelectedAgentId}
          />
        )}

        {/* HUD: status ao vivo */}
        <div className="pointer-events-none absolute left-3 top-3 z-20 flex flex-wrap items-center gap-2 text-[11px]">
          <span className="flex items-center gap-1.5 rounded-full border border-slate-600/50 bg-slate-900/85 px-2.5 py-1">
            <span
              aria-hidden
              className={`inline-block h-2 w-2 rounded-full ${
                connection === "connected"
                  ? "bg-emerald-400"
                  : connection === "connecting"
                    ? "animate-pulse bg-amber-400"
                    : "bg-rose-400"
              }`}
            />
            <span className="text-slate-300">
              {connection === "connected" ? "SSE ok" : connection === "connecting" ? "SSE…" : "SSE offline"}
            </span>
          </span>
          <span className="flex items-center gap-1.5 rounded-full border border-slate-600/50 bg-slate-900/85 px-2.5 py-1">
            <span
              aria-hidden
              className={`inline-block h-2 w-2 rounded-full ${
                engineStatus === "ready"
                  ? "bg-emerald-400"
                  : engineStatus === "starting"
                    ? "animate-pulse bg-amber-400"
                    : engineStatus === "error"
                      ? "bg-rose-400"
                      : "bg-slate-500"
              }`}
            />
            <span className="text-slate-300">
              {engineStatus === "error"
                ? "Motor de execução indisponível no momento"
                : `motor: ${engineStatus ?? "offline"}`}
            </span>
          </span>
          <span className="rounded-full border border-slate-600/50 bg-slate-900/85 px-2.5 py-1 text-slate-300">
            {agents.length} agente(s) · {activeCount} em atividade
          </span>
        </div>

        {/* HUD: ações */}
        <div className="absolute right-3 top-3 z-20 flex items-center gap-2">
          {use3D && (
            <button
              type="button"
              onClick={() => controlsRef.current?.reset()}
              className="rounded-md border border-slate-700 bg-slate-900/85 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            >
              Resetar câmera
            </button>
          )}
          <div className="flex overflow-hidden rounded-md border border-slate-700">
            {(["3d", "2d"] as const).map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setMode(option)}
                aria-pressed={mode === option}
                className={`px-2.5 py-1 text-[11px] font-semibold uppercase ${
                  mode === option
                    ? "bg-indigo-500/25 text-indigo-200"
                    : "bg-slate-900/85 text-slate-400 hover:bg-slate-800"
                }`}
              >
                {option}
              </button>
            ))}
          </div>
        </div>

        {/* HUD: aviso de fallback */}
        {webglIssue && (
          <div className="absolute left-3 top-12 z-20 max-w-[70%] rounded-lg border border-amber-400/25 bg-slate-900/90 px-3 py-2 text-[11px] text-amber-200/90 backdrop-blur">
            {webglIssue}{" "}
            <button
              type="button"
              onClick={() => {
                setWebglIssue(null);
                setMode("3d");
              }}
              className="underline hover:text-amber-100"
            >
              tentar 3D de novo
            </button>
          </div>
        )}

        {/* HUD: legenda discreta de cores/estados */}
        <div className="pointer-events-none absolute bottom-3 left-3 z-20 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-slate-700/70 bg-slate-900/85 px-3 py-1.5">
          {Object.entries(STATE_COLORS).map(([state, visual]) => (
            <span key={state} className="flex items-center gap-1 text-[10px] text-slate-400">
              <span
                aria-hidden
                className="inline-block h-2 w-2 rounded-full"
                style={{ backgroundColor: visual.color }}
              />
              {visual.label}
            </span>
          ))}
          {/* Overlay de espera (waitingVisual): quando o agente está parado
              esperando algo, o badge mostra a mensagem humana na cor do
              motivo — a legenda de estados não lista motivos (seria poluir). */}
          <span className="text-[10px] text-slate-500">
            mensagem no badge = aguardando (cor do motivo)
          </span>
        </div>
      </div>

      {selectedAgentId && (
        <AgentChatDrawer agentId={selectedAgentId} onClose={() => setSelectedAgentId(null)} />
      )}

      {showPermissions && (
        <PermissionsModal
          onClose={() => setShowPermissions(false)}
          onOpenChat={(agentId) => {
            setSelectedAgentId(agentId);
            setShowPermissions(false);
          }}
        />
      )}
    </section>
  );
}

// Fallback 2D leve: grade derivada de (x, z) — mesma interação do 3D
// (clicar destaca o agente e abre o chat).
function FlatOfficeGrid({
  agents,
  selectedAgentId,
  onSelectAgent,
}: {
  agents: AgentConfig[];
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
}) {
  if (agents.length === 0) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-slate-400">Nenhum agente no escritório.</p>
      </div>
    );
  }

  const rows = Array.from(new Set(agents.map((agent) => agent.deskPosition.z))).sort((a, b) => a - b);
  const cols = Array.from(new Set(agents.map((agent) => agent.deskPosition.x))).sort((a, b) => a - b);

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="space-y-6">
        {rows.map((z) => (
          <div key={z} className="flex flex-wrap gap-5">
            {cols.map((x) => {
              const agent = agents.find(
                (candidate) =>
                  candidate.deskPosition.x === x && candidate.deskPosition.z === z,
              );
              return (
                <FlatDesk
                  key={`${x}:${z}`}
                  agent={agent ?? null}
                  x={x}
                  z={z}
                  selected={agent?.id === selectedAgentId}
                  onSelectAgent={onSelectAgent}
                />
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function FlatDesk({
  agent,
  x,
  z,
  selected,
  onSelectAgent,
}: {
  agent: AgentConfig | null;
  x: number;
  z: number;
  selected: boolean;
  onSelectAgent: (agentId: string) => void;
}) {
  if (!agent) {
    return (
      <div className="flex h-24 w-44 items-center justify-center rounded-lg border border-dashed border-slate-700 text-xs text-slate-600">
        mesa vazia ({x}, {z})
      </div>
    );
  }
  // Mesmo overlay de espera do balão 3D (waitingVisual.deskVisual): com
  // waitingReason preenchido o badge mostra a mensagem humana na cor do
  // motivo; sem espera, o rótulo do estado.
  const visual = deskVisual(agent);
  return (
    <button
      type="button"
      onClick={() => onSelectAgent(agent.id)}
      className={`flex h-24 w-44 flex-col justify-between rounded-lg border p-3 text-left transition-colors ${
        selected
          ? "border-indigo-400 ring-2 ring-indigo-400/60"
          : agent.enabled
            ? "border-slate-700 bg-slate-800/40 hover:border-indigo-500/40 hover:bg-indigo-500/10"
            : "border-slate-700 bg-slate-800/40 opacity-60 hover:opacity-90"
      }`}
    >
      <div>
        <p className="text-sm font-semibold">{agent.name}</p>
        <p className="text-xs text-slate-400">{agent.roleTitle}</p>
      </div>
      <div className="flex items-center justify-between">
        <span
          className="min-w-0 truncate rounded-full px-1.5 py-0.5 text-[10px] font-medium"
          style={{ backgroundColor: `${visual.color}1f`, color: visual.color }}
        >
          {visual.label}
        </span>
        {(!agent.providerId || !agent.modelId) && (
          <TriangleAlert className="h-3 w-3 text-amber-400" aria-hidden />
        )}
      </div>
    </button>
  );
}

export function Placeholder({ text }: { text: string }) {
  return <p className="text-sm text-slate-400">{text}</p>;
}

export function ErrorPanel({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Alert tone="danger" className="p-4 text-sm">
      <p>{message}</p>
      <button
        type="button"
        onClick={onRetry}
        title="Tentar novamente"
        aria-label="Tentar novamente"
        className="mt-2 rounded-md border border-rose-400/25 p-1.5 text-rose-300/90 hover:bg-rose-400/10"
      >
        <RotateCcw className="h-3.5 w-3.5" aria-hidden />
      </button>
    </Alert>
  );
}
