import type { ReactNode } from "react";

// Primitivas de UI compartilhadas (linguagem visual única do site):
// - Badge: pílula de status — cor suave, sem borda saturada, dot opcional;
// - Alert: banner inline (info/sucesso/aviso/perigo) com dot e ação opcional;
// - Spinner: indicador de carregamento.
// Feedback efêmero (resultado de ações) vai por toast do sonner — ver App.tsx.

export type BadgeTone =
  | "neutral"
  | "success"
  | "info"
  | "warning"
  | "danger"
  | "accent"
  | "cyan"
  | "violet"
  | "orange";

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: "bg-slate-400/10 text-slate-400",
  success: "bg-emerald-400/10 text-emerald-300/90",
  info: "bg-sky-400/10 text-sky-300/90",
  warning: "bg-amber-400/10 text-amber-300/90",
  danger: "bg-rose-400/10 text-rose-300/90",
  accent: "bg-indigo-400/10 text-indigo-300/90",
  cyan: "bg-cyan-400/10 text-cyan-300/90",
  violet: "bg-violet-400/10 text-violet-300/90",
  orange: "bg-orange-400/10 text-orange-300/90",
};

const BADGE_DOTS: Record<BadgeTone, string> = {
  neutral: "bg-slate-400",
  success: "bg-emerald-400",
  info: "bg-sky-400",
  warning: "bg-amber-400",
  danger: "bg-rose-400",
  accent: "bg-indigo-400",
  cyan: "bg-cyan-400",
  violet: "bg-violet-400",
  orange: "bg-orange-400",
};

export function Badge({
  tone = "neutral",
  dot = false,
  title,
  className = "",
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium leading-4 ${BADGE_TONES[tone]} ${className}`}
    >
      {dot && <span aria-hidden className={`h-1 w-1 shrink-0 rounded-full ${BADGE_DOTS[tone]}`} />}
      {children}
    </span>
  );
}

export type AlertTone = "info" | "success" | "warning" | "danger";

const ALERT_TONES: Record<AlertTone, string> = {
  info: "border-sky-400/20 bg-sky-400/[0.06] text-sky-200/90",
  success: "border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-200/90",
  warning: "border-amber-400/20 bg-amber-400/[0.06] text-amber-200/90",
  danger: "border-rose-400/20 bg-rose-400/[0.06] text-rose-200/90",
};

const ALERT_DOTS: Record<AlertTone, string> = {
  info: "bg-sky-400",
  success: "bg-emerald-400",
  warning: "bg-amber-400",
  danger: "bg-rose-400",
};

export function Alert({
  tone = "info",
  icon,
  action,
  onClose,
  className = "",
  children,
}: {
  tone?: AlertTone;
  /** Substitui o dot à esquerda (ex.: Spinner durante operação). */
  icon?: ReactNode;
  action?: ReactNode;
  onClose?: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={`flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs ${ALERT_TONES[tone]} ${className}`}
    >
      {icon ?? (
        <span aria-hidden className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${ALERT_DOTS[tone]}`} />
      )}
      <div className="min-w-0 flex-1">{children}</div>
      {action}
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label="fechar aviso"
          className="shrink-0 opacity-50 transition-opacity hover:opacity-100"
        >
          ✕
        </button>
      )}
    </div>
  );
}

export function Spinner({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`inline-block shrink-0 animate-spin rounded-full border-2 border-slate-500 border-t-transparent ${className}`}
    />
  );
}
