import type { SidecarEventFrame } from "../opencode/OpencodeAdapter.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";

export type FrameHandler = (frame: SidecarEventFrame) => void;
export type RestartHandler = (previousPid: number | null) => void;

// Ponte estável para o stream SSE do side-car. O SidecarManager troca de
// processo a cada restart (pid muda) e getAdapter() devolve uma instância
// nova; o bridge mantém UMA assinatura viva, reconectando quando o pid
// reportado por /api/info muda, e notifica ouvintes de restart.
export class SidecarEventBridge {
  private readonly handlers = new Set<FrameHandler>();
  private readonly restartHandlers = new Set<RestartHandler>();
  private unsubscribe: (() => void) | null = null;
  private subscribedPid: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly sidecar: SidecarManager,
    private readonly logger: {
      info: (msg: string) => void;
      warn: (msg: string) => void;
    },
  ) {}

  start(pollMs = 2_000): void {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.teardown();
  }

  private refresh(): void {
    const status = this.sidecar.status();
    if (!status.running || !status.ready) {
      this.teardown();
      return;
    }
    if (this.unsubscribe && this.subscribedPid === status.pid) return;

    const previousPid = this.subscribedPid;
    this.teardown();

    const adapter = this.sidecar.getAdapter();
    if (!adapter) return;
    this.subscribedPid = status.pid;
    this.unsubscribe = adapter.subscribeEvents(
      (frame) => {
        for (const handler of this.handlers) {
          try {
            handler(frame);
          } catch {
            // handler isolado
          }
        }
      },
      (error) => this.logger.warn(`stream SSE do side-car: ${String(error)}`),
    );
    this.logger.info(`bridge assinado ao stream de eventos (pid ${status.pid})`);

    if (previousPid !== null && previousPid !== status.pid) {
      for (const handler of this.restartHandlers) {
        try {
          handler(previousPid);
        } catch {
          // handler isolado
        }
      }
    }
  }

  private teardown(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.subscribedPid = null;
  }

  onFrame(handler: FrameHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  onRestart(handler: RestartHandler): () => void {
    this.restartHandlers.add(handler);
    return () => {
      this.restartHandlers.delete(handler);
    };
  }
}
