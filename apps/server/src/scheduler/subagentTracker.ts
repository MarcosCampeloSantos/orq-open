import type { SubagentInfo } from "@orq-open/shared";
import type { SidecarEventFrame } from "../opencode/OpencodeAdapter.js";

// Rastreamento de subagentes por parentID (contrato confirmado no OpenAPI do
// motor v2.6.7 — GET /openapi.json):
// - POST /api/session aceita parentID: a sessão filha é criada no location do
//   pai e, ao concluir, entrega a última resposta ao pai como
//   <background-result kind="subagent">;
// - evento `session.created`: data.{sessionID, parentID?, title?, agent?, model?};
// - evento `session.status`:  data.{sessionID, status: {type: "idle"|"retry"|"busy"}};
// - evento `session.idle`:    data.{sessionID};
// - eventos `session.execution.started|succeeded|failed|interrupted`.
//
// Mapeamento de status (SubagentInfo):
// - created/busy/retry/execution.started -> "running" (sempre sobrescreve);
// - execution.succeeded -> "done"; execution.failed|interrupted -> "error"
//   (terminais: sobrevivem a session.idle posterior);
// - session.idle / status idle -> "idle" SOMENTE se estava "running"
//   (preserva done/error como desfecho do último turno).
export class SubagentTracker {
  private readonly byParent = new Map<string, Map<string, SubagentInfo>>();
  private readonly parentByChild = new Map<string, string>();

  // Registra uma sessão filha sob o pai. Chamado pelo frame session.created
  // (com parentID) — status inicial "running": o task tool do motor dispara a
  // filha imediatamente; frames posteriores corrigem se necessário.
  add(
    parentSessionId: string,
    child: { id: string; title?: string | null; modelId?: string | null },
  ): void {
    if (!parentSessionId || !child.id) return;
    let siblings = this.byParent.get(parentSessionId);
    if (!siblings) {
      siblings = new Map();
      this.byParent.set(parentSessionId, siblings);
    }
    siblings.set(child.id, {
      id: child.id,
      title: child.title ?? "",
      status: "running",
      modelId: child.modelId ?? null,
    });
    this.parentByChild.set(child.id, parentSessionId);
  }

  // Aplica um frame do motor. Devolve o parentSessionId afetado (para o
  // scheduler reavaliar a espera do pai) ou null se o frame não toca filhos
  // rastreados.
  applyFrame(frame: SidecarEventFrame): string | null {
    const data = frame.data ?? {};
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : "";

    switch (frame.type) {
      case "session.created": {
        const parentId = typeof data.parentID === "string" ? data.parentID : "";
        if (!parentId || !sessionId) return null;
        this.add(parentId, {
          id: sessionId,
          title: typeof data.title === "string" ? data.title : null,
          modelId: readModelId(data.model),
        });
        return parentId;
      }
      case "session.deleted": {
        if (!sessionId) return null;
        return this.remove(sessionId);
      }
      case "session.status": {
        if (!sessionId) return null;
        const type = (data.status as { type?: unknown } | undefined)?.type;
        if (type === "busy" || type === "retry") return this.setStatus(sessionId, "running");
        if (type === "idle") return this.setStatusIfRunning(sessionId, "idle");
        return null;
      }
      case "session.idle": {
        if (!sessionId) return null;
        return this.setStatusIfRunning(sessionId, "idle");
      }
      case "session.execution.started": {
        if (!sessionId) return null;
        return this.setStatus(sessionId, "running");
      }
      case "session.execution.succeeded": {
        if (!sessionId) return null;
        return this.setStatus(sessionId, "done");
      }
      case "session.execution.failed":
      case "session.execution.interrupted": {
        if (!sessionId) return null;
        return this.setStatus(sessionId, "error");
      }
      default:
        return null;
    }
  }

  // Sessão filha -> sessão pai (para o scheduler atribuir interações de
  // subagentes ao agente dono do run). null se a sessão não é filha rastreada.
  resolveParentSessionId(sessionId: string): string | null {
    return this.parentByChild.get(sessionId) ?? null;
  }

  list(parentSessionId: string): SubagentInfo[] {
    const siblings = this.byParent.get(parentSessionId);
    return siblings ? [...siblings.values()] : [];
  }

  runningCount(parentSessionId: string): number {
    return this.list(parentSessionId).filter((sub) => sub.status === "running").length;
  }

  clear(parentSessionId: string): void {
    for (const sub of this.list(parentSessionId)) this.parentByChild.delete(sub.id);
    this.byParent.delete(parentSessionId);
  }

  // ---- internos -------------------------------------------------------

  private setStatus(sessionId: string, status: SubagentInfo["status"]): string | null {
    const sub = this.find(sessionId);
    if (!sub) return null;
    sub.status = status;
    return this.parentByChild.get(sessionId) ?? null;
  }

  // idle não sobrescreve desfecho terminal (done/error): um session.idle
  // posterior ao execution.succeeded não pode "rebaixar" o subagente.
  private setStatusIfRunning(sessionId: string, status: SubagentInfo["status"]): string | null {
    const sub = this.find(sessionId);
    if (!sub || sub.status !== "running") return null;
    sub.status = status;
    return this.parentByChild.get(sessionId) ?? null;
  }

  private remove(sessionId: string): string | null {
    const parentId = this.parentByChild.get(sessionId);
    if (!parentId) return null;
    this.byParent.get(parentId)?.delete(sessionId);
    this.parentByChild.delete(sessionId);
    return parentId;
  }

  private find(sessionId: string): SubagentInfo | undefined {
    const parentId = this.parentByChild.get(sessionId);
    if (!parentId) return undefined;
    return this.byParent.get(parentId)?.get(sessionId);
  }
}

// modelId defensivo: Model.Ref do motor traz {id} ou {modelID} conforme a
// versão (Session.Info usa {id, providerID}); cobrimos os dois.
function readModelId(model: unknown): string | null {
  if (!model || typeof model !== "object") return null;
  const record = model as Record<string, unknown>;
  const id = record.id ?? record.modelID;
  return typeof id === "string" && id.length > 0 ? id : null;
}
