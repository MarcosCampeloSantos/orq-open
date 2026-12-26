import { useEffect, useState, useSyncExternalStore } from "react";

// Diálogos padrão do sistema (substituem window.confirm/window.prompt):
// `confirmAction`/`promptAction` retornam Promise e o <ConfirmHost /> (montado
// uma vez no App) renderiza a fila com a mesma linguagem visual do site
// (cartão slate-900, tons sutis). `danger` = ação destrutiva (rose).

export type ConfirmRequest = {
  kind: "confirm";
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
};

export type PromptRequest = {
  kind: "prompt";
  title: string;
  label?: string;
  placeholder?: string;
  type?: "text" | "password";
  confirmLabel?: string;
  cancelLabel?: string;
};

type DialogRequest = ConfirmRequest | PromptRequest;
type DialogValue = boolean | string | null; // null = cancelar/fechar

type QueueItem = { req: DialogRequest; resolve: (value: DialogValue) => void };

const queue: QueueItem[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function push(req: DialogRequest): Promise<DialogValue> {
  return new Promise((resolve) => {
    queue.push({ req, resolve });
    emit();
  });
}

function settle(value: DialogValue) {
  const item = queue.shift();
  if (!item) return;
  emit();
  item.resolve(value);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): DialogRequest | null {
  return queue[0]?.req ?? null;
}

export function confirmAction(req: Omit<ConfirmRequest, "kind">): Promise<boolean> {
  return push({ kind: "confirm", ...req }) as Promise<boolean>;
}

export function promptAction(req: Omit<PromptRequest, "kind">): Promise<string | null> {
  return push({ kind: "prompt", ...req }) as Promise<string | null>;
}

const CANCEL_CLASS =
  "rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800";

function ConfirmCard({ req, onCancel }: { req: ConfirmRequest; onCancel: () => void }) {
  return (
    <>
      <h3 className="text-sm font-semibold text-slate-100">{req.title}</h3>
      <p className="mt-2 text-xs leading-relaxed text-slate-400">{req.message}</p>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className={CANCEL_CLASS} onClick={onCancel}>
          {req.cancelLabel ?? "Cancelar"}
        </button>
        <button
          type="button"
          autoFocus
          onClick={() => settle(true)}
          className={
            req.danger
              ? "rounded-md border border-rose-400/25 bg-rose-400/10 px-3 py-1.5 text-xs font-semibold text-rose-300/90 hover:bg-rose-400/15"
              : "rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400"
          }
        >
          {req.confirmLabel ?? "Confirmar"}
        </button>
      </div>
    </>
  );
}

function PromptCard({ req, onCancel }: { req: PromptRequest; onCancel: () => void }) {
  const [value, setValue] = useState("");
  const submit = () => settle(value || null);
  return (
    <>
      <h3 className="text-sm font-semibold text-slate-100">{req.title}</h3>
      {req.label && <p className="mt-2 text-xs text-slate-400">{req.label}</p>}
      <input
        autoFocus
        type={req.type ?? "text"}
        value={value}
        placeholder={req.placeholder}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
        className="mt-2 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
      />
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className={CANCEL_CLASS} onClick={onCancel}>
          {req.cancelLabel ?? "Cancelar"}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={value.trim() === ""}
          className="rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {req.confirmLabel ?? "Conectar"}
        </button>
      </div>
    </>
  );
}

export function ConfirmHost() {
  const dialog = useSyncExternalStore(subscribe, snapshot, snapshot);

  // Esculapa fecha o diálogo atual (mesma semântica de Cancelar).
  useEffect(() => {
    if (!dialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") settle(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog]);

  if (!dialog) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={() => settle(null)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={dialog.title}
        className="w-full max-w-sm rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {dialog.kind === "confirm" ? (
          <ConfirmCard req={dialog} onCancel={() => settle(null)} />
        ) : (
          <PromptCard req={dialog} onCancel={() => settle(null)} />
        )}
      </div>
    </div>
  );
}
