import { useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";

// Markdown seguro do chat (Fase 2): react-markdown + remark-gfm — SEM HTML cru
// (o renderizador não executa HTML do markdown; sem vetor de XSS). Cobre listas,
// tabelas (GFM), negrito/itálico, inline code, citações e blocos de código
// destacados com botão de ícone copiar (feedback breve: ícone de check).
// Streaming: durante o turno (chat.delta) o texto entra como texto leve
// (whitespace-pre-wrap, sem parse); o Markdown completo renderiza no chat.done
// (mensagem persistida re-renderiza com streaming=false) — sem throttle
// necessário, cada delta só atualiza texto puro.
// Fase 4 (UX arejado): respiro extra entre parágrafos/listas/tabelas/código
// (my-2/my-3, leading-relaxed) para leitura confortável na bolha text-sm.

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
  if (!text) return null;
  if (streaming) {
    // Texto leve durante o streaming: sem parse de Markdown a cada delta.
    return <p className="whitespace-pre-wrap break-words leading-relaxed">{text}</p>;
  }
  return (
    <div className="break-words leading-relaxed">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
