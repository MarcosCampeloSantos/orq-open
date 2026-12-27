// Estado vazio acolhedor (Fase 5): sem mensagens, o drawer apresenta o agente
// (nome + cargo) e oferece 3 chips rápidos que APENAS preenchem o input — o
// envio continua sendo decisão do usuário (Enter/botão). Textos sem termos
// internos do motor.
const QUICK_PROMPTS = [
  "Resumir o que estamos fazendo",
  "Revisar último trecho",
  "Listar próximos passos",
];

export function EmptyState({
  name,
  role,
  onPick,
}: {
  name: string;
  role?: string | null;
  onPick: (text: string) => void;
}) {
  return (
    <div className="chat-msg-in rounded-2xl border border-slate-800 bg-slate-900/40 px-4 py-4">
      <p className="text-sm font-medium text-slate-200">{name}</p>
      {role && <p className="mt-0.5 text-xs text-slate-500">{role}</p>}
      <p className="mt-2 text-xs leading-relaxed text-slate-500">
        Sem mensagens ainda — a conversa fica persistida. Diga algo ou comece
        com um atalho:
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onPick(prompt)}
            className="rounded-full border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs text-slate-300 transition-colors hover:border-indigo-400/40 hover:bg-slate-800 hover:text-slate-100"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}
