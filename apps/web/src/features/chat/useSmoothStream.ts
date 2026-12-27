import { useEffect, useRef, useState } from "react";

// Escrita suave do streaming (Fase 5): o texto do turno (`stream.text`, que
// cresce a cada chat.delta) é revelado CONTINUAMENTE por requestAnimationFrame
// (~60 fps) em vez de saltar na rajada de cada delta.
//
// Velocidade ADAPTATIVA (perseguição exponencial): poucos chars pendentes ->
// revela ~1 char/frame (digitação suave); backlog grande (geração rápida) ->
// revela uma fração proporcional do backlog por frame, nunca ficando para
// trás. O passo escala com o dt real do frame (telas 30/120 Hz mantêm a mesma
// velocidade aparente) e o dt é limitado (aba em segundo plano não "salta").
//
// Fim do turno (`active` vira false — chat.done): drena o restante rápido
// (~STREAM_DRAIN_MS no total) antes de a mensagem persistida assumir, sem
// flicker/salto. Interrompido/erro (`cut`) ou prefers-reduced-motion: corta e
// exibe tudo imediatamente. Lógica de passo é PURA (`revealStepChars`) —
// testável sem DOM.

export const STREAM_FRAME_MS = 1000 / 60;
// Janela total do dreno final no chat.done (~150–250 ms pedidos).
export const STREAM_DRAIN_MS = 200;
// Fração do backlog revelada por frame (perseguição): backlog 10 -> ~3 chars;
// backlog 1000 -> ~220 (recupera em ~6 frames). Nunca fica para trás.
const CHASE_RATIO = 0.22;
// Limite de dt: volta de aba em background não revela centenas de chars de uma vez.
const MAX_FRAME_DT_MS = 64;

// Chars a revelar NESTE frame (a 60 fps), dado o backlog pendente.
// - chase (turno ativo, `drainTotal` null): máximo(1, backlog * CHASE_RATIO)
//   — suave com pouco pendente, proporcionalmente rápida com muito; nunca
//   fica para trás;
// - drain (turno acabou): passo LINEAR = backlog CONGELADO no início do
//   dreno / frames da janela (~12) — esvazia em ~STREAM_DRAIN_MS
//   independentemente do tamanho (dividir o backlog CORRENTE por 12 seria
//   exponencial: 240 chars levariam ~700 ms para acabar).
export function revealStepChars(backlog: number, drainTotal: number | null): number {
  if (backlog <= 0) return 0;
  if (drainTotal !== null) {
    return Math.max(1, Math.ceil(drainTotal / (STREAM_DRAIN_MS / STREAM_FRAME_MS)));
  }
  return Math.max(1, Math.ceil(backlog * CHASE_RATIO));
}

// prefers-reduced-motion vivo: o usuário pode mudar a preferência no meio da
// sessão — acompanha via change event.
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

export type SmoothStreamOptions = {
  // Turno em andamento (chat.delta ainda chegando): modo perseguição.
  active: boolean;
  // Interrompido/erro: exibe tudo na hora, sem animação (e dreno concluído).
  cut?: boolean;
  // Chamado UMA vez quando o backlog termina com o turno parado (dreno
  // concluído, cortado ou nada a revelar) — o pai troca pela mensagem
  // persistida / desmonta a bolha de streaming.
  onDrained?: () => void;
};

