import { useId, useState } from "react";
import { BadgeCheck, Check, HelpCircle, ShieldAlert, X } from "lucide-react";
import type {
  ApprovalRequest,
  FormField,
  FormOption,
  FormWhen,
  PermissionRequest,
  QuestionForm,
} from "@orq-open/shared";
import { postJson } from "../../api";
import { useOrqStore } from "../../store/useOrqStore";
import { Badge, Spinner } from "../../components/ui";

// Cards de interação ao vivo no chat (Bloco 2): permissões, perguntas/formulários
// e aprovações inline que o agente precisa que o USUÁRIO responda para continuar.
// Vivem acima do composer (AgentChatDrawer) e independentemente do streaming —
// a espera é do usuário, não do turno.
// - Fonte: slices pendingPermissions/pendingForms/pendingApprovals do
//   useOrqStore (hidratados pelo snapshot, sincronizados ao abrir o chat e
//   atualizados via eventos SSE); responder com sucesso faz o servidor emitir o
//   resolved e o card some sozinho.
// - Linguagem 100% humana: nenhum termo interno de infraestrutura.

// Inputs de texto/número do formulário: altura, raio e focus ring uniformes
// e sutis (indigo só no foco — nunca como borda permanente).
const INPUT_CLASS =
  "w-full rounded-md border border-slate-800 bg-slate-950/60 px-2.5 py-2 text-xs leading-5 text-slate-200 placeholder:text-slate-500 transition-colors focus:border-indigo-400/60 focus:ring-2 focus:ring-indigo-400/25 focus:outline-none disabled:opacity-50";

