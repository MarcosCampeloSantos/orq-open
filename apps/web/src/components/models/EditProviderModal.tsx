import { useState } from "react";
import type { ModelProviderCard } from "@orq-open/shared";
import { patchJson } from "../../api";
import { Alert } from "../ui";
import { INPUT_CLASS } from "./shared";

// ------------------------------------------------------------------ edições --

export function EditProviderModal({
  card,
  onClose,
  onSaved,
}: {
  card: ModelProviderCard;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [name, setName] = useState(card.name);
  const [baseUrl, setBaseUrl] = useState(card.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await patchJson(`/api/models/${encodeURIComponent(card.id)}`, {
        name,
        baseUrl,
        // undefined preserva a chave atual; null remove.
        apiKey: clearKey ? null : apiKey === "" ? undefined : apiKey,
      });
      onSaved(`provider '${card.id}' atualizado — o motor aplica a config em ~2s`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-xl border border-slate-700 bg-slate-900 p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-indigo-300">Editar provider — {card.id}</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="space-y-3">
          <label className="block text-xs text-slate-400">
            Nome
            <input value={name} onChange={(event) => setName(event.target.value)} className={INPUT_CLASS} />
          </label>
          <label className="block text-xs text-slate-400">
            URL base
            <input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="block text-xs text-slate-400">
            Chave de API
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              disabled={clearKey}
              placeholder={card.hasApiKey ? "definida — deixe vazio para manter" : "opcional"}
              className={`${INPUT_CLASS} disabled:opacity-50`}
            />
          </label>
          {card.hasApiKey && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={clearKey}
                onChange={(event) => setClearKey(event.target.checked)}
              />
              remover a chave atual
            </label>
          )}
        </div>

        {error && (
          <Alert tone="danger" className="mt-3">
            {error}
          </Alert>
        )}

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || name.trim() === "" || baseUrl.trim() === ""}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : "Salvar alterações"}
          </button>
        </div>
      </div>
    </div>
  );
}
