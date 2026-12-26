import { useState } from "react";
import type { ProviderModel } from "@orq-open/shared";
import { patchJson } from "../../api";
import { Alert } from "../ui";
import { INPUT_CLASS } from "./shared";

// Configuração manual do tamanho do contexto e da saída de um modelo. O valor
// gravado vence o refresh ("manual vence"); modelos novos seguem registrando
// com os defaults do endpoint.
export function EditModelLimitsModal({
  providerId,
  model,
  onClose,
  onSaved,
}: {
  providerId: string;
  model: ProviderModel;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [context, setContext] = useState(String(model.contextLimit));
  const [output, setOutput] = useState(String(model.outputLimit));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const contextLimit = Number(context);
    const outputLimit = Number(output);
    if (
      !Number.isInteger(contextLimit) ||
      contextLimit < 1 ||
      !Number.isInteger(outputLimit) ||
      outputLimit < 1
    ) {
      setError("contexto e saída devem ser inteiros positivos");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await patchJson(
        `/api/models/${encodeURIComponent(providerId)}/${encodeURIComponent(model.id)}`,
        { contextLimit, outputLimit },
      );
      onSaved(`limites de '${model.id}' atualizados — o motor aplica a config em ~2s`);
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
          <h3 className="text-sm font-semibold text-indigo-300">
            Editar modelo — <span className="font-mono">{model.id}</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
          >
            fechar
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="block text-xs text-slate-400">
            Contexto (tokens)
            <input
              type="number"
              min={1}
              value={context}
              onChange={(event) => setContext(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="block text-xs text-slate-400">
            Saída (tokens)
            <input
              type="number"
              min={1}
              value={output}
              onChange={(event) => setOutput(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
        </div>

        <p className="mt-3 text-[11px] text-slate-500">
          Manual vence: o botão "Atualizar" não sobrescreve o contexto deste modelo. Modelos novos
          são registrados com os valores do endpoint.
        </p>

        {error && (
          <Alert tone="danger" className="mt-3">
            {error}
          </Alert>
        )}

        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="rounded-md bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "salvando…" : "Salvar limites"}
          </button>
        </div>
      </div>
    </div>
  );
}