// Linha de lista vertical (single-select e boolean): radio nativo à esquerda
// (setas navegam o grupo), label + descrição empilhados, alvo de clique >= 32px.
// Neutro slate por padrão; indigo aparece apenas no estado selecionado/foco.
// O `name` agrupa os radios de UM campo (useId evita colisão entre cards).
function RadioOptionRow({
  name,
  checked,
  label,
  description,
  disabled,
  onSelect,
}: {
  name: string;
  checked: boolean;
  label: string;
  description?: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <label
      className={`flex min-h-8 w-full cursor-pointer items-center gap-2.5 rounded-md border px-2.5 py-1.5 transition-colors ${
        checked
          ? "border-slate-700 bg-indigo-500/10"
          : "border-slate-800 bg-slate-950/40 hover:bg-slate-800/50"
      } ${disabled ? "cursor-not-allowed opacity-50" : ""}`}
    >
      <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        <input
          type="radio"
          name={name}
          checked={checked}
          disabled={disabled}
          onChange={onSelect}
          className="peer absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none rounded-full border border-slate-600 bg-slate-950 transition-colors checked:border-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50 disabled:cursor-not-allowed"
        />
        <span
          aria-hidden
          className="pointer-events-none relative h-1.5 w-1.5 rounded-full bg-indigo-400 opacity-0 transition-opacity peer-checked:opacity-100"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block text-xs leading-5 ${checked ? "text-slate-100" : "text-slate-300"}`}>
          {label}
        </span>
        {description && (
          <span className="mt-0.5 block text-[11px] leading-snug text-slate-500">{description}</span>
        )}
      </span>
    </label>
  );
}

type PermissionDecision = "once" | "always" | "reject";

// ---------------------------------------------------------------- permissão

export function PermissionRequestCard({ request }: { request: PermissionRequest }) {
  const [busy, setBusy] = useState<PermissionDecision | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Trava de clique duplo: busy !== null desliga os 3 botões até a resposta
  // voltar (sucesso -> o card some via resolved; erro -> busy libera de novo).
  async function reply(decision: PermissionDecision) {
    if (busy) return;
    setBusy(decision);
    setError(null);
    try {
      await postJson(`/api/agents/${request.agentId}/permissions/${request.id}/reply`, {
        decision,
        ...(decision === "reject" && rejectReason.trim() !== ""
          ? { message: rejectReason.trim() }
          : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  }

  return (
    <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.05] p-3.5" role="alert">
      <div className="flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
        <h4 className="min-w-0 flex-1 truncate text-xs font-semibold text-amber-100">
          Permissão solicitada
        </h4>
        {request.fromSubagent && <Badge tone="cyan">subagente</Badge>}
      </div>

      <div className="mt-2.5">
        <span className="inline-block rounded-md border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-200">
          {request.action}
        </span>
      </div>

      {request.resources.length > 0 && (
        <ul className="mt-2 space-y-1">
          {request.resources.map((resource) => (
            <li
              key={resource}
              className="break-all rounded-md bg-slate-950/60 px-2 py-1 font-mono text-[11px] text-slate-300"
            >
              {resource}
            </li>
          ))}
        </ul>
      )}

      {request.message && (
        <p className="mt-2 text-[11px] leading-relaxed text-slate-400">{request.message}</p>
      )}

      {request.save.length > 0 && (
        <p className="mt-2 text-[11px] text-slate-500">
          Ao clicar em <span className="text-slate-400">Permitir sempre</span>, o motor passa a
          lembrar: <span className="font-mono text-slate-400">{request.save.join(" · ")}</span>
        </p>
      )}

      {!rejecting ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => void reply("once")}
            disabled={busy !== null}
            className="rounded-md border border-emerald-400/30 bg-emerald-400/10 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-400/20 disabled:opacity-50"
          >
            Permitir uma vez
          </button>
          <button
            type="button"
            onClick={() => void reply("always")}
            disabled={busy !== null}
            className="rounded-md border border-emerald-400/30 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-50"
          >
            Permitir sempre
          </button>
          <button
            type="button"
            onClick={() => {
              setRejecting(true);
              setError(null);
            }}
            disabled={busy !== null}
            className="rounded-md border border-rose-400/30 bg-rose-400/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-200 hover:bg-rose-400/20 disabled:opacity-50"
          >
            Negar
          </button>
        </div>
      ) : (
        <div className="mt-3 flex items-center gap-1.5">
          <input
            autoFocus
            value={rejectReason}
            onChange={(event) => setRejectReason(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void reply("reject");
              }
              if (event.key === "Escape") {
                setRejecting(false);
                setRejectReason("");
              }
            }}
            placeholder="motivo (opcional) — Enter confirma"
            maxLength={280}
            disabled={busy !== null}
            className="min-w-0 flex-1 rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-rose-400/50 focus:outline-none disabled:opacity-50"
          />
          <button
            type="button"
            onClick={() => void reply("reject")}
            disabled={busy !== null}
            title="confirmar a negativa"
            aria-label="Confirmar"
            className="shrink-0 rounded-md border border-rose-400/30 bg-rose-400/10 p-1.5 text-rose-200 hover:bg-rose-400/20 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => {
              setRejecting(false);
              setRejectReason("");
            }}
            disabled={busy !== null}
            title="cancelar"
            aria-label="Cancelar"
            className="shrink-0 rounded-md border border-slate-600 p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      )}

      <p className="mt-2 text-[10px] text-slate-500">
        Permitir sempre vale para todo o projeto (gerenciável no botão Permissões do Escritório).
      </p>
      {error && (
        <p className="mt-1.5 text-[11px] text-rose-300" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- perguntas

type FormValue = string | number | boolean | string[];
type FormValues = Record<string, FormValue>;
type FormAnswer = Record<string, string | number | boolean | string[]>;

// Leitura defensiva do campo: o schema aceita tipos desconhecidos (versões
// futuras do motor) — aqui tudo é opcional e o tipo é tratado como string.
type FieldLike = {
  key: string;
  type: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: FormWhen[];
  placeholder?: string;
  default?: unknown;
  options?: FormOption[];
  custom?: boolean;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: unknown;
  maximum?: unknown;
  format?: string;
};

function asField(field: FormField): FieldLike {
  return field as FieldLike;
}

const SUPPORTED_FIELD_TYPES = new Set(["string", "multiselect", "boolean", "number", "integer"]);

function isUnsupportedType(type: string): boolean {
  return !SUPPORTED_FIELD_TYPES.has(type);
}

// Visibilidade (schema real confirmado no Bloco 1): field.hidden === true ORDA
// o campo; `when` é a condição sobre OUTRO campo (todas as condições precisam
// casar com o valor atual Digitado). Campo invisível não valida, não bloqueia
// obrigatório e NÃO vai no answer.
function isFieldVisible(field: FieldLike, values: FormValues): boolean {
  if (field.hidden === true) return false;
  if (!field.when || field.when.length === 0) return true;
  return field.when.every((condition) => {
    const current = values[condition.key];
    if (condition.op === "eq") return current === condition.value;
    return current !== condition.value;
  });
}

// Defaults iniciais por tipo (string/number/integer/boolean/multiselect).
// Sentinels numéricos do motor ("Infinity"/"-Infinity"/"NaN") são ignorados.
function initialFormValues(fields: FormField[]): FormValues {
  const values: FormValues = {};
  for (const raw of fields) {
    const field = asField(raw);
    const fallback = field.default;
    if (fallback === undefined) continue;
    switch (field.type) {
      case "string":
        if (typeof fallback === "string") values[field.key] = fallback;
        break;
      case "number":
      case "integer":
        if (typeof fallback === "number") values[field.key] = fallback;
        break;
      case "boolean":
        if (typeof fallback === "boolean") values[field.key] = fallback;
        break;
      case "multiselect":
        if (Array.isArray(fallback)) {
          values[field.key] = fallback.filter(
            (item): item is string => typeof item === "string",
          );
        }
        break;
      default:
        break;
    }
  }
  return values;
}

// Limite numérico efetivo: só números finitos viram cota ("Infinity" e
// variantes são sentinels de "sem limite" — nunca barram a resposta).
function numericBound(bound: unknown): number | null {
  if (typeof bound === "number" && Number.isFinite(bound)) return bound;
  return null;
}

// Validação SOMENTE dos campos visíveis e suportados: obrigatório vazio,
// minLength/maxLength (string), minItems/maxItems (multiselect), faixa/inteiro
// (number/integer). Retorna a 1ª mensagem de erro ou null.
function validateFields(fields: FormField[], values: FormValues): string | null {
  for (const raw of fields) {
    const field = asField(raw);
    if (!isFieldVisible(field, values)) continue;
    if (isUnsupportedType(field.type)) continue;
    const label = field.title || field.key;
    const value = values[field.key];

    switch (field.type) {
      case "string": {
        const text = typeof value === "string" ? value.trim() : "";
        if (field.required && text === "") return `Campo obrigatório: ${label}`;
        if (text === "") continue;
        if (typeof field.minLength === "number" && text.length < field.minLength) {
          return `${label}: mínimo de ${field.minLength} caracteres`;
        }
        if (typeof field.maxLength === "number" && text.length > field.maxLength) {
          return `${label}: máximo de ${field.maxLength} caracteres`;
        }
        continue;
      }
      case "multiselect": {
        const items = Array.isArray(value) ? value : [];
        if (field.required && items.length === 0) return `Selecione ao menos uma opção em: ${label}`;
        if (items.length === 0) continue;
        if (typeof field.minItems === "number" && items.length < field.minItems) {
          return `${label}: mínimo de ${field.minItems} itens`;
        }
        if (typeof field.maxItems === "number" && items.length > field.maxItems) {
          return `${label}: máximo de ${field.maxItems} itens`;
        }
        continue;
      }
      case "boolean": {
        if (field.required && value === undefined) return `Campo obrigatório: ${label}`;
        continue;
      }
      case "number":
      case "integer": {
        if (value === undefined) {
          if (field.required) return `Campo obrigatório: ${label}`;
          continue;
        }
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return `${label}: informe um número válido`;
        }
        if (field.type === "integer" && !Number.isInteger(value)) {
          return `${label}: informe um número inteiro`;
        }
        const min = numericBound(field.minimum);
        const max = numericBound(field.maximum);
        if (min !== null && value < min) return `${label}: valor mínimo ${min}`;
        if (max !== null && value > max) return `${label}: valor máximo ${max}`;
        continue;
      }
      default:
        continue;
    }
  }
  return null;
}

// Answer final: só campos VISÍVEIS e suportados, sem valores vazios. Campos
// ocultos por hidden/when e external/desconhecidos NUNCA são enviados.
function buildAnswer(fields: FormField[], values: FormValues): FormAnswer {
  const answer: FormAnswer = {};
  for (const raw of fields) {
    const field = asField(raw);
    if (!isFieldVisible(field, values)) continue;
    if (isUnsupportedType(field.type)) continue;
    const value = values[field.key];
    if (value === undefined) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    answer[field.key] = value;
  }
  return answer;
}

// ------------------------------------------------------------------ campos

function StringTextInput({
  field,
  value,
  onChange,
}: {
  field: FieldLike;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
}) {
  const text = typeof value === "string" ? value : "";
  const handle = (event: { target: { value: string } }) =>
    onChange(event.target.value === "" ? undefined : event.target.value);
  const shared = {
    value: text,
    placeholder: field.placeholder,
    maxLength: field.maxLength,
    onChange: handle,
    className: INPUT_CLASS,
  };
  // Respostas longas (minLength alto) ganham textarea; demais seguem o format
  // do campo (email/uri/date/date-time) como input especializado.
  if ((field.minLength ?? 0) >= 40) return <textarea rows={3} {...shared} />;
  const type =
    field.format === "email"
      ? "email"
      : field.format === "uri"
        ? "url"
        : field.format === "date"
          ? "date"
          : field.format === "date-time"
            ? "datetime-local"
            : "text";
  return <input type={type} {...shared} />;
}

function StringOptionsInput({
  field,
  value,
  onChange,
}: {
  field: FieldLike;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
}) {
  const options = field.options ?? [];
  const selected = typeof value === "string" ? value : "";
  const [customText, setCustomText] = useState("");
  const customEnabled = field.custom === true;
  const radioName = useId();

  return (
    <div className="space-y-1.5">
      <div role="radiogroup" aria-label={field.title || field.key} className="space-y-1.5">
        {options.map((option) => {
          const active = selected === option.value && customText.trim() === "";
          return (
            <RadioOptionRow
              key={option.value}
              name={radioName}
              checked={active}
              label={option.label || option.value}
              description={option.description}
              onSelect={() => {
                setCustomText("");
                onChange(option.value);
              }}
            />
          );
        })}
      </div>
      {customEnabled && (
        <input
          value={customText}
          onChange={(event) => {
            const text = event.target.value;
            setCustomText(text);
            onChange(text.trim() === "" ? undefined : text);
          }}
          placeholder="ou digite sua resposta"
          className={INPUT_CLASS}
        />
      )}
    </div>
  );
}

function MultiselectInput({
  field,
  value,
  onChange,
}: {
  field: FieldLike;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
}) {
  const options = field.options ?? [];
  const selected = Array.isArray(value) ? value : [];
  const [customText, setCustomText] = useState("");
  const maxItems =
    typeof field.maxItems === "number" && Number.isFinite(field.maxItems)
      ? field.maxItems
      : Number.POSITIVE_INFINITY;
  const full = selected.length >= maxItems;

  function toggle(optionValue: string) {
    if (selected.includes(optionValue)) {
      onChange(selected.filter((item) => item !== optionValue));
    } else if (!full) {
      onChange([...selected, optionValue]);
    }
  }

  function addCustom() {
    const text = customText.trim();
    if (text === "" || selected.includes(text) || full) return;
    onChange([...selected, text]);
    setCustomText("");
  }

  return (
    <div className="space-y-1.5">
      <div role="group" aria-label={field.title || field.key} className="space-y-1.5">
        {options.map((option) => {
          const checked = selected.includes(option.value);
          const blocked = !checked && full;
          return (
            <label
              key={option.value}
              className={`flex min-h-8 w-full cursor-pointer items-start gap-2.5 rounded-md border px-2.5 py-1.5 transition-colors ${
                checked
                  ? "border-slate-700 bg-indigo-500/10"
                  : "border-slate-800 bg-slate-950/40 hover:bg-slate-800/50"
              } ${blocked ? "cursor-not-allowed opacity-50" : ""}`}
            >
              <span className="relative mt-px flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={blocked}
                  onChange={() => toggle(option.value)}
                  className="peer absolute inset-0 h-full w-full cursor-pointer appearance-none rounded-[4px] border border-slate-600 bg-slate-950 transition-colors checked:border-indigo-400 checked:bg-indigo-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50 disabled:cursor-not-allowed disabled:opacity-40"
                />
                <Check
                  className="pointer-events-none relative h-2.5 w-2.5 text-indigo-200 opacity-0 peer-checked:opacity-100"
                  aria-hidden
                />
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block text-xs leading-5 ${checked ? "text-slate-100" : "text-slate-300"}`}>
                  {option.label || option.value}
                </span>
                {option.description && (
                  <span className="mt-0.5 block text-[11px] leading-snug text-slate-500">
                    {option.description}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </div>
      {field.custom === true && (
        <div className="flex gap-1.5">
          <input
            value={customText}
            onChange={(event) => setCustomText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addCustom();
              }
            }}
            placeholder={full ? `limite de ${maxItems} itens atingido` : "adicionar outra opção"}
            disabled={full}
            className={INPUT_CLASS}
          />
          <button
            type="button"
            onClick={addCustom}
            disabled={full || customText.trim() === ""}
            className="shrink-0 rounded-md border border-slate-800 px-2.5 py-2 text-xs text-slate-300 transition-colors hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50 disabled:opacity-50"
          >
            Adicionar
          </button>
        </div>
      )}
    </div>
  );
}

