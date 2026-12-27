import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";

// Markdown seguro do chat (Fase 2): react-markdown + remark-gfm — SEM HTML cru
// (o renderizador não executa HTML do markdown; sem vetor de XSS). Cobre listas,
// tabelas (GFM), negrito/itálico, inline code, citações e blocos de código
// destacados com botão de ícone copiar (feedback breve: ícone de check).
// Streaming (Fase 5): o texto revelado suavemente (~60 fps pelo
// useSmoothStream) é parseado como Markdown AQUI com throttle de ~100 ms
// (leading + trailing) — a aba nunca trava re-parseando 60×/s; ao finalizar
// (streaming=false) o parse completo renderiza na hora. O parse em si fica em
// useMemo: só o valor throttled (≤10 Hz) recria a árvore do ReactMarkdown.
// Fase 4 (UX arejado): respiro extra entre parágrafos/listas/tabelas/código
// (my-2/my-3, leading-relaxed) para leitura confortável na bolha text-sm.

// Janela do throttle de parse durante o streaming (~80–120 ms pedidos).
const STREAM_PARSE_INTERVAL_MS = 100;

// Throttle leading + trailing: o primeiro valor passa na hora; os seguintes
// coalescem numa janela de `intervalMs` (o trailing sempre pega o MAIS
// RECENTE — nada de último pedaço perdido quando o stream pausa).
function useThrottledValue<T>(value: T, intervalMs: number): T {
  const [throttled, setThrottled] = useState(value);
  const lastRunRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    const now = Date.now();
    const elapsed = now - lastRunRef.current;
    if (elapsed >= intervalMs) {
      lastRunRef.current = now;
      setThrottled(value);
      return;
    }
    // Trailing já agendado: ele vai publicar o valueRef mais novo.
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastRunRef.current = Date.now();
      setThrottled(valueRef.current);
    }, intervalMs - elapsed);
  }, [value, intervalMs]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return throttled;
}

// Cópia compartilhada (botão de código + menu "Copiar resposta" da bolha):
// clipboard indisponível → false, nunca mentir com "Copiado".
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// Botão de copiar reutilizável (blocos de código; a resposta copiada via
// menu ⋯ da bolha usa copyTextToClipboard diretamente).
export function CopyTextButton({
  getText,
  label = "Copiar",
  className,
}: {
  getText: () => string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  async function handleCopy() {
    if (!(await copyTextToClipboard(getText()))) return;
    setCopied(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={className}
      title={copied ? "Copiado" : label}
      aria-label={copied ? "Copiado" : label}
    >
      {copied ? (
        <Check className="h-3 w-3" aria-hidden />
      ) : (
        <Copy className="h-3 w-3" aria-hidden />
      )}
    </button>
  );
}

// Bloco de código: destaque visual + botão de copiar. O texto é lido do <pre>
// no clique (textContent — sempre fiel ao conteúdo renderizado).
function CodeBlock({ children }: { children?: ReactNode }) {
  const preRef = useRef<HTMLPreElement | null>(null);
  return (
    <div className="relative my-3">
      <pre
        ref={preRef}
        className="overflow-x-auto rounded-md border border-slate-700/60 bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed text-slate-100 [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0"
      >
        {children}
      </pre>
      <CopyTextButton
        getText={() => preRef.current?.textContent ?? ""}
        className="absolute right-1.5 top-1.5 rounded border border-slate-600/70 bg-slate-800/90 p-1 text-slate-400 hover:text-slate-200"
      />
    </div>
  );
}

// Overrides de tipografia: o Tailwind preflight reseta headings/listas/tabelas,
// então cada elemento do Markdown traz o próprio estilo (bolha text-xs).
const COMPONENTS: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // Inline code ganha "chip"; dentro de <pre> o CSS do CodeBlock neutraliza.
  code: ({ children, className }) => (
    <code className={`rounded bg-slate-700/40 px-1 py-0.5 ${className ?? ""}`}>
      {children}
    </code>
  ),
  p: ({ children }) => <p className="my-2 leading-relaxed first:mt-0 last:mb-0">{children}</p>,
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-indigo-300 underline decoration-indigo-400/40 hover:text-indigo-200"
    >
      {children}
    </a>
  ),
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
  // Task list (GFM): o checkbox do remark-gfm entra como <input> no <li>.
  li: ({ children }) => (
    <li className="leading-relaxed [&_input]:mr-1.5 [&_input]:align-middle">{children}</li>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-slate-600 pl-3 italic leading-relaxed text-slate-300/90">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-slate-700" />,
  img: ({ src, alt }) => (
    <img src={src} alt={alt ?? ""} className="my-2 max-w-full rounded-md" />
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto">
      <table className="min-w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-slate-700 bg-slate-800/60 px-2.5 py-1.5 text-left font-semibold">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border border-slate-700 px-2.5 py-1.5 align-top">{children}</td>
  ),
  h1: ({ children }) => (
    <h1 className="mb-1.5 mt-3 text-sm font-bold leading-relaxed first:mt-0">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="mb-1.5 mt-3 text-[13px] font-semibold leading-relaxed first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mb-1 mt-2.5 text-xs font-semibold leading-relaxed first:mt-0">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mb-1 mt-2.5 text-xs font-semibold leading-relaxed first:mt-0">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="mb-1 mt-2 text-xs font-semibold leading-relaxed first:mt-0">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="mb-1 mt-2 text-xs font-semibold leading-relaxed first:mt-0">{children}</h6>
  ),
};

export function MarkdownContent({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  // Streaming: valor throttled (~100 ms) alimenta o parse; finalização
  // (streaming=false) usa o texto COMPLETO na hora. O hook roda sempre
  // (regra dos hooks); o bypass é só a escolha do `display`.
  const throttled = useThrottledValue(text, STREAM_PARSE_INTERVAL_MS);
  const display = streaming ? throttled : text;
  // Memo no texto exibido: 60 fps de re-render do pai não recriam a árvore —
  // só a atualização throttled (≤10 Hz) re-parseia.
  const parsed = useMemo(
    () => (
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {display}
      </ReactMarkdown>
    ),
    [display],
  );
  if (!display) return null;
  return <div className="break-words leading-relaxed">{parsed}</div>;
}
