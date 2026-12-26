import type { ModelProviderCard, ProviderTestResult } from "@orq-open/shared";
import { Spinner } from "../ui";

// Base compartilhada da aba Providers (extraída de ModelsTab.tsx — zero
// mudança de comportamento): estados de teste/verificação de acesso, rótulos,
// classes de input/botão, formatação e agrupamento por integração.

export type TestState = { loading: boolean; result: ProviderTestResult | null; error: string | null };

export const EMPTY_TEST: TestState = { loading: false, result: null, error: null };

// Verificação de acesso em voo (por card): POST inicia + polling curto até
// o server concluir; ao final os modelos trazem `access` (badges de acesso:
// danger = sem acesso; success = ok ou "gratuito").
export type AccessCheckState = { running: boolean; done: number; total: number };

// Motivos da verificação de acesso (códigos do server) -> rótulo do badge
// (curto: o sentido "sem acesso" já vem do tom danger e da tinta da linha).
export const ACCESS_REASON_LABELS: Record<string, string> = {
  billing: "requer saldo",
  auth: "sem permissão",
  quota: "cota atingida",
  other: "sem acesso",
};

export const INPUT_CLASS =
  "mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100";
export const BTN_GHOST =
  "rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40";
export const BTN_DANGER =
  "rounded-md border border-rose-400/25 px-2 py-1 text-xs text-rose-300/90 hover:bg-rose-400/10 disabled:opacity-40";

export function formatTokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}K` : String(value);
}

// Origem nunca expõe o literal interno: custom vs integração.
export function sourceLabel(card: ModelProviderCard): string {
  return card.source === "custom" ? "custom" : "integração";
}

export function LoadingLine({ text }: { text: string }) {
  return (
    <p className="flex items-center gap-2 text-sm text-slate-400">
      <Spinner />
      {text}
    </p>
  );
}

export type IntegrationGroup = { integrationId: string; name: string; cards: ModelProviderCard[] };

// Agrupa cards pela integração de origem (na ordem de aparição). Provider
// custom (integrationId null) fica fora — é renderizado sozinho.
export function groupByIntegration(cards: ModelProviderCard[]): IntegrationGroup[] {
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