function BooleanInput({
  label,
  value,
  onChange,
}: {
  label?: string;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
}) {
  const radioName = useId();
  const options = [
    { optionValue: true as FormValue, label: "Sim" },
    { optionValue: false as FormValue, label: "Não" },
  ];
  return (
    <div role="radiogroup" aria-label={label} className="space-y-1.5">
      {options.map(({ optionValue, label: optionLabel }) => (
        <RadioOptionRow
          key={optionLabel}
          name={radioName}
          checked={value === optionValue}
          label={optionLabel}
          onSelect={() => onChange(optionValue)}
        />
      ))}
    </div>
  );
}

// Atributo min/max do input: só números finitos (sentinels viram "sem cota").
function boundAttribute(bound: unknown): string | undefined {
  if (typeof bound === "number" && Number.isFinite(bound)) return String(bound);
  return undefined;
}

function NumberInput({
  field,
  integer,
  value,
  onChange,
}: {
  field: FieldLike;
  integer: boolean;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
}) {
  const raw = typeof value === "number" ? String(value) : "";
  return (
    <input
      type="number"
      step={integer ? 1 : "any"}
      min={boundAttribute(field.minimum)}
      max={boundAttribute(field.maximum)}
      value={raw}
      onChange={(event) => {
        if (event.target.value === "") {
          onChange(undefined);
          return;
        }
        const parsed = Number(event.target.value);
        onChange(Number.isFinite(parsed) ? parsed : undefined);
      }}
      className={INPUT_CLASS}
    />
  );
}