// Revela `target` de forma suave; devolve o texto já revelado.
// - Monta com o backlog atual já visível (reabrir o drawer no meio do turno
//   não rebobina a resposta);
// - `target` encolhendo (reset do stream / novo turno): sincroniza sem animar;
// - reduced motion / `cut`: sempre exibição imediata.
export function useSmoothStream(
  target: string,
  { active, cut = false, onDrained }: SmoothStreamOptions,
): string {
  const [revealed, setRevealed] = useState(target);
  const revealedLenRef = useRef(target.length);
  const targetRef = useRef(target);
  const activeRef = useRef(active);
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number | null>(null);
  const drainedNotifiedRef = useRef(false);
  // Modo dreno: backlog CONGELADO quando o turno parou (passo linear do
  // revealStepChars). `wasActiveRef` detecta a entrada true->false (e a
  // montagem já parada — reabrir o drawer no pós-done — nasce como true).
  const drainTotalRef = useRef<number | null>(null);
  const wasActiveRef = useRef(true);
  const onDrainedRef = useRef(onDrained);
  // O frame lê refs (target/active mudam entre frames sem recriar o loop).
  const frameRef = useRef<(ts: number) => void>(() => {});
  const reduced = usePrefersReducedMotion();

  targetRef.current = target;
  activeRef.current = active;
  onDrainedRef.current = onDrained;

  frameRef.current = (ts: number) => {
    const last = lastTsRef.current ?? ts;
    lastTsRef.current = ts;
    const dt = Math.min(Math.max(ts - last, 0), MAX_FRAME_DT_MS);
    const current = targetRef.current;
    let len = revealedLenRef.current;
    const backlog = current.length - len;
    if (backlog > 0) {
      // Escala com o fps real: 30 Hz revela o dobro por frame, mesma velocidade.
      const drainTotal = activeRef.current ? null : (drainTotalRef.current ?? backlog);
      const step = revealStepChars(backlog, drainTotal) * (dt / STREAM_FRAME_MS);
      len = Math.min(current.length, len + Math.max(1, Math.round(step)));
      revealedLenRef.current = len;
      setRevealed(current.slice(0, len));
    }
    if (len >= current.length) {
      // Completo: desliga o loop; dreno concluído notifica o pai (uma vez).
      rafRef.current = null;
      lastTsRef.current = null;
      if (!activeRef.current && !drainedNotifiedRef.current) {
        drainedNotifiedRef.current = true;
        onDrainedRef.current?.();
      }
    } else {
      rafRef.current = requestAnimationFrame((next) => frameRef.current(next));
    }
  };

  useEffect(() => {
    // Turno novo: permite notificar o dreno de novo no próximo fim.
    if (active) drainedNotifiedRef.current = false;

    // Entrada no modo dreno (turno parado com backlog): congela o total para
    // o passo linear (~STREAM_DRAIN_MS no total, independente do tamanho).
    if (!active && wasActiveRef.current) {
      drainTotalRef.current = Math.max(0, target.length - revealedLenRef.current);
    }
    wasActiveRef.current = active;

    // Reduced motion / corte / nada a revelar: mostra tudo imediatamente.
    if (cut || reduced || target.length === 0) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastTsRef.current = null;
      if (revealedLenRef.current !== target.length) {
        revealedLenRef.current = target.length;
        setRevealed(target);
      }
      if (!active && !drainedNotifiedRef.current) {
        drainedNotifiedRef.current = true;
        onDrainedRef.current?.();
      }
      return;
    }

    // Alvo encolheu (reset do stream): sincroniza sem animar; um loop que
    // ainda esteja rodando se desliga sozinho no próximo frame (backlog <= 0).
    if (target.length < revealedLenRef.current) {
      revealedLenRef.current = target.length;
      setRevealed(target);
      return;
    }

    // Tudo já revelado: turno parado = dreno concluído (avisa uma vez).
    if (revealedLenRef.current >= target.length) {
      if (!active && !drainedNotifiedRef.current) {
        drainedNotifiedRef.current = true;
        onDrainedRef.current?.();
      }
      return;
    }

    // Liga o loop (se já roda, o frame existente lê o novo target).
    if (rafRef.current === null) {
      lastTsRef.current = null;
      rafRef.current = requestAnimationFrame((ts) => frameRef.current(ts));
    }
  }, [target, active, cut, reduced]);

  // Unmount: cancela frames pendentes.
  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    },
    [],
  );

  return revealed;
}
