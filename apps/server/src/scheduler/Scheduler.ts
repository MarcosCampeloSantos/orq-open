import { randomUUID } from "node:crypto";
import type {
  AgentConfig,
  AgentState,
  ApprovalReplyInput,
  ApprovalRequest,
  ChatActivityItem,
  ChatMessage,
  FormReplyInput,
  PermissionReplyInput,
  PermissionRequest,
  QuestionForm,
  SubagentInfo,
  Task,
  TaskStatus,
  WaitingReason,
} from "@orq-open/shared";
import { getAgentById, getAgentRuntime, listAgents, setAgentRuntime } from "../db/agents.js";
import {
  createAssistantChatMessage,
  createUserChatMessage,
  createSystemChatMessage,
  getChatMessage,
  listPendingChatMessages,
  listPendingDelegations,
  setChatMessageStatus,
  type PendingDelegation,
} from "../db/chat.js";
import { getDemand } from "../db/demands.js";
import { getEffectiveMaxConcurrency, getProviderMeta } from "../db/providers.js";
import {
  getTask,
  listQueuedTasks,
  listTasks,
  listWaitingApprovalTasks,
  requeueRunningTasks,
  updateTask,
} from "../db/tasks.js";
import { getWorkflowById } from "../db/workflows.js";
import { defaultPortablePath, getMemoryVaultPath } from "../db/settings.js";
import type { SidecarEventFrame, SidecarHttpError } from "../opencode/OpencodeAdapter.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";
import { getAgentWaiting, setAgentWaiting, type AgentWaitingState } from "../services/agentWaiting.js";
import { COMPACTION_MARKER, NEW_SESSION_MARKER } from "../services/contextUsage.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import type { EventBus } from "../services/EventBus.js";
import type { SidecarEventBridge } from "../services/SidecarEventBridge.js";
import { SubagentTracker } from "./subagentTracker.js";
import { InteractionTracker, resolveEffectiveWaitingState } from "./interactionTracker.js";
import { ApprovalTracker } from "./approvalTracker.js";
import { formatDelegatedPrompt } from "../services/officeGuide.js";
import { applyToolFrame, extractTurnActivities } from "./chatActivity.js";
import {
  extractTurnDetails,
  hasTurnOutcome,
  resolveTurnOutcome,
  type TurnDetails,
  type TurnOutcome,
} from "./turnOutcome.js";
import {
  formatApprovalMessage,
  formatApprovalReplyMessage,
  formatDependencyMessage,
  formatDelegationMessage,
  formatDelegationReplyMessage,
  formatQueueMessage,
  type DelegationOutcome,
} from "./waitingMessages.js";

// Fila persistente do orquestrador:
// - tarefas 'queued' (workflow) + mensagens de chat 'pending' (manuais) vivem no
//   SQLite e sobrevivem a restart do processo (boot: running -> queued).
// - Semáforo por provider: no máximo `max_concurrency` turnos simultâneos por
//   providerId (prova de semáforo: back-end e front-end nunca simultâneos).
// - Ocupação por agente: um turno por agente; mensagens manuais têm prioridade
//   de fila (varridas primeiro) mas NUNCA atropelam turno em andamento.
// - Agente desabilitado / sem provider / sem modelo / provider desabilitado ->
//   task 'blocked' com mensagem clara + eventos agent.state/task.updated, sem
//   travar a fila (as demais continuam sendo processadas).

const TICK_INTERVAL_MS = 500;
const WAIT_TIMEOUT_MS = 15 * 60_000; // turno de task: timeout generoso
// Espera do turno em polls curtos de /api/session/active: um /wait único
// bloqueando acima de ~5 min morre no headersTimeout padrão do undici (~300s)
// -> "TypeError: fetch failed" genérico (o AbortSignal de WAIT_TIMEOUT_MS nem
// chega a disparar). Poll curto mantém cada request bem abaixo do limite;
// sessão inativa = turno terminou (o desfecho é lido das mensagens abaixo).
const WAIT_POLL_MS = 1_000;
// Erro de conexão durante o turno (motor caindo/reiniciando): janela curta de
// novas tentativas; health() no fim distingue "motor fora do ar" de "falha de
// comunicação" na mensagem final.
const WAIT_CONN_RETRIES = 4;
const WAIT_CONN_RETRY_MS = 2_000;
const WAIT_CONN_GRACE_MS = 20_000;
const ACTIVE_POLL_MS = 150;
const ACTIVE_GUARD_MS = 30_000; // espera o turno aparecer como running antes do /wait

type RunKind = "task" | "chat";

// Resultado das rotas de resposta de interações (permissão/pergunta/aprovação
// inline): ok ou falha com status HTTP pronto para a rota repassar (404
// posse/demanda morta, 409 motor offline, recusa do motor mapeada por
// motorErrorStatus).
export type InteractionReplyResult = { ok: true } | { ok: false; status: number; error: string };

type ActiveRun = {
  key: string; // taskId ou id da mensagem de chat
  kind: RunKind;
  agentId: string;
  sessionId: string;
  directory: string;
  taskId?: string;
  messageId?: string;
  // Turno de chat disparado por mensagem delegada (tool `delegar`): ao
  // terminar, finishChatRun devolve o desfecho ao agente de origem
  // (deliverDelegationReply). Null em turnos manuais e de task.
  originAgentId?: string | null;
  promptSentAt: number; // Date.now() antes do sendPrompt: base p/ mensagem "nova"
  aborted: boolean;
  // Mensagem-base do turno (exibida quando não há espera ativa): ao limpar
  // waitingReason 'subagent' o estado volta para esta mensagem.
  baseMessage: string;
  // Fase 1 (chat): espera pela fila em ms (criação da mensagem -> início do
  // turno), persistida na mensagem assistant junto com durationMs
  // (promptSentAt -> fim do turno).
  queueWaitMs?: number;
  // Atividades de tool call vistas AO VIVO (frames `.tool.`, upsert por id):
  // fallback de persistência quando a leitura das mensagens da sessão falhar.
  activities?: Map<string, ChatActivityItem>;
  // Fase 3: compactação de contexto já registrada no histórico deste turno
  // (dedup do divisor "— Contexto compactado —": um por turno de chat).
  compacted?: boolean;
  // Liberação idempotente do semáforo: o abort libera IMEDIATAMENTE e o
  // finally de finishChatRun vira no-op (nunca decrementa duas vezes).
  released?: boolean;
};

type SchedulerDeps = {
  sidecar: SidecarManager;
  bus: EventBus;
  bridge: SidecarEventBridge;
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
};

// Validação compartilhada (scheduler + rota de chat): motivo claro ou null.
export function checkAgentRunnable(agent: AgentConfig): string | null {
  if (!agent.enabled) return `agente '${agent.id}' está desabilitado`;
  if (!agent.providerId)
    return `agente '${agent.id}' sem provider configurado — edite o agente e escolha provider/modelo`;
  if (!agent.modelId)
    return `agente '${agent.id}' sem modelo configurado — edite o agente e escolha um modelo`;
  // v3: existência/ativação do provider é decidida pelo motor + config
  // isolada (fonte única); o SQLite só guarda metadados. Sem linha de
  // metadados = default habilitado (o motor reporta erro na execução se o
  // provider não existir).
  const meta = getProviderMeta(agent.providerId);
  if (meta && !meta.enabled) return `provider '${agent.providerId}' está desabilitado`;
  return null;
}

export class Scheduler {
  private readonly runsByKey = new Map<string, ActiveRun>();
  private readonly runsBySession = new Map<string, ActiveRun>();
  private readonly agentBusy = new Set<string>();
  private readonly providerLoad = new Map<string, number>();
  // Vista de exibição por agente (estado + mensagem-base) e chave da última
  // tupla emitida no evento agent.state (dedup: message/waiting mudam sem
  // trocar state também precisam publicar). Espera vive em services/agentWaiting.
  private readonly agentViews = new Map<string, { state: AgentState; baseMessage: string | null }>();
  private readonly lastEmitted = new Map<string, string>();
  // Subagentes (sessões filhas por parentID) das sessões ativas.
  private readonly subagents = new SubagentTracker();
  // Interações ao vivo (permissões + perguntas do motor) por agente: estado +
  // regras puras em scheduler/interactionTracker.ts (o Scheduler só faz o
  // wiring de frames/rotas/espera).
  private readonly interactions = new InteractionTracker();
  // Aprovações inline (tool `pedir_aprovacao` do servidor MCP office) por
  // agente: tracker SEPARADO de propósito — sobrevivem ao fim do turno até a
  // resposta humana (scheduler/approvalTracker.ts; volátil no restart).
  private readonly approvals = new ApprovalTracker();

  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopping = false;

  constructor(private readonly deps: SchedulerDeps) {}

  // Há turno(s) ativo(s) (chat/task)? Mudanças de conexão (PAT/OAuth/
  // desconectar) reiniciam o motor — as rotas de contas conectadas usam
  // este guard (409) antes de qualquer mutação.
  hasActiveRuns(): boolean {
    return this.runsBySession.size > 0;
  }