function FormFieldInput({
  field,
  value,
  onChange,
}: {
  field: FieldLike;
  value: FormValue | undefined;
  onChange: (value: FormValue | undefined) => void;
}) {
  switch (field.type) {
    case "string":
      return field.options && field.options.length > 0 ? (
        <StringOptionsInput field={field} value={value} onChange={onChange} />
      ) : (
        <StringTextInput field={field} value={value} onChange={onChange} />
      );
    case "multiselect":
      return <MultiselectInput field={field} value={value} onChange={onChange} />;
    case "boolean":
      return <BooleanInput label={field.title || field.key} value={value} onChange={onChange} />;
    case "number":
    case "integer":
      return (
        <NumberInput field={field} integer={field.type === "integer"} value={value} onChange={onChange} />
      );
    default:
      return null;
  }
}

export function QuestionFormCard({ form }: { form: QuestionForm }) {
  const fields = form.fields;
  const [values, setValues] = useState<FormValues>(() => initialFormValues(fields));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function setValue(key: string, value: FormValue | undefined) {
    setValues((current) => {
      const next = { ...current };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });
  }

  // Trava de clique duplo; em erro os valores preenchidos PERMANECEM (o estado
  // não é tocado) e a mensagem aparece embaixo do botão.
  async function submit() {
    if (submitting) return;
    const problem = validateFields(fields, values);
    if (problem) {
      setError(problem);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await postJson(`/api/agents/${form.agentId}/forms/${form.id}/reply`, {
        answer: buildAnswer(fields, values),
      });
      // Sucesso: o servidor emite interaction.form.resolved e o card some.
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  }

  const visible = fields.map(asField).filter((field) => isFieldVisible(field, values));
  const hasSupported = visible.some((field) => !isUnsupportedType(field.type));

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5">
      <div className="flex items-center gap-2">
        <HelpCircle className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
        <h4 className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-200">
          {form.title}
        </h4>
        {form.fromSubagent && <Badge tone="cyan">subagente</Badge>}
      </div>

      {visible.length === 0 ? (
        <p className="mt-2 text-[11px] text-slate-500">
          Nenhuma pergunta visível — responda no texto do chat ou cancele o turno.
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          {visible.map((field) => (
            <div key={field.key}>
              <p className="text-xs font-medium leading-5 text-slate-300">
                {field.title || field.key}
                {field.required && (
                  <span className="ml-1 text-rose-300" title="obrigatório">
                    *
                  </span>
                )}
              </p>
              {field.description && (
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                  {field.description}
                </p>
              )}
              <div className="mt-1.5">
                {isUnsupportedType(field.type) ? (
                  <p className="rounded-md border border-slate-800 bg-slate-950/50 px-2.5 py-1.5 text-[11px] leading-relaxed text-slate-400">
                    Campo não suportado diretamente — responda no texto ou cancele o turno.
                  </p>
                ) : (
                  <FormFieldInput
                    field={field}
                    value={values[field.key]}
                    onChange={(value) => setValue(field.key, value)}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {hasSupported && (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => void submit()}
            disabled={submitting}
            className="min-h-8 rounded-md bg-indigo-500 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/50 disabled:opacity-50"
          >
            {submitting ? (
              <span className="flex items-center gap-2">
                <Spinner /> enviando…
              </span>
            ) : (
              "Enviar resposta"
            )}
          </button>
        </div>
      )}
      {error && (
        <p className="mt-1.5 text-[11px] text-rose-300" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- aprovação

// Aprovação inline pedida pelo agente ao humano (colaboração do escritório):
// o agente ENCERROU o turno e espera a decisão — card dedicado (violeta,
// família própria, longe do âmbar das permissões e do índigo das perguntas).
// `pergunta` em destaque; `contexto` limpo (recolhível quando longo); motivo
// opcional inline ao recusar. Responder em sucesso faz o servidor emitir o
// resolved e o card sumir sozinho.
export function ApprovalRequestCard({ approval }: { approval: ApprovalRequest }) {
  const [busy, setBusy] = useState<"aprovada" | "rejeitada" | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // stepLabel não integra o contrato atual — badge discreto DEFENSIVO (só
  // aparece se uma versão futura trouxer o campo).
  const stepLabel = (approval as ApprovalRequest & { stepLabel?: string }).stepLabel;
  const contexto = approval.contexto?.trim() ?? "";
  const longContext = contexto.length > 160;

  // Trava de clique duplo: busy !== null desliga os botões até a resposta
  // voltar (sucesso -> o card some via resolved; erro -> busy libera de novo
  // e a mensagem fica preservada para nova tentativa).
  async function reply(decisao: "aprovada" | "rejeitada") {
    if (busy) return;
    setBusy(decisao);
    setError(null);
    try {
      await postJson(`/api/agents/${approval.agentId}/approvals/${approval.id}/reply`, {
        decisao,
        ...(decisao === "rejeitada" && feedback.trim() !== ""
          ? { feedback: feedback.trim() }
          : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  }

  return (
    <div className="rounded-xl border border-violet-400/25 bg-violet-400/[0.05] p-3.5" role="alert">
      <div className="flex items-center gap-2">
        <BadgeCheck className="h-4 w-4 shrink-0 text-violet-300" aria-hidden />
        <h4 className="min-w-0 flex-1 truncate text-xs font-semibold text-violet-100">
          Aprovação solicitada
        </h4>
        {stepLabel && <Badge tone="neutral">{stepLabel}</Badge>}
      </div>

      <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-200">
        {approval.pergunta}
      </p>

      {contexto &&
        (longContext ? (
          <div className="mt-2">
            <button
              type="button"
              onClick={() => setShowContext((value) => !value)}
              aria-expanded={showContext}
              className="text-[10px] font-medium text-slate-400 transition-colors hover:text-slate-200"
            >
              {showContext ? "Ocultar contexto" : "Ver contexto"}
            </button>
            {showContext && (
              <p className="mt-1.5 whitespace-pre-wrap break-words rounded-md bg-slate-950/60 px-2 py-1.5 text-[11px] leading-relaxed text-slate-400">
                {contexto}
              </p>
            )}
          </div>
        ) : (
          <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">{contexto}</p>
        ))}

      {!rejecting ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => void reply("aprovada")}
            disabled={busy !== null}
            className="rounded-md border border-emerald-400/30 bg-emerald-400/10 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-400/20 disabled:opacity-50"
          >
            Aprovar
          </button>
          <button
            type="button"
            onClick={() => {
              setRejecting(true);
              setError(null);
            }}
            disabled={busy !== null}
            className="rounded-md border border-rose-400/30 bg-rose-400/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-200 hover:bg-rose-400/20 disabled:opacity-50"
          >
            Recusar
          </button>
        </div>
      ) : (
        <div className="mt-3 flex items-center gap-1.5">
          <input
            autoFocus
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void reply("rejeitada");
              }
              if (event.key === "Escape") {
                setRejecting(false);
                setFeedback("");
              }
            }}
            placeholder="motivo (opcional) — Enter confirma"
            maxLength={280}
            disabled={busy !== null}
            className="min-w-0 flex-1 rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-rose-400/50 focus:outline-none disabled:opacity-50"
          />
          <button
            type="button"
            onClick={() => void reply("rejeitada")}
            disabled={busy !== null}
            title="confirmar a recusa"
            aria-label="Confirmar"
            className="shrink-0 rounded-md border border-rose-400/30 bg-rose-400/10 p-1.5 text-rose-200 hover:bg-rose-400/20 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => {
              setRejecting(false);
              setFeedback("");
            }}
            disabled={busy !== null}
            title="cancelar"
            aria-label="Cancelar"
            className="shrink-0 rounded-md border border-slate-600 p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      )}

      {error && (
        <p className="mt-1.5 text-[11px] text-rose-300" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ wrapper

// Referências estáveis para o seletor do store (evita re-render com [] novo).
const EMPTY_PERMISSIONS: PermissionRequest[] = [];
const EMPTY_FORMS: QuestionForm[] = [];
const EMPTY_APPROVALS: ApprovalRequest[] = [];

// Cards de interação do agente: permissões, aprovações e perguntas — logo
// acima do composer (AgentChatDrawer), independentemente do streaming.
export function InteractionCards({ agentId }: { agentId: string }) {
  const permissions = useOrqStore((s) => s.pendingPermissions[agentId] ?? EMPTY_PERMISSIONS);
  const approvals = useOrqStore((s) => s.pendingApprovals[agentId] ?? EMPTY_APPROVALS);
  const forms = useOrqStore((s) => s.pendingForms[agentId] ?? EMPTY_FORMS);
  if (permissions.length === 0 && approvals.length === 0 && forms.length === 0) return null;
  return (
    <div className="mb-2 space-y-2.5">
      {permissions.map((request) => (
        <PermissionRequestCard key={request.id} request={request} />
      ))}
      {approvals.map((approval) => (
        <ApprovalRequestCard key={approval.id} approval={approval} />
      ))}
      {forms.map((form) => (
        <QuestionFormCard key={form.id} form={form} />
      ))}
    </div>
  );
}
