import type { ReactNode } from "react";
import type { ModelProviderCard } from "@orq-open/shared";
import { Badge } from "../ui";
import { BTN_DANGER, type IntegrationGroup } from "./shared";

// Ramificação da integração: os providers que ela carregou ficam sob um
// cabeçalho comum, ligados por conectores (árvore) — deixa claro que vieram
// todos da mesma origem e quantos são. A credencial é da integração inteira:
// um único "Desconectar" no cabeçalho (não por card).
export function IntegrationBranch({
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
