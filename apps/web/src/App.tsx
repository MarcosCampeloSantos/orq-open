import { useEffect, useState } from "react";
import { Building2, Cpu, ListChecks, Settings, type LucideIcon } from "lucide-react";
import { Toaster } from "sonner";
import { ConfirmHost } from "./components/confirm";
import { APP_NAME } from "@orq-open/shared";
import { DemandsTab } from "./components/DemandsTab";
import { MemorySetupModal } from "./components/MemorySetupModal";
import { ModelsTab } from "./components/ModelsTab";
import { OfficeTab } from "./components/OfficeTab";
import { SettingsTab } from "./components/SettingsTab";
import { useOrqStore } from "./store/useOrqStore";

export type TabId = "escritorio" | "demandas" | "providers" | "configuracoes";

// Ícones da navegação via lucide (glyphs de texto viraram componentes —
// mesma biblioteca do resto da UI).
const TABS: { id: TabId; label: string; icon: LucideIcon }[] = [
  { id: "escritorio", label: "Escritório", icon: Building2 },
  { id: "demandas", label: "Demandas", icon: ListChecks },
  { id: "providers", label: "Providers", icon: Cpu },
  { id: "configuracoes", label: "Configurações", icon: Settings },
];

export default function App() {
  const [tab, setTab] = useState<TabId>("escritorio");
  const hydrate = useOrqStore((s) => s.hydrate);
  const startEvents = useOrqStore((s) => s.startEvents);
  const connection = useOrqStore((s) => s.connection);
  const settings = useOrqStore((s) => s.snapshot?.settings);

  // Montagem única: hidrata o snapshot e liga o SSE (idempotente — o store
  // ignora startEvents repetido, inclusive sob StrictMode).
  useEffect(() => {
    void hydrate();
    startEvents();
  }, [hydrate, startEvents]);

  // Modal bloqueante de primeiro acesso: só depois que o snapshot hidratou
  // (snapshot !== null evita flash durante F5) e o cofre ainda não está
  // configurado. Não ligo em `hydrating` de propósito: refetches de fundo
  // (task.updated/handoff) não podem desmontar o modal e perder o caminho
  // que o usuário está digitando.
  const showMemorySetup = settings !== undefined && !settings.memoryVaultConfigured;

  return (
    <div className="flex h-screen overflow-hidden bg-slate-950 text-slate-100">
      {/* Sidebar fixa */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-slate-800 bg-slate-900">
        <div className="border-b border-slate-800 px-5 py-4">
          <h1 className="text-lg font-bold tracking-tight">{APP_NAME}</h1>
          <p className="text-xs text-slate-400">escritório de agentes</p>
        </div>
        <nav className="flex flex-1 flex-col gap-1 p-3">
          {TABS.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`flex items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                  active
                    ? "bg-indigo-500/15 text-indigo-300"
                    : "text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                }`}
              >
                <item.icon aria-hidden className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>
        <div className="border-t border-slate-800 px-5 py-3 text-xs text-slate-500">
          <div className="flex items-center gap-2">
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
            <span>
              {connection === "connected"
                ? "tempo real conectado"
                : connection === "connecting"
                  ? "conectando…"
                  : "desconectado (tentando de novo)"}
            </span>
          </div>
        </div>
      </aside>

      {/* Conteúdo da aba ativa */}
      <main className="flex-1 overflow-y-auto p-6">
        {tab === "escritorio" && <OfficeTab />}
        {tab === "demandas" && <DemandsTab />}
        {tab === "providers" && <ModelsTab />}
        {tab === "configuracoes" && <SettingsTab />}
      </main>

      {/* Modal bloqueante de primeiro acesso (cofre Obsidian): só quando o
          snapshot hidratou e o cofre ainda não está configurado. */}
      {showMemorySetup && <MemorySetupModal />}

      {/* Toasts (feedback efêmero de ações): casca slate-900 sutil, alinhada ao
          resto do app (tema via variáveis em index.css); sem richColors — a
          semântica entra só pela cor do ícone, não em bloco saturado. */}
      <Toaster
        theme="dark"
        position="bottom-right"
        closeButton={false}
        toastOptions={{ duration: 4_500 }}
      />

      {/* Diálogos padrão do sistema (confirm/prompt no lugar de window.*):
          mesmo cartão escuro do app; fila atendida uma por vez. */}
      <ConfirmHost />
    </div>
  );
}