  // Recuperação pós-crash: tasks 'running' voltam para 'queued'; chats
  // 'pending' já são varridos pelo primeiro tick.
  start(pollMs: number = TICK_INTERVAL_MS): void {
    const requeued = requeueRunningTasks();
    if (requeued > 0) {
      this.deps.logger.info(`scheduler: ${requeued} task(s) 'running' repostas para 'queued' no boot`);
    }
    const pendingChats = listPendingChatMessages().length;
    if (pendingChats > 0) {
      this.deps.logger.info(`scheduler: ${pendingChats} mensagem(ns) de chat pendente(s) na fila`);
    }
    this.deps.bridge.onFrame((frame) => this.onFrame(frame));
    this.timer = setInterval(() => void this.tick(), pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Wake imediato da fila (chamado após enfileirar chat/task ou aprovar gate).
  notify(): void {
    if (this.stopping) return;
    void this.tick();
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      const status = this.deps.sidecar.status();
      const adapter = status.running && status.ready ? this.deps.sidecar.getAdapter() : null;
      if (adapter) {
        // 1) Chat manual primeiro (prioridade maior), sem atropelar turnos ativos.
        for (const msg of listPendingChatMessages()) {
          await this.tryStartChat(msg, adapter);
        }
        // 2) Tasks do workflow (prioridade 0), ordem de fila.
        for (const task of listQueuedTasks()) {
          await this.tryStartTask(task, adapter);
        }
      }
      // 3) Esperas ao vivo (fila/dependência/aprovação): derivadas do SQLite +
      //    semáforos em memória; NÃO dependem do motor pronto (a fila existe
      //    mesmo com o side-car fora e a UI deve mostrar o motivo da espera).
      this.reconcileWaitingStates();
    } catch (error) {
      this.deps.logger.warn(`scheduler tick: ${String(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  // ---------------------------------------------------------------- chat ----

  private async tryStartChat(msg: ChatMessage, adapter: OpencodeAdapter): Promise<void> {
    if (this.runsByKey.has(msg.id)) return; // turno já em andamento
    const agent = getAgentById(msg.agentId);
    if (!agent) {
      setChatMessageStatus(msg.id, "failed");
      this.deps.bus.publish({
        type: "chat.done",
        payload: { agentId: msg.agentId, ok: false, error: `agente '${msg.agentId}' não existe` },
      });
      this.replyFailedDelegation(msg, `agente '${msg.agentId}' não existe`);
      return;
    }
    if (this.agentBusy.has(agent.id)) return; // turno em andamento: espera (prioridade sem atropelo)

    const gate = checkAgentRunnable(agent);
    if (gate) {
      setChatMessageStatus(msg.id, "failed");
      this.deps.bus.publish({ type: "chat.done", payload: { agentId: agent.id, ok: false, error: gate } });
      this.replyFailedDelegation(msg, gate);
      return;
    }

    const directory = msg.directory ?? this.deps.sidecar.status().workspaceDir;
    try {
      await this.startChatRun(agent, msg, directory, adapter);
    } catch (error) {
      this.deps.logger.warn(`chat '${msg.id}': ${String(error)}`);
      setChatMessageStatus(msg.id, "failed");
      createAssistantChatMessage(agent.id, `Falha ao processar: ${String(error)}`, "failed", directory);
      this.deps.bus.publish({
        type: "chat.done",
        payload: { agentId: agent.id, ok: false, error: String(error) },
      });
      this.replyFailedDelegation(msg, String(error), directory);
    }
  }

  // Delegação que não chegou a virar turno (destino sumiu/desabilitado/falha
  // na largada): o desfecho (erro) também volta ao agente de origem — a
  // origem nunca fica sem retorno. No-op em mensagem manual (sem origem).
  private replyFailedDelegation(msg: ChatMessage, error: string, directory?: string | null): void {
    if (!msg.originAgentId) return;
    this.deliverDelegationReply(msg.originAgentId, msg.agentId, directory ?? msg.directory, {
      kind: "error",
      error,
    });
  }

  private async startChatRun(
    agent: AgentConfig,
    msg: ChatMessage,
    directory: string,
    adapter: OpencodeAdapter,
  ): Promise<void> {
    const promptSentAt = Date.now();
    const model = { id: agent.modelId as string, providerID: agent.providerId as string };
    let sessionId = getAgentRuntime(agent.id)?.activeSessionId ?? null;

    // A sessão carrega o vínculo de modelo fixado na criação: se o agente
    // mudou de provider/modelo (ou o provider sumiu da config isolada),
    // reutilizar a sessão antiga faria o turno falhar com provider.no-route.
    // Mismatch (ou sessão morta) -> descarta e recria abaixo.
    if (sessionId) {
      try {
        const info = await adapter.getSession(sessionId, directory);
        const bound = info?.model;
        if (!info || !bound || bound.providerID !== model.providerID || bound.id !== model.id) {
          sessionId = null;
        }
      } catch {
        // Consulta transitória falhou: mantém a sessão; o sendPrompt abaixo
        // reporta o erro real (ou recria se a sessão estiver morta).
      }
    }

    if (sessionId) {
      try {
        await adapter.sendPrompt(sessionId, msg.content, directory);
      } catch {
        // Side-car reiniciou (sessão morta): fallback cria sessão nova.
        const fresh = await adapter.createSession({
          title: `chat:${agent.id}`,
          agent: agent.id,
          model,
          directory,
        });
        sessionId = fresh.id;
        setAgentRuntime(agent.id, { activeSessionId: sessionId });
        await adapter.sendPrompt(sessionId, msg.content, directory);
      }
    } else {
      const session = await adapter.createSession({
        title: `chat:${agent.id}`,
        agent: agent.id,
        model,
        directory,
      });
      sessionId = session.id;
      setAgentRuntime(agent.id, { activeSessionId: sessionId });
      await adapter.sendPrompt(sessionId, msg.content, directory);
    }

    // Abort pode ter chegado entre o sendPrompt e o registro: mensagem já
    // cancelada na fila ("interrupted") -> interrompe a sessão e desiste (o
    // tick não registra turno para mensagem fora de 'pending').
    const fresh = getChatMessage(msg.id);
    if (!fresh || fresh.status !== "pending") {
      await adapter.abortSession(sessionId, directory).catch(() => undefined);
      return;
    }

    const run: ActiveRun = {
      key: msg.id,
      kind: "chat",
      agentId: agent.id,
      sessionId,
      directory,
      messageId: msg.id,
      originAgentId: msg.originAgentId ?? null,
      promptSentAt,
      aborted: false,
      baseMessage: "chat em andamento",
      queueWaitMs: queueWaitOf(msg),
      activities: new Map(),
    };
    this.registerRun(run);
    // Abort na janela entre a checagem acima e o registro: marca o run (o
    // finishChatRun resolve como "interrompido" e libera o semáforo).
    const afterRegister = getChatMessage(msg.id);
    if (!afterRegister || afterRegister.status !== "pending") {
      run.aborted = true;
      await adapter.abortSession(sessionId, directory).catch(() => undefined);
    }
    // Turno ativo: limpa qualquer espera anterior (fila/dependência/aprovação/
    // subagentes) e publica a mensagem-base.
    this.setAgentState(agent.id, "thinking", run.baseMessage, null);
    void this.finishChatRun(run);
  }

  private async finishChatRun(run: ActiveRun): Promise<void> {
    const agentId = run.agentId;
    let ok = true;
    let error: string | null = null;
    let finalState: AgentState = "idle";
    // Texto final do turno (só no ramo de sucesso): vira o desfecho da
    // delegação devolvida ao agente de origem (deliverDelegationReply).
    let resultText: string | null = null;

    try {
      const outcome = await this.awaitTurn(run);
      // Tempos do turno (Fase 1), persistidos na mensagem assistant: duração =
      // prompt -> fim; fila = criação da mensagem -> início do turno.
      const durationMs = Math.max(0, Date.now() - run.promptSentAt);
      const queueWaitMs = run.queueWaitMs ?? null;
      // Atividades: mensagens da sessão (fonte autoritativa); se a leitura
      // falhou, o que os frames ao vivo mostraram durante o turno.
      const activities =
        outcome.activities.length > 0
          ? outcome.activities
          : [...(run.activities?.values() ?? [])];
      if (run.aborted) {
        if (run.messageId) setChatMessageStatus(run.messageId, "interrupted");
        ok = false;
        error = "interrompido pelo usuário";
      } else if (outcome.error) {
        if (run.messageId) setChatMessageStatus(run.messageId, "failed");
        createAssistantChatMessage(agentId, outcome.error, "failed", run.directory, {
          activities,
          durationMs,
          queueWaitMs,
        });
        ok = false;
        error = outcome.error;
        finalState = "error";
      } else if (outcome.text && outcome.text.trim().length > 0) {
        resultText = outcome.text;
        if (run.messageId) setChatMessageStatus(run.messageId, "answered");
        // Grava reasoning + tokens reais + atividades + tempos ANTES do
        // chat.done (publicado no finally): o recarregamento do histórico do
        // UI nunca lê linha incompleta.
        createAssistantChatMessage(agentId, outcome.text, "done", run.directory, {
          reasoning: outcome.reasoning,
          tokensInput: outcome.tokens?.input ?? null,
          tokensOutput: outcome.tokens?.output ?? null,
          tokensReasoning: outcome.tokens?.reasoning ?? null,
          tokensCacheRead: outcome.tokens?.cacheRead ?? null,
          tokensTotal: outcome.tokens?.total ?? null,
          activities,
          durationMs,
          queueWaitMs,
        });
      } else {
        if (run.messageId) setChatMessageStatus(run.messageId, "failed");
        createAssistantChatMessage(agentId, "o agente não devolveu texto", "failed", run.directory, {
          activities,
          durationMs,
          queueWaitMs,
        });
        ok = false;
        error = "resposta vazia do agente";
        finalState = "error";
      }
    } catch (err) {
      if (run.messageId) {
        try {
          setChatMessageStatus(run.messageId, "failed");
        } catch {
          // mensagem já removida: ignora
        }
      }
      ok = false;
      error = String(err);
      finalState = "error";
    } finally {
      this.releaseRun(run);
      // Fim de turno: descarta subagentes rastreados e limpa espera/mensagem.
      this.subagents.clear(run.sessionId);
      // Interações pendentes do agente (incl. sessões FILHAS) morrem com o
      // turno: limpa o tracker e emite interaction.*.resolved por item.
      // APROVAÇÕES INLINE (approvalTracker) NÃO são limpas aqui: sobrevivem
      // ao turno até a resposta humana (MCP office `pedir_aprovacao`).
      this.clearInteractions(run.agentId);
      // Só limpa o estado do agente se NENHUM turno novo começou para ele: o
      // abort libera o semáforo na hora e o próximo tick pode ter iniciado um
      // run novo (sem esta guarda, o estado "idle" sobrescreveria o "thinking").
      const stillRunning = [...this.runsByKey.values()].some((r) => r.agentId === agentId);
      if (!stillRunning) this.setAgentState(agentId, finalState, null, null);
      // Delegação: este turno processou mensagem criada pela tool `delegar`
      // (run.originAgentId) — devolve o desfecho ao agente de origem (nova
      // mensagem user no chat dela + wake imediato, mesma mecânica do
      // replyApproval). Falha/interrupção também voltam: a origem nunca fica
      // esperando para sempre.
      if (run.kind === "chat" && run.originAgentId) {
        const delegationOutcome: DelegationOutcome = run.aborted
          ? { kind: "interrupted" }
          : !ok
            ? { kind: "error", error: error ?? "falha desconhecida" }
            : { kind: "done", text: resultText };
        this.deliverDelegationReply(run.originAgentId, agentId, run.directory, delegationOutcome);
      }
      this.deps.bus.publish({ type: "chat.done", payload: { agentId, ok, error } });
    }
  }

  // Retorno de delegação: grava a mensagem de desfecho no chat do agente de
  // ORIGEM e acorda a fila (novo turno na mesma sessão via activeSessionId —
  // mesmo padrão do replyApproval). A mensagem de retorno NÃO leva
  // origin_agent_id: um retorno nunca re-dispara outro retorno (proteção de
  // loop). Erro dentro do próprio retorno é logado — nunca derruba o turno
  // que está terminando.
  private deliverDelegationReply(
    originAgentId: string,
    targetAgentId: string,
    directory: string | null,
    outcome: DelegationOutcome,
  ): void {
    const target = getAgentById(targetAgentId);
    try {
      createUserChatMessage(
        originAgentId,
        formatDelegationReplyMessage(target?.name ?? targetAgentId, outcome),
        directory,
      );
      this.notify(); // wake imediato: a origem não espera o próximo tick
    } catch (err) {
      this.deps.logger.warn(
        `retorno de delegação '${targetAgentId}' -> '${originAgentId}': ${String(err)}`,
      );
    }
  }

  // ---------------------------------------------------------------- tasks --

  private async tryStartTask(task: Task, adapter: OpencodeAdapter): Promise<void> {
    if (this.runsByKey.has(task.id)) return;
    if (!this.isEligible(task)) return; // dependsOn ainda não 'done'

    const agent = task.agentId ? getAgentById(task.agentId) : undefined;
    if (!task.agentId || !agent) {
      this.blockTask(task, "task sem agente definido no workflow");
      return;
    }
    if (this.agentBusy.has(agent.id)) return; // turno em andamento no mesmo agente

    const gate = checkAgentRunnable(agent);
    if (gate) {
      this.blockTask(task, gate);
      return;
    }
    if (!this.hasProviderCapacity(agent)) return; // semáforo do provider cheio: espera vaga

    const demand = getDemand(task.demandId);
    const directory = demand?.repoPath ?? this.deps.sidecar.status().workspaceDir;
    try {
      await this.startTaskRun(task, agent, directory, adapter);
    } catch (error) {
      this.failTask(task, `falha ao iniciar execução: ${String(error)}`);
    }
  }

  // Task só executa quando todos os dependsOn do step estão 'done'.
  private isEligible(task: Task): boolean {
    return this.findBlockingStep(task) === null;
  }

  // Primeira dependência não satisfeita (ou null): base da espera 'dependency'
  // e da elegibilidade da fila.
  private findBlockingStep(task: Task): { agentId: string | null; name: string } | null {
    const demand = getDemand(task.demandId);
    if (!demand?.workflowId) return null;
    const workflow = getWorkflowById(demand.workflowId);
    const step = workflow?.steps.find((s) => s.stepKey === task.stepKey);
    if (!step || step.dependsOn.length === 0) return null;
    const all = listTasks(task.demandId);
    for (const key of step.dependsOn) {
      if (all.some((t) => t.stepKey === key && t.status === "done")) continue;
      // Dependência não satisfeita: agente da etapa upstream (ou a própria key).
      const depTask = all.find((t) => t.stepKey === key);
      const depAgent = depTask?.agentId ? getAgentById(depTask.agentId) : undefined;
      return { agentId: depTask?.agentId ?? null, name: depAgent?.name ?? key };
    }
    return null;
  }

  private async startTaskRun(
    task: Task,
    agent: AgentConfig,
    directory: string,
    adapter: OpencodeAdapter,
  ): Promise<void> {
    const session = await adapter.createSession({
      title: `orq:${task.demandId}:${task.stepKey}`,
      agent: agent.id,
      model: { id: agent.modelId as string, providerID: agent.providerId as string },
      directory,
    });
    const promptSentAt = Date.now();
    await adapter.sendPrompt(session.id, this.buildTaskPrompt(task), directory);

    // Abort pode ter chegado entre o fetch do prompt e aqui: se a task não está
    // mais 'queued', interrompe a sessão recém-criada e desiste.
    const fresh = getTask(task.id);
    if (!fresh || fresh.status !== "queued") {
      await adapter.abortSession(session.id, directory).catch(() => undefined);
      return;
    }

    updateTask(task.id, { status: "running", startedAt: new Date().toISOString(), errorMessage: null });
    const baseMessage = `etapa '${task.stepKey}' em andamento`;
    const run: ActiveRun = {
      key: task.id,
      kind: "task",
      agentId: agent.id,
      sessionId: session.id,
      directory,
      taskId: task.id,
      promptSentAt,
      aborted: false,
      baseMessage,
    };
    this.registerRun(run);
    // Turno ativo: limpa espera anterior e publica a mensagem-base.
    this.setAgentState(agent.id, "thinking", baseMessage, null);
    this.publishTask(task.id, task.demandId, "running", null);
    void this.finishTaskRun(run);
  }

  private async finishTaskRun(run: ActiveRun): Promise<void> {
    const taskId = run.taskId as string;
    const task = getTask(taskId);
    const demandId = task?.demandId ?? null;
    let finalState: AgentState = "idle";

    try {
      const outcome = await this.awaitTurn(run);
      if (run.aborted) {
        updateTask(taskId, {
          status: "blocked",
          errorMessage: "abortado pelo usuário",
          finishedAt: new Date().toISOString(),
        });
        this.publishTask(taskId, demandId, "blocked", "abortado pelo usuário");
        finalState = "idle";
      } else if (outcome.error) {
        updateTask(taskId, {
          status: "error",
          errorMessage: outcome.error,
          finishedAt: new Date().toISOString(),
        });
        this.publishTask(taskId, demandId, "error", outcome.error);
        finalState = "error";
      } else {
        const result = outcome.text?.trim() || "(sem texto de resposta)";
        updateTask(taskId, { status: "done", result, finishedAt: new Date().toISOString() });
        this.publishTask(taskId, demandId, "done", null);
        finalState = "idle";
      }
    } catch (err) {
      updateTask(taskId, {
        status: "error",
        errorMessage: String(err),
        finishedAt: new Date().toISOString(),
      });
      this.publishTask(taskId, demandId, "error", String(err));
      finalState = "error";
    } finally {
      this.releaseRun(run);
      // Fim de turno: descarta subagentes rastreados e limpa espera/mensagem.
      this.subagents.clear(run.sessionId);
      // Interações pendentes do agente (incl. sessões FILHAS) morrem com o
      // turno: limpa o tracker e emite interaction.*.resolved por item.
      // APROVAÇÕES INLINE (approvalTracker) NÃO são limpas aqui: sobrevivem
      // ao turno até a resposta humana (MCP office `pedir_aprovacao`).
      this.clearInteractions(run.agentId);
      this.setAgentState(run.agentId, finalState, null, null);
    }
  }

  // ---------------------------------------------------------------- turn ----

  // Guarda da race do /wait ("returns at once when idle"): poll até o turno
  // aparecer como running ANTES de esperar o fim. O turno também pode
  // terminar entre polls (falha rápida do motor, ex.: provider indisponível):
  // nesse caso sai quando o desfecho (idle) do turno atual já existe. A
  // interpretação das mensagens é lógica pura em turnOutcome.ts (ordena por
  // `time.created`, idle 'failed' só do turno atual — nunca erro fantasma de
  // turno antigo — e texto só de assistant após o último user). Além do texto,
  // extrai reasoning + tokens reais do turno (extractTurnDetails) e as
  // atividades detalhadas (extractTurnActivities, Fase 1).
  private async awaitTurn(
    run: ActiveRun,
  ): Promise<TurnOutcome & TurnDetails & { activities: ChatActivityItem[] }> {
    const adapter = this.deps.sidecar.getAdapter();
    if (!adapter)
      return {
        text: null,
        error: "side-car indisponível durante o turno",
        reasoning: null,
        tokens: null,
        activities: [],
      };

    const deadline = Date.now() + ACTIVE_GUARD_MS;
    let started = false;
    while (!started && Date.now() < deadline) {
      if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null, activities: [] };
      try {
        started = await adapter.isSessionActive(run.sessionId, run.directory);
        if (!started && (await this.turnHasOutcome(run, adapter))) break;
      } catch {
        break;
      }
      if (!started) await sleep(ACTIVE_POLL_MS);
    }
    if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null, activities: [] };

    // Espera do turno: poll curto até a sessão parar ou o deadline global
    // (WAIT_TIMEOUT_MS). Ver WAIT_POLL_MS no topo: o /wait bloqueante único
    // estourava o headersTimeout do undici (~300s) em turnos longos.
    const waitDeadline = Date.now() + WAIT_TIMEOUT_MS;
    let connFails = 0;
    let firstConnFailAt = 0;
    while (Date.now() < waitDeadline) {
      if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null, activities: [] };
      try {
        const active = await adapter.isSessionActive(run.sessionId, run.directory);
        connFails = 0; // conexão saudável — zera a janela de falhas
        if (!active) break; // turno terminou (ou terminou entre polls: o desfecho vem das mensagens)
      } catch (error) {
        if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null, activities: [] };
        connFails += 1;
        if (firstConnFailAt === 0) firstConnFailAt = Date.now();
        if (connFails > WAIT_CONN_RETRIES || Date.now() - firstConnFailAt > WAIT_CONN_GRACE_MS) {
          let detail: string;
          try {
            await adapter.health();
            detail = `falha de comunicação com o side-car durante o turno: ${String(error)}`;
          } catch {
            detail = `o side-car caiu ou reiniciou durante o turno: ${String(error)}`;
          }
          return { text: null, error: detail, reasoning: null, tokens: null, activities: [] };
        }
        await sleep(WAIT_CONN_RETRY_MS);
        continue;
      }
      await sleep(WAIT_POLL_MS);
    }
    if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null, activities: [] };
    if (Date.now() >= waitDeadline) {
      return {
        text: null,
        error: `timeout aguardando conclusão do turno (${WAIT_TIMEOUT_MS / 60_000} min)`,
        reasoning: null,
        tokens: null,
        activities: [],
      };
    }

    try {
      const messages = await adapter.listSessionMessages(run.sessionId, run.directory);
      return {
        ...resolveTurnOutcome(messages, run.promptSentAt),
        ...extractTurnDetails(messages),
        activities: extractTurnActivities(messages),
      };
    } catch (error) {
      return {
        text: null,
        error: `falha ao ler mensagens da sessão: ${String(error)}`,
        reasoning: null,
        tokens: null,
        activities: [],
      };
    }
  }

  // O turno já terminou (desfecho idle posterior ao prompt enviado)? Sai da
  // espera "virar running" em falhas rápidas que terminam entre os polls.
  private async turnHasOutcome(run: ActiveRun, adapter: OpencodeAdapter): Promise<boolean> {
    try {
      const messages = await adapter.listSessionMessages(run.sessionId, run.directory);
      return hasTurnOutcome(messages, run.promptSentAt);
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------ frames ----

  private onFrame(frame: SidecarEventFrame): void {
    // Subagentes: frames de sessões FILHAS (parentID) atualizam o tracker e a
    // espera 'subagent' do pai — antes do lookup de run (o frame é da sessão
    // filha, não da sessão ativa do app).
    const parentSessionId = this.subagents.applyFrame(frame);
    if (parentSessionId) this.refreshSubagentWaiting(parentSessionId);

    const data = frame.data ?? {};

    // Interações ao vivo (permissões + perguntas do motor): frame do agente OU
    // de sessão FILHA (subagente). Tratado antes do lookup de run — o payload
    // de form.created não traz sessionID no topo (vem em data.form).
    if (this.handleInteractionFrame(frame)) return;

    const sessionId = typeof data.sessionID === "string" ? data.sessionID : undefined;
    const run = sessionId ? this.runsBySession.get(sessionId) : undefined;
    if (!run) return;

    // Streaming do chat: deltas da sessão de chat viram chat.delta.
    if (frame.type === "session.text.delta" && run.kind === "chat") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        this.deps.bus.publish({ type: "chat.delta", payload: { agentId: run.agentId, delta } });
      }
      return;
    }
    // Reasoning em streaming: frames session.reasoning.delta do motor (v2.6.7:
    // data.{sessionID, assistantMessageID, ordinal, delta}) viram chat.reasoning
    // — mesmo ciclo de vida do chat.delta (fan-out, sem persistência).
    if (frame.type === "session.reasoning.delta" && run.kind === "chat") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        this.deps.bus.publish({ type: "chat.reasoning", payload: { agentId: run.agentId, delta } });
      }
      return;
    }
    // Compactação de contexto (Fase 3): evento REAL do motor (v2.6.7:
    // session.compaction.{started,delta,ended,failed}; ended é durável com
    // data.{sessionID, reason, text, ...}). Só o desfecho de SUCESSO grava o
    // divisor "— Contexto compactado —" no histórico (chat apenas — sessão de
    // task não persiste em chat_messages). Uma vez por turno (run.compacted).
    // A mensagem assistant do turno é gravada no fim (created_at posterior):
    // o divisor fica entre a mensagem do usuário e a resposta, na ordem certa.
    if (frame.type === "session.compaction.ended" && run.kind === "chat") {
      if (!run.compacted) {
        run.compacted = true;
        try {
          createSystemChatMessage(run.agentId, COMPACTION_MARKER, run.directory);
        } catch {
          // histórico resiliente: falha ao gravar o divisor não derruba o turno
        }
      }
      return;
    }
    // Atividades detalhadas de tool calls do chat (Fase 1): frames `.tool.`
    // do motor viram chat.activity (o store faz upsert por id). O mapa do run
    // guarda o item corrente (ciclo: input.started -> called -> success/failed)
    // e serve de fallback para a persistência do turno.
    if (frame.type.includes(".tool.") && run.kind === "chat") {
      this.trackChatActivity(run, frame);
      return;
    }
    // Badges de estado do agente (sinal secundário; a conclusão vem do awaitTurn).
    // waiting NÃO é tocado aqui: um turno com subagentes roda (thinking/coding)
    // enquanto a espera 'subagent' permanece visível.
    if (frame.type === "session.execution.started") {
      this.setAgentState(run.agentId, "thinking");
    } else if (frame.type.includes(".tool.")) {
      this.setAgentState(run.agentId, "coding");
    }
  }

  // Frames de interação do motor (contrato v2.6.7): permission.asked/
  // permission.replied e form.created/form.replied/form.cancelled. Devolve
  // true quando o tipo é de interação (frame consumido — onFrame não segue
  // para os badges de estado).
  private handleInteractionFrame(frame: SidecarEventFrame): boolean {
    const type = frame.type;
    if (
      type !== "permission.asked" &&
      type !== "permission.replied" &&
      type !== "form.created" &&
      type !== "form.replied" &&
      type !== "form.cancelled"
    ) {
      return false;
    }

    const data = frame.data ?? {};
    // SessionID do frame: form.created aninha em data.form.{sessionID}; os
    // demais trazem no topo do data.
    const nested =
      data.form && typeof data.form === "object" ? (data.form as Record<string, unknown>) : undefined;
    const frameSessionId =
      typeof data.sessionID === "string"
        ? data.sessionID
        : nested && typeof nested.sessionID === "string"
          ? nested.sessionID
          : undefined;
    if (!frameSessionId) return true; // malformado: consome e ignora

    // Dono do frame: run da própria sessão OU run da sessão PAI (frame de um
    // subagente). Sem dono rastreado, a interação não tem agente no app.
    const ownerSessionId = this.runsBySession.has(frameSessionId)
      ? frameSessionId
      : this.subagents.resolveParentSessionId(frameSessionId);
    if (!ownerSessionId) return true;
    const run = this.runsBySession.get(ownerSessionId);
    if (!run) return true; // dono não é run ativo do app: ignora
    const fromSubagent = ownerSessionId !== frameSessionId;

    switch (type) {
      case "permission.asked": {
        const request = toPermissionRequest(data, run, fromSubagent);
        if (!request) return true;
        this.interactions.addPermission(run.agentId, request);
        this.deps.bus.publish({
          type: "interaction.permission.asked",
          payload: { agentId: run.agentId, request },
        });
        this.refreshActiveWaiting(run);
        return true;
      }
      case "permission.replied": {
        const requestId = typeof data.requestID === "string" ? data.requestID : "";
        if (requestId) this.resolvePermissionFrame(requestId);
        return true;
      }
      case "form.created": {
        const question = toQuestionForm(nested, run, fromSubagent);
        if (!question) return true;
        this.interactions.addForm(run.agentId, question);
        this.deps.bus.publish({
          type: "interaction.form.created",
          payload: { agentId: run.agentId, form: question },
        });
        this.refreshActiveWaiting(run);
        return true;
      }
      case "form.replied":
      case "form.cancelled": {
        const formId = typeof data.id === "string" ? data.id : "";
        if (formId) this.resolveFormFrame(formId);
        return true;
      }
    }
    return true;
  }

  // permission.replied (frame do motor): remove do tracker, emite resolved e
  // recalcula a espera. Idempotente: item já removido (a resposta veio pela
  // rota do app antes do frame chegar) -> no-op.
  private resolvePermissionFrame(requestId: string): void {
    const removed = this.interactions.removePermission(requestId);
    if (!removed) return;
    this.deps.bus.publish({
      type: "interaction.permission.resolved",
      payload: { agentId: removed.agentId, requestId },
    });
    this.refreshWaitingForAgent(removed.agentId);
  }

  // form.replied / form.cancelled: mesma idempotência do resolved de permissão.
  private resolveFormFrame(formId: string): void {
    const removed = this.interactions.removeForm(formId);
    if (!removed) return;
    this.deps.bus.publish({
      type: "interaction.form.resolved",
      payload: { agentId: removed.agentId, formId },
    });
    this.refreshWaitingForAgent(removed.agentId);
  }

  // Atividade ao vivo de tool calls: aplica o frame ao item corrente do run e
  // publica chat.activity quando há mudança. Frames sem id ou que não alteram
  // o ciclo de vida (progress/durable/input.ended) são ignorados. O item já
  // passa por sanitizeActivity (truncamento + redação) antes de sair.
  private trackChatActivity(run: ActiveRun, frame: SidecarEventFrame): void {
    const data = frame.data ?? {};
    const activities = run.activities ?? new Map<string, ChatActivityItem>();
    run.activities = activities;
    const current = typeof data.id === "string" ? activities.get(data.id) : undefined;
    const updated = applyToolFrame(current, frame.type, data);
    if (!updated) return;
    activities.set(updated.id, updated);
    this.deps.bus.publish({
      type: "chat.activity",
      payload: { agentId: run.agentId, activity: updated },
    });
  }

  // ----------------------------------------------------------- waiting ----

  // Espera do pai após frame de subagente: recalcula com a prioridade efetiva
  // (permissão > pergunta > subagente > base — interactionTracker.ts).
  private refreshSubagentWaiting(parentSessionId: string): void {
    const run = this.runsBySession.get(parentSessionId);
    if (!run) return; // pai não é run ativa do app: tracker guarda, UI não consome
    this.refreshActiveWaiting(run);
  }

  // Recalcula a espera efetiva do run ATIVO a partir do estado vivo (tracker
  // de interações + aprovações inline + subagentes) — regra pura em
  // interactionTracker.ts. baseState null: em turno ativo a espera só vem de
  // interações/aprovações/subagentes (o início do turno limpou
  // fila/dependência/aprovação de gate e o reconcile pula agentes ocupados).
  // updateAgentStatus deduplica: espera inalterada não reemite agent.state.
  private refreshActiveWaiting(run: ActiveRun): void {
    const effective = resolveEffectiveWaitingState({
      permissions: this.interactions.listPermissions(run.agentId),
      forms: this.interactions.listForms(run.agentId),
      approvals: this.approvals.list(run.agentId),
      runningSubagentsCount: this.subagents.runningCount(run.sessionId),
      baseState: null,
    });
    this.updateAgentStatus(run.agentId, { waiting: effective.waiting });
  }

  // Idem para o dono de um resolved (frame ou rota): só recalcula se o agente
  // ainda tem turno ativo. Fora de turno a espera é derivada do banco pelo
  // reconcile (approval/dependency/queue) — interações NÃO a sobrescrevem.
  private refreshWaitingForAgent(agentId: string): void {
    const run = [...this.runsByKey.values()].find((r) => r.agentId === agentId);
    if (!run) return;
    this.refreshActiveWaiting(run);
  }

  // Limpa TODAS as interações do agente (incl. itens de sessões FILHAS) e emite
  // interaction.*.resolved por item. Idempotente: tracker vazio -> nada a
  // emitir. Chamado no fim de turno (finish*). APROVAÇÕES INLINE
  // (approvalTracker) NÃO são tocadas aqui: sobrevivem ao turno até a
  // resposta humana.
  private clearInteractions(agentId: string): void {
    const { permissions, forms } = this.interactions.clearAgent(agentId);
    for (const request of permissions) {
      this.deps.bus.publish({
        type: "interaction.permission.resolved",
        payload: { agentId, requestId: request.id },
      });
    }
    for (const question of forms) {
      this.deps.bus.publish({
        type: "interaction.form.resolved",
        payload: { agentId, formId: question.id },
      });
    }
  }

  // Reconciliação por tick: agentes PARADOS ganham/perdem a espera derivada do
  // banco (gate de aprovação, dependência de etapa, semáforo do provider).
  // Agente com turno ativo é pulado (start/fim de run já limparam a espera).
  // Idempotente: só escreve/publica quando a causa mudou.
  private reconcileWaitingStates(): void {
    for (const agent of listAgents()) {
      if (this.agentBusy.has(agent.id)) continue;
      const cause = this.findWaitingCause(agent);
      const current = getAgentWaiting(agent.id);
      if (!cause && !current) continue;
      if (
        cause &&
        current &&
        cause.reason === current.reason &&
        cause.forAgentId === current.forAgentId &&
        cause.taskId === current.taskId &&
        cause.message === current.message
      ) {
        continue;
      }
      this.updateAgentStatus(agent.id, { waiting: cause });
    }
  }

  // Causa de espera de um agente PARADO, em ordem de prioridade: aprovação
  // (gate de task) > aprovação inline (MCP office, taskId null) > delegação
  // pendente (tool `delegar`, mensagem ainda não processada pelo alvo) >
  // dependência (nenhuma task elegível: todas travadas em etapa upstream) >
  // fila (há task elegível, mas o semáforo do provider está cheio). Agente
  // sem nada na fila/gate/aprovação/delegação -> null (ocioso não 'espera').
  private findWaitingCause(agent: AgentConfig): AgentWaitingState | null {
    for (const task of listWaitingApprovalTasks()) {
      if (task.agentId === agent.id) {
        // Fase 3: taskId vai junto — o banner do chat oferece Aprovar/Rejeitar
        // via POST /api/tasks/:id/{approve,reject} (gate pertence à task).
        return {
          reason: "approval",
          forAgentId: null,
          taskId: task.id,
          message: formatApprovalMessage(),
        };
      }
    }
    // Aprovação inline pendente (tool `pedir_aprovacao` do MCP office): o
    // agente pediu decisão humana e encerrou o turno — espera informativa até
    // a resposta humana (taskId null: NÃO é gate de task; o banner de Aprovar/
    // Rejeitar da task só sai com waitingTaskId). Decisão humana imediata
    // vence dependência/fila.
    const inlineApproval = this.approvals.list(agent.id)[0];
    if (inlineApproval) {
      return {
        reason: "approval",
        forAgentId: null,
        taskId: null,
        message: formatApprovalMessage(),
      };
    }
    // Delegação pendente (tool `delegar`): a origem encerrou o turno
    // esperando o alvo processar a mensagem. Derivada do SQLite a cada tick
    // (mensagens user 'pending' com origin_agent_id) — sobrevive a restart,
    // sem tracker em memória. Vence fila/dependência: colaboração ativa em
    // andamento é o estado mais acionável para a UI.
    const pending: PendingDelegation[] = listPendingDelegations().filter(
      (d) => d.originAgentId === agent.id,
    );
    if (pending.length > 0) {
      const targets = [...new Set(pending.map((d) => d.targetAgentId))];
      const first = targets[0];
      const target = first ? getAgentById(first) : undefined;
      return {
        reason: "delegation",
        forAgentId: first ?? null,
        taskId: null,
        message: formatDelegationMessage(target?.name ?? null, targets.length),
      };
    }
    const queued = listQueuedTasks().filter((t) => t.agentId === agent.id);
    if (queued.length === 0) return null;
    let blocker: { agentId: string | null; name: string } | null = null;
    let hasEligible = false;
    for (const task of queued) {
      const step = this.findBlockingStep(task);
      if (step) {
        if (!blocker) blocker = step;
      } else {
        hasEligible = true;
      }
    }
    if (!hasEligible && blocker) {
      return {
        reason: "dependency",
        forAgentId: blocker.agentId,
        taskId: null,
        message: formatDependencyMessage(blocker.name),
      };
    }
    // Fila: task elegível existe, mas o semáforo do provider está cheio. Sem
    // provider o step seria 'blocked' (checkAgentRunnable), não espera.
    if (hasEligible && agent.providerId && !this.hasProviderCapacity(agent)) {
      const holder = this.findProviderHolder(agent.providerId);
      return {
        reason: "queue",
        forAgentId: holder?.id ?? null,
        taskId: null,
        message: formatQueueMessage(holder?.name ?? null),
      };
    }
    return null;
  }

  // Agente segurando vaga do semáforo do provider (para a mensagem de fila).
  private findProviderHolder(providerId: string | null): { id: string; name: string } | null {
    if (!providerId) return null;
    for (const run of this.runsByKey.values()) {
      const agent = getAgentById(run.agentId);
      if (agent?.providerId === providerId) return { id: agent.id, name: agent.name };
    }
    return null;
  }

  // --------------------------------------------------------------- runs ----

  private registerRun(run: ActiveRun): void {
    this.runsByKey.set(run.key, run);
    this.runsBySession.set(run.sessionId, run);
    this.agentBusy.add(run.agentId);
    const agent = getAgentById(run.agentId);
    if (agent?.providerId) {
      this.providerLoad.set(agent.providerId, (this.providerLoad.get(agent.providerId) ?? 0) + 1);
    }
  }

  private releaseRun(run: ActiveRun): void {
    // Idempotente: o abort libera o semáforo IMEDIATAMENTE (cancelamento ao
    // vivo) e o finally de finishChatRun vira no-op — nunca decrementa duas
    // vezes a carga do provider.
    if (run.released) return;
    run.released = true;
    this.runsByKey.delete(run.key);
    this.runsBySession.delete(run.sessionId);
    const stillBusy = [...this.runsByKey.values()].some((r) => r.agentId === run.agentId);
    if (!stillBusy) this.agentBusy.delete(run.agentId);
    const agent = getAgentById(run.agentId);
    if (agent?.providerId) {
      const current = this.providerLoad.get(agent.providerId) ?? 0;
      this.providerLoad.set(agent.providerId, Math.max(0, current - 1));
    }
  }

  // Semáforo por provider: há vaga para um novo turno deste provider?
  // Concorrência efetiva: linha de metadados ou default por tipo (1 local / 3 nuvem).
  hasProviderCapacity(agent: AgentConfig): boolean {
    if (!agent.providerId) return false;
    const max = getEffectiveMaxConcurrency(agent.providerId);
    return (this.providerLoad.get(agent.providerId) ?? 0) < max;
  }

  // -------------------------------------------------------------- abort ---

  // Cancelamento ao vivo do chat (Fase 1):
  // 1) mensagens AINDA NA FILA (pending — o agente está ocupado ou o tick não
  //    rodou): status sai de 'pending' (o tick nunca as pega) + chat.done avisa
  //    a UI;
  // 2) turno EM ANDAMENTO: marca aborted (a guarda do awaitTurn sai no próximo
  //    poll), interrompe a sessão no motor e libera o semáforo IMEDIATAMENTE
  //    (releaseRun é idempotente; o finishChatRun resolve como "interrompido").
  async abortAgentChat(agentId: string): Promise<{ ok: boolean; error?: string }> {
    const run = [...this.runsByKey.values()].find((r) => r.kind === "chat" && r.agentId === agentId);

    let cancelledQueued = 0;
    for (const msg of listPendingChatMessages()) {
      if (msg.agentId !== agentId) continue;
      // A mensagem do turno EM ANDAMENTO continua 'pending' até o
      // finishChatRun terminar: não é fila — o abort do run publica o próprio
      // chat.done (incluir aqui faria done duplicado para o mesmo turno).
      if (run && msg.id === run.messageId) continue;
      setChatMessageStatus(msg.id, "interrupted");
      cancelledQueued += 1;
      this.deps.bus.publish({
        type: "chat.done",
        payload: { agentId, ok: false, error: "interrompido pelo usuário" },
      });
    }

    if (!run) {
      if (cancelledQueued > 0) return { ok: true };
      return { ok: false, error: `nenhum chat em execução para '${agentId}'` };
    }

    run.aborted = true;
    const adapter = this.deps.sidecar.getAdapter();
    if (adapter) {
      await adapter.abortSession(run.sessionId, run.directory).catch(() => undefined);
    }
    this.releaseRun(run);
    return { ok: true };
  }

  // ------------------------------------------------------ nova sessão ----

  // Nova sessão de chat (Fase 3): o histórico SQLite é PRESERVADO e ganha o
  // divisor "— Nova sessão —" (role 'system'); o activeSessionId é rotacionado
  // para null — o próximo turno cria sessão limpa no motor (startChatRun já
  // recria quando activeSessionId está vazio). 409 (ok:false) se houver turno
  // em andamento ou mensagem ainda na fila do agente: cancele primeiro (abort)
  // para não perder contexto no meio. Sem tocar no adaptador: rotação pura de
  // estado + histórico.
  startNewSession(agentId: string): { ok: boolean; error?: string; message?: ChatMessage } {
    const running = [...this.runsByKey.values()].find((r) => r.agentId === agentId);
    if (running) {
      return {
        ok: false,
        error: `agente '${agentId}' tem turno em andamento — use Parar antes de iniciar nova sessão`,
      };
    }
    const queued = listPendingChatMessages().filter((m) => m.agentId === agentId);
    if (queued.length > 0) {
      return {
        ok: false,
        error: `há ${queued.length} mensagem(ns) de chat na fila para '${agentId}' — cancele-as antes de iniciar nova sessão`,
      };
    }
    setAgentRuntime(agentId, { activeSessionId: null });
    const marker = createSystemChatMessage(agentId, NEW_SESSION_MARKER);
    return { ok: true, message: marker };
  }

  // Rodando: interrompe a sessão (finishTaskRun marca 'blocked').
  // Na fila/gate: marca 'blocked' direto. Erro/blocked/done: 409 (use retry).
  async abortTask(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const task = getTask(taskId);
    if (!task) return { ok: false, error: `task '${taskId}' não encontrada` };

    const run = this.runsByKey.get(taskId);
    if (run) {
      run.aborted = true;
      const adapter = this.deps.sidecar.getAdapter();
      if (adapter) {
        await adapter.abortSession(run.sessionId, run.directory).catch(() => undefined);
      }
      return { ok: true };
    }

    if (task.status === "queued" || task.status === "waiting_approval") {
      updateTask(taskId, {
        status: "blocked",
        errorMessage: "abortado pelo usuário",
        finishedAt: new Date().toISOString(),
      });
      this.publishTask(taskId, task.demandId, "blocked", "abortado pelo usuário");
      return { ok: true };
    }
    return { ok: false, error: `task '${taskId}' não está em execução nem na fila (status: ${task.status})` };
  }

  // ------------------------------------------------------ office (MCP) ----

  // Delegação entre agentes (tool `delegar` do servidor MCP office): mensagem
  // de chat normal do origem para o destino, com originAgentId (badge na UI) —
  // o tick a pega como qualquer chat manual (prioridade de fila; os semáforos
  // usuais decidem a vaga — delegar NÃO segura nem bloqueia nada). Caminho de
  // volta: quando o turno do destino termina (ou falha), finishChatRun
  // devolve o desfecho ao origem como nova mensagem no chat dele (mesma
  // mecânica do replyApproval); enquanto a mensagem está 'pending', a origem
  // mostra 'aguardando <destino> responder' (espera 'delegation', derivada do
  // SQLite). Validação ANTES de persistir (mesma regra do POST
  // /api/agents/:id/chat): destino inexistente/desabilitado/sem provider ->
  // erro claro e NADA gravado. O conteúdo é embrulhado com o contexto de
  // origem (formatDelegatedPrompt) para o destino saber quem delegou.
  delegateMessage(input: {
    originAgentId: string;
    targetAgentId: string;
    content: string;
  }): { ok: boolean; messageId?: string | null; error?: string } {
    const target = getAgentById(input.targetAgentId);
    if (!target) return { ok: false, error: `agente '${input.targetAgentId}' não existe` };
    const gate = checkAgentRunnable(target);
    if (gate) return { ok: false, error: gate };
    const origin = getAgentById(input.originAgentId);
    const originName = origin?.name ?? input.originAgentId;
    const message = createUserChatMessage(
      input.targetAgentId,
      formatDelegatedPrompt(originName, input.content),
      null,
      input.originAgentId,
    );
    this.notify(); // wake imediato: o destino não espera o próximo tick
    return { ok: true, messageId: message.id };
  }

  // Aprovação inline (tool `pedir_aprovacao` do servidor MCP office): registra
  // a aprovação no tracker (SOBREVIVE ao fim do turno — a suspensão de vaga é
  // natural: o tool retorna na hora, o turno do agente termina e o semáforo é
  // liberado pelo fluxo usual; NADA aqui bloqueia fila/provider), publica
  // approval.requested e devolve o item para a tool responder na hora com o
  // approvalId. sessionId/directory são informativos (run ativo no momento do
  // pedido; null se não houvesse turno). A resposta humana chega por
  // replyApproval (POST /api/agents/:id/approvals/:approvalId/reply).
  requestApproval(input: {
    agentId: string;
    pergunta: string;
    contexto: string | null;
  }): ApprovalRequest {
    const run = [...this.runsByKey.values()].find((r) => r.agentId === input.agentId);
    const approval: ApprovalRequest = {
      id: `appr_${randomUUID()}`,
      agentId: input.agentId,
      sessionId: run?.sessionId ?? null,
      pergunta: input.pergunta,
      contexto: input.contexto,
      directory: run?.directory ?? null,
      createdAt: new Date().toISOString(),
    };
    this.approvals.add(approval);
    this.deps.bus.publish({
      type: "approval.requested",
      payload: { agentId: input.agentId, approval },
    });
    // Turno ativo no pedido: a espera 'approval' aparece já no agent.state
    // (no-op sem run — o reconcile do tick cuida do agente parado).
    this.refreshWaitingForAgent(input.agentId);
    return approval;
  }

  // Resposta humana de aprovação inline (POST /api/agents/:id/approvals/
  // :approvalId/reply): resolve no tracker, emite approval.resolved, grava a
  // decisão como mensagem de chat (user) e enfileira novo turno — o tick
  // reusa a sessão ativa do agente (startChatRun: activeSessionId), então a
  // decisão chega no MESMO contexto em que o agente pediu. Sem chamada ao
  // motor: posse 404 como nas interações; nunca 409/502 de motor. Remove do
  // tracker ANTES de gravar (duas respostas concorrentes: a segunda cai em
  // 404 — nunca dois turnos pela mesma decisão).
  replyApproval(
    agentId: string,
    approvalId: string,
    input: ApprovalReplyInput,
  ): InteractionReplyResult {
    const approval = this.approvals.find(approvalId);
    if (!approval || approval.agentId !== agentId) {
      return {
        ok: false,
        status: 404,
        error: `aprovação '${approvalId}' não está pendente para '${agentId}'`,
      };
    }
    this.approvals.remove(approvalId);
    const feedback = input.feedback?.trim();
    createUserChatMessage(
      agentId,
      formatApprovalReplyMessage(approval.pergunta, input.decisao, feedback || undefined),
      approval.directory,
    );
    this.deps.bus.publish({
      type: "approval.resolved",
      payload: { agentId, approvalId, decisao: input.decisao },
    });
    this.notify(); // resolve ANTES de enfileirar: novo turno na mesma sessão
    return { ok: true };
  }

  // ------------------------------------------------------------- helpers --

  private blockTask(task: Task, message: string): void {
    updateTask(task.id, {
      status: "blocked",
      errorMessage: message,
      finishedAt: new Date().toISOString(),
    });
    this.publishTask(task.id, task.demandId, "blocked", message);
    if (task.agentId) {
      this.setAgentState(task.agentId, "blocked", message);
    }
    this.deps.logger.warn(`task '${task.id}' (${task.stepKey}) blocked: ${message}`);
  }

  private failTask(task: Task, message: string): void {
    updateTask(task.id, {
      status: "error",
      errorMessage: message,
      finishedAt: new Date().toISOString(),
    });
    this.publishTask(task.id, task.demandId, "error", message);
    if (task.agentId) {
      this.setAgentState(task.agentId, "error", message);
    }
  }

  private publishTask(
    taskId: string,
    demandId: string | null,
    status: TaskStatus,
    message: string | null,
  ): void {
    this.deps.bus.publish({ type: "task.updated", payload: { taskId, demandId, status, message } });
  }

  // -------------------------------------------------------------- estado ----

  // Atualiza estado/mensagem/espera de um agente e publica agent.state quando a
  // tupla de exibição muda. Semântica dos parâmetros:
  // - message: undefined = mantém a mensagem atual; string/null = define;
  // - waiting: undefined = mantém; null = limpa; objeto = define (a mensagem
  //   exibida passa a ser waiting.message até a espera ser limpa).
  // waiting NÃO vai para o SQLite (services/agentWaiting é memória): sem
  // migration, re-derivado no primeiro tick após restart.
  private setAgentState(
    agentId: string,
    state: AgentState,
    message?: string | null,
    waiting?: AgentWaitingState | null,
  ): void {
    this.updateAgentStatus(agentId, {
      state,
      ...(message !== undefined ? { stateMessage: message } : {}),
      ...(waiting !== undefined ? { waiting } : {}),
    });
  }

  private updateAgentStatus(
    agentId: string,
    patch: {
      state?: AgentState;
      stateMessage?: string | null;
      waiting?: AgentWaitingState | null;
    },
  ): void {
    const view = this.statusView(agentId);
    if (patch.state !== undefined) view.state = patch.state;
    if (patch.stateMessage !== undefined) view.baseMessage = patch.stateMessage;
    if (patch.waiting !== undefined) setAgentWaiting(agentId, patch.waiting);

    // Persiste estado/mensagem (waiting fica só em memória).
    if (patch.state !== undefined || patch.stateMessage !== undefined) {
      setAgentRuntime(agentId, {
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.stateMessage !== undefined ? { stateMessage: patch.stateMessage } : {}),
      });
    }

    // Dedup pela tupla de EXIBIÇÃO (state + mensagem visível + espera): mudança
    // só de mensagem/espera também publica — o store aplica imediatamente.
    const waiting = getAgentWaiting(agentId);
    const stateMessage = waiting?.message ?? view.baseMessage;
    const key = statusTupleKey(view.state, stateMessage, waiting);
    if (this.lastEmitted.get(agentId) === key) return;
    this.lastEmitted.set(agentId, key);
    this.deps.bus.publish({
      type: "agent.state",
      payload: {
        agentId,
        state: view.state,
        stateMessage,
        waitingReason: waiting?.reason ?? null,
        waitingForAgentId: waiting?.forAgentId ?? null,
        // Fase 3: gate direto no chat (task em aprovação).
        waitingTaskId: waiting?.taskId ?? null,
      },
    });
  }

  // Vista de exibição do agente (lazy: primeira leitura vem do SQLite).
  private statusView(agentId: string): { state: AgentState; baseMessage: string | null } {
    let view = this.agentViews.get(agentId);
    if (!view) {
      const runtime = getAgentRuntime(agentId);
      view = { state: runtime?.state ?? "idle", baseMessage: runtime?.stateMessage ?? null };
      this.agentViews.set(agentId, view);
      // Seed da chave de dedup: a primeira atualização idêntica não reemite
      // (o frontend já tem a verdade pelo snapshot inicial).
      const waiting = getAgentWaiting(agentId);
      this.lastEmitted.set(
        agentId,
        statusTupleKey(view.state, waiting?.message ?? view.baseMessage, waiting),
      );
    }
    return view;
  }

  // ------------------------------------------------------------- público ----

  // Status vivo do agente (vista + espera em memória) — usado por
  // GET /api/agents/:id/chat para hidratar drawer/banner.
  getAgentStatus(agentId: string): {
    state: AgentState;
    stateMessage: string | null;
    waitingReason: WaitingReason | null;
    waitingForAgentId: string | null;
    waitingTaskId: string | null;
  } | null {
    if (!getAgentById(agentId)) return null;
    const view = this.statusView(agentId);
    const waiting = getAgentWaiting(agentId);
    return {
      state: view.state,
      stateMessage: waiting?.message ?? view.baseMessage,
      waitingReason: waiting?.reason ?? null,
      waitingForAgentId: waiting?.forAgentId ?? null,
      waitingTaskId: waiting?.taskId ?? null,
    };
  }

  // Subagentes da sessão ativa do agente (lista vazia sem run ativa).
  listSubagents(agentId: string): SubagentInfo[] {
    for (const run of this.runsByKey.values()) {
      if (run.agentId === agentId) return this.subagents.list(run.sessionId);
    }
    return [];
  }

  // ---------------------------------------------------------- interações ----

  // Interações pendentes de um agente (hidratação do GET /api/agents/:id/chat
  // + base dos cards de interação da UI). Aprovações inline (MCP office)
  // junto: bucket do approvalTracker (sobrevivem ao turno).
  listPendingInteractions(agentId: string): {
    permissions: PermissionRequest[];
    forms: QuestionForm[];
    approvals: ApprovalRequest[];
  } {
    return {
      permissions: this.interactions.listPermissions(agentId),
      forms: this.interactions.listForms(agentId),
      approvals: this.approvals.list(agentId),
    };
  }

  // Interações pendentes de TODOS os agentes — formato do snapshot
  // (GET /api/state / state.snapshot): pendingPermissions/pendingForms/
  // pendingApprovals por agentId. Getter consumido por db/state.ts
  // (buildStateSnapshot).
  listAllPendingInteractions(): {
    pendingPermissions: Record<string, PermissionRequest[]>;
    pendingForms: Record<string, QuestionForm[]>;
    pendingApprovals: Record<string, ApprovalRequest[]>;
  } {
    return {
      pendingPermissions: this.interactions.listAllPermissionsByAgent(),
      pendingForms: this.interactions.listAllFormsByAgent(),
      pendingApprovals: this.approvals.listAllByAgent(),
    };
  }

  // Responde uma demanda de permissão (POST /api/agents/:id/permissions/
  // :requestId/reply). Posse validada no tracker (404 se ausente ou de outro
  // agente); sessionId/directory AUTORITATIVOS do tracker — o sessionId
  // opcional do input não desvia o alvo. 204 do motor -> remove do tracker,
  // emite resolved e recalcula a espera. 404 do motor (demanda já morta) ->
  // limpeza idempotente + 404 limpo (nunca 500). Sem adapter -> 409.
  async replyPermission(
    agentId: string,
    requestId: string,
    input: PermissionReplyInput,
  ): Promise<InteractionReplyResult> {
    const request = this.interactions.findPermission(requestId);
    if (!request || request.agentId !== agentId) {
      return {
        ok: false,
        status: 404,
        error: `permissão '${requestId}' não está pendente para '${agentId}'`,
      };
    }
    const adapter = this.deps.sidecar.getAdapter();
    if (!adapter) {
      return { ok: false, status: 409, error: "motor indisponível — a permissão continua pendente" };
    }
    try {
      await adapter.replyPermission(
        request.sessionId,
        requestId,
        input.decision,
        input.message,
        request.directory ?? undefined,
      );
    } catch (error) {
      if ((error as SidecarHttpError)?.status === 404) {
        // Motor já não conhece a demanda: limpeza idempotente + resolved.
        this.resolvePermissionFrame(requestId);
        return {
          ok: false,
          status: 404,
          error: `permissão '${requestId}' já não está pendente no motor`,
        };
      }
      return { ok: false, status: motorErrorStatus(error), error: String(error) };
    }
    this.resolvePermissionFrame(requestId);
    return { ok: true };
  }

  // Responde uma pergunta (POST /api/agents/:id/forms/:formId/reply). Mesma
  // semântica de posse/idempotência de replyPermission; recusa do motor
  // (400 InvalidRequestError) passa como 400 para a rota.
  async replyForm(
    agentId: string,
    formId: string,
    input: FormReplyInput,
  ): Promise<InteractionReplyResult> {
    const question = this.interactions.findForm(formId);
    if (!question || question.agentId !== agentId) {
      return {
        ok: false,
        status: 404,
        error: `pergunta '${formId}' não está pendente para '${agentId}'`,
      };
    }
    const adapter = this.deps.sidecar.getAdapter();
    if (!adapter) {
      return { ok: false, status: 409, error: "motor indisponível — a pergunta continua pendente" };
    }
    try {
      await adapter.replyForm(
        question.sessionId,
        formId,
        input.answer,
        question.directory ?? undefined,
      );
    } catch (error) {
      if ((error as SidecarHttpError)?.status === 404) {
        // Motor já não conhece a pergunta: limpeza idempotente + resolved.
        this.resolveFormFrame(formId);
        return {
          ok: false,
          status: 404,
          error: `pergunta '${formId}' já não está pendente no motor`,
        };
      }
      return { ok: false, status: motorErrorStatus(error), error: String(error) };
    }
    this.resolveFormFrame(formId);
    return { ok: true };
  }

  // Prompt da task: demanda + resultados upstream + feedback de rework +
  // instrução de memória APENAS para agentes com canWriteMemory.
  private buildTaskPrompt(task: Task): string {
    const demand = getDemand(task.demandId);
    const agent = task.agentId ? getAgentById(task.agentId) : undefined;
    const sections: string[] = [];

    sections.push(`# Demanda: ${demand?.title ?? task.demandId}`);
    if (demand?.description) sections.push(demand.description);

    const workflow = demand?.workflowId ? getWorkflowById(demand.workflowId) : undefined;
    const step = workflow?.steps.find((s) => s.stepKey === task.stepKey);
    sections.push(
      `## Sua etapa: ${step?.label ? `${step.label} (${task.stepKey})` : task.stepKey}`,
    );

    if (step && step.dependsOn.length > 0) {
      const all = listTasks(task.demandId);
      const lines = step.dependsOn.map((key) => {
        const dep = all.find((t) => t.stepKey === key);
        const depLabel = workflow?.steps.find((s) => s.stepKey === key)?.label;
        const res = truncate(dep?.result?.trim() || "(sem resultado registrado)", 2_000);
        return `- ${key}${depLabel ? ` (${depLabel})` : ""} (${dep?.agentId ?? "sem agente"}): ${res}`;
      });
      sections.push(`## Resultados das etapas anteriores\n${lines.join("\n")}`);
    }

    if (task.feedback) {
      sections.push(`## Feedback do revisor (rework)\n${truncate(task.feedback, 2_000)}`);
    }

    if (agent?.canWriteMemory) {
      // Cofre Obsidian do usuário (app_settings) com fallback portátil.
      const vaultPath = getMemoryVaultPath() ?? defaultPortablePath();
      sections.push(
        "## Memória do projeto\nAo concluir, registre decisões relevantes e aprendizados em `" +
          vaultPath + "` (crie o diretório se não existir).",
      );
    }

    sections.push(
      "Responda de forma objetiva: sua resposta final será repassada como contexto às próximas etapas do fluxo.",
    );
    return sections.join("\n\n");
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Status HTTP a devolver quando o motor recusa a resposta de interação: 4xx
// passa (ex.: 400 InvalidRequestError = payload recusado); 5xx/transporte ->
// 502 (o app é o intermediário, não a origem do erro).
function motorErrorStatus(error: unknown): number {
  const status = (error as SidecarHttpError)?.status;
  if (typeof status === "number" && status >= 400 && status < 500) return status;
  return 502;
}

// Frame permission.asked -> PermissionRequest do app. sessionId é a sessão que
// pediu (dona ou FILHA — alvo do reply no motor); agentId/directory vêm do run
// DONO. Malformado (sem id/sessionID) -> null (frame consumido e ignorado).
function toPermissionRequest(
  data: Record<string, unknown>,
  run: { agentId: string; directory: string },
  fromSubagent: boolean,
): PermissionRequest | null {
  const id = typeof data.id === "string" ? data.id : "";
  const sessionId = typeof data.sessionID === "string" ? data.sessionID : "";
  if (!id || !sessionId) return null;
  return {
    id,
    sessionId,
    agentId: run.agentId,
    fromSubagent,
    action: typeof data.action === "string" ? data.action : "",
    resources: readStringArray(data.resources),
    save: readStringArray(data.save),
    message: typeof data.message === "string" ? data.message : null,
    directory: run.directory,
  };
}

// Frame form.created (data.form) -> QuestionForm do app. Mesma atribuição de
// dono do tracker (agentId/directory do run; sessionId do formulário). Campos
// seguem Form.Field do motor (o schema shared tem fallback solto para tipos
// desconhecidos) — aqui só se transporte, sem revalidar.
function toQuestionForm(
  form: Record<string, unknown> | undefined,
  run: { agentId: string; directory: string },
  fromSubagent: boolean,
): QuestionForm | null {
  if (!form) return null;
  const id = typeof form.id === "string" ? form.id : "";
  const sessionId = typeof form.sessionID === "string" ? form.sessionID : "";
  if (!id || !sessionId) return null;
  return {
    id,
    sessionId,
    agentId: run.agentId,
    fromSubagent,
    title: typeof form.title === "string" ? form.title : "",
    fields: readFormFields(form.fields),
    directory: run.directory,
  };
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function readFormFields(fields: unknown): QuestionForm["fields"] {
  if (!Array.isArray(fields)) return [];
  return fields.filter(
    (field): field is Record<string, unknown> => Boolean(field) && typeof field === "object",
  ) as QuestionForm["fields"];
}

// Espera pela fila (ms): da criação da mensagem de chat até o início do turno.
// Data inválida -> 0 (nunca NaN persistido).
function queueWaitOf(msg: ChatMessage): number {
  const created = Date.parse(msg.createdAt);
  if (!Number.isFinite(created)) return 0;
  return Math.max(0, Date.now() - created);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Chave de dedup do evento agent.state: tupla de EXIBIÇÃO (estado + mensagem
// visível + motivo/de quem se espera + task em gate). Mudança só de
// mensagem/espera também publica. Separação por NUL — mensagens humanas
// nunca contêm esse caractere.
function statusTupleKey(
  state: AgentState,
  stateMessage: string | null,
  waiting: AgentWaitingState | null,
): string {
  return [
    state,
    stateMessage ?? "",
    waiting?.reason ?? "",
    waiting?.forAgentId ?? "",
    waiting?.taskId ?? "",
  ].join("\u0000");
}
