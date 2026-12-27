import type { ApprovalRequest } from "@orq-open/shared";

// Rastreamento das aprovações inline (tool `pedir_aprovacao` do servidor MCP
// office). Estado PURO e testável (approvalTracker.test.ts), SEPARADO do
// InteractionTracker de propósito:
// - permissões/perguntas morrem com o turno (clearInteractions no fim do
//   run — são interações do motor com a sessão viva);
// - aprovações inline SOBREVIVEM ao fim do turno: o agente pede aprovação,
//   encerra o turno (a vaga do provider fica livre) e a aprovação espera a
//   resposta humana (POST /api/agents/:id/approvals/:approvalId/reply) —
//   que resolve, grava a decisão como mensagem e enfileira novo turno.
// - volátil: vive em memória, some no restart (o agente re-pede se precisar).
// Padrão espelhado do interactionTracker.ts: buckets por agentId + índice
// global por id; list/remove devolvem os itens para o scheduler publicar
// approval.resolved.
export class ApprovalTracker {
  private readonly byAgent = new Map<string, Map<string, ApprovalRequest>>();
  private readonly byId = new Map<string, ApprovalRequest>();

  add(approval: ApprovalRequest): void {
    if (!approval.agentId || !approval.id) return;
    let bucket = this.byAgent.get(approval.agentId);
    if (!bucket) {
      bucket = new Map();
      this.byAgent.set(approval.agentId, bucket);
    }
    bucket.set(approval.id, approval);
    this.byId.set(approval.id, approval);
  }

  remove(approvalId: string): ApprovalRequest | null {
    const approval = this.byId.get(approvalId);
    if (!approval) return null;
    this.byId.delete(approvalId);
    this.byAgent.get(approval.agentId)?.delete(approvalId);
    return approval;
  }

  list(agentId: string): ApprovalRequest[] {
    const bucket = this.byAgent.get(agentId);
    return bucket ? [...bucket.values()] : [];
  }

  // Todas as aprovações pendentes por agente (formato do snapshot GET
  // /api/state). Agentes sem pendência ficam de fora (objeto esparso).
  listAllByAgent(): Record<string, ApprovalRequest[]> {
    const out: Record<string, ApprovalRequest[]> = {};
    for (const [agentId, bucket] of this.byAgent) {
      if (bucket.size > 0) out[agentId] = [...bucket.values()];
    }
    return out;
  }

  find(approvalId: string): ApprovalRequest | null {
    return this.byId.get(approvalId) ?? null;
  }

  // Total de aprovações pendentes (todas as sessões/agente): métrica de
  // verificação da suspensão de vaga — agente em espera de aprovação inline
  // NÃO segura semáforo de provider (o turno já terminou; releaseRun rodou).
  count(): number {
    return this.byId.size;
  }
}