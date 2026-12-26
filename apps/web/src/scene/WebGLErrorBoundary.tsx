import { Component, type ErrorInfo, type ReactNode } from "react";

// Boundary de erro do Canvas 3D: qualquer exceção de renderização/WebGL dentro
// dos filhos derruba apenas a cena e alterna para o fallback 2D limpo (o pai
// decide o que mostrar via onFallback). Perda de contexto GPU
// (webglcontextlost) é tratada em OfficeScene.onCreated e também chama
// onFallback — aqui cobrimos o caminho de exceção síncrona/async do React.

type WebGLErrorBoundaryProps = {
  onFallback: (reason: string) => void;
  children: ReactNode;
};

type WebGLErrorBoundaryState = { failed: boolean };

export class WebGLErrorBoundary extends Component<WebGLErrorBoundaryProps, WebGLErrorBoundaryState> {
  override state: WebGLErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): WebGLErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    const detail = errorInfo.componentStack?.trim();
    this.props.onFallback(
      detail ? `${error.message} (${detail.split("\n")[0]?.trim() ?? ""})` : error.message,
    );
  }

  override render(): ReactNode {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

/** Sonda suporte a WebGL antes de montar o Canvas (GPU bloqueada/indisponível). */
export function isWebGLAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ??
      canvas.getContext("webgl") ??
      canvas.getContext("experimental-webgl");
    return gl !== null;
  } catch {
    return false;
  }
}
