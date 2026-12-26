import type { AgentConfig, AgentState, ChatMessage, Task, TaskStatus } from "@orq-open/shared";
import { getAgentById, getAgentRuntime, setAgentRuntime } from "../db/agents.js";
import {
  createAssistantChatMessage,
  listPendingChatMessages,
  setChatMessageStatus,
} from "../db/chat.js";
import { getDemand } from "../db/demands.js";
import { getEffectiveMaxConcurrency, getProviderMeta } from "../db/providers.js";
import {
  getTask,
  listQueuedTasks,
  listTasks,
  requeueRunningTasks,
  updateTask,
} from "../db/tasks.js";
import { getWorkflowById } from "../db/workflows.js";
import type { SidecarEventFrame } from "../opencode/OpencodeAdapter.js";
import type { OpencodeAdapter } from "../opencode/OpencodeAdapter.js";
import type { SidecarManager } from "../sidecar/SidecarManager.js";
import type { EventBus } from "../services/EventBus.js";
import type { SidecarEventBridge } from "../services/SidecarEventBridge.js";
import {
  extractTurnDetails,
  hasTurnOutcome,
  resolveTurnOutcome,
  type TurnDetails,
  type TurnOutcome,
} from "./turnOutcome.js";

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
const ACTIVE_POLL_MS = 150;
const ACTIVE_GUARD_MS = 30_000; // espera o turno aparecer como running antes do /wait

type RunKind = "task" | "chat";

type ActiveRun = {
  key: string; // taskId ou id da mensagem de chat
  kind: RunKind;
  agentId: string;
  sessionId: string;
  directory: string;
  taskId?: string;
  messageId?: string;
  promptSentAt: number; // Date.now() antes do sendPrompt: base p/ mensagem "nova"
  aborted: boolean;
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
  private readonly agentStateCache = new Map<string, AgentState>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopping = false;

  constructor(private readonly deps: SchedulerDeps) {}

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
      if (!status.running || !status.ready) return; // fila persistente: tenta de novo depois
      const adapter = this.deps.sidecar.getAdapter();
      if (!adapter) return;

      // 1) Chat manual primeiro (prioridade maior), sem atropelar turnos ativos.
      for (const msg of listPendingChatMessages()) {
        await this.tryStartChat(msg, adapter);
      }
      // 2) Tasks do workflow (prioridade 0), ordem de fila.
      for (const task of listQueuedTasks()) {
        await this.tryStartTask(task, adapter);
      }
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
      return;
    }
    if (this.agentBusy.has(agent.id)) return; // turno em andamento: espera (prioridade sem atropelo)

    const gate = checkAgentRunnable(agent);
    if (gate) {
      setChatMessageStatus(msg.id, "failed");
      this.deps.bus.publish({ type: "chat.done", payload: { agentId: agent.id, ok: false, error: gate } });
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
    }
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

    const run: ActiveRun = {
      key: msg.id,
      kind: "chat",
      agentId: agent.id,
      sessionId,
      directory,
      messageId: msg.id,
      promptSentAt,
      aborted: false,
    };
    this.registerRun(run);
    this.setAgentState(agent.id, "thinking", "chat em andamento");
    void this.finishChatRun(run);
  }

  private async finishChatRun(run: ActiveRun): Promise<void> {
    const agentId = run.agentId;
    let ok = true;
    let error: string | null = null;
    let finalState: AgentState = "idle";

    try {
      const outcome = await this.awaitTurn(run);
      if (run.aborted) {
        if (run.messageId) setChatMessageStatus(run.messageId, "interrupted");
        ok = false;
        error = "interrompido pelo usuário";
      } else if (outcome.error) {
        if (run.messageId) setChatMessageStatus(run.messageId, "failed");
        createAssistantChatMessage(agentId, outcome.error, "failed", run.directory);
        ok = false;
        error = outcome.error;
        finalState = "error";
      } else if (outcome.text && outcome.text.trim().length > 0) {
        if (run.messageId) setChatMessageStatus(run.messageId, "answered");
        // Grava reasoning + tokens reais ANTES do chat.done (publicado no
        // finally): o recarregamento do histórico do UI nunca lê linha incompleta.
        createAssistantChatMessage(agentId, outcome.text, "done", run.directory, {
          reasoning: outcome.reasoning,
          tokensInput: outcome.tokens?.input ?? null,
          tokensOutput: outcome.tokens?.output ?? null,
          tokensReasoning: outcome.tokens?.reasoning ?? null,
          tokensCacheRead: outcome.tokens?.cacheRead ?? null,
          tokensTotal: outcome.tokens?.total ?? null,
        });
      } else {
        if (run.messageId) setChatMessageStatus(run.messageId, "failed");
        createAssistantChatMessage(agentId, "o agente não devolveu texto", "failed", run.directory);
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
      this.setAgentState(agentId, finalState, null);
      this.deps.bus.publish({ type: "chat.done", payload: { agentId, ok, error } });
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
    const demand = getDemand(task.demandId);
    if (!demand?.workflowId) return true;
    const workflow = getWorkflowById(demand.workflowId);
    const step = workflow?.steps.find((s) => s.stepKey === task.stepKey);
    if (!step || step.dependsOn.length === 0) return true;
    const all = listTasks(task.demandId);
    return step.dependsOn.every((key) =>
      all.some((t) => t.stepKey === key && t.status === "done"),
    );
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
    const run: ActiveRun = {
      key: task.id,
      kind: "task",
      agentId: agent.id,
      sessionId: session.id,
      directory,
      taskId: task.id,
      promptSentAt,
      aborted: false,
    };
    this.registerRun(run);
    this.setAgentState(agent.id, "thinking", `etapa '${task.stepKey}' em andamento`);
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
      this.setAgentState(run.agentId, finalState, null);
    }
  }

  // ---------------------------------------------------------------- turn ----

  // Guarda da race do /wait ("returns at once when idle"): poll até o turno
  // aparecer como running ANTES de bloquear no wait. O turno também pode
  // terminar entre polls (falha rápida do motor, ex.: provider indisponível):
  // nesse caso sai quando o desfecho (idle) do turno atual já existe. A
  // interpretação das mensagens é lógica pura em turnOutcome.ts (ordena por
  // `time.created`, idle 'failed' só do turno atual — nunca erro fantasma de
  // turno antigo — e texto só de assistant após o último user). Além do texto,
  // extrai reasoning + tokens reais do turno (extractTurnDetails).
  private async awaitTurn(run: ActiveRun): Promise<TurnOutcome & TurnDetails> {
    const adapter = this.deps.sidecar.getAdapter();
    if (!adapter)
      return { text: null, error: "side-car indisponível durante o turno", reasoning: null, tokens: null };

    const deadline = Date.now() + ACTIVE_GUARD_MS;
    let started = false;
    while (!started && Date.now() < deadline) {
      if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null };
      try {
        started = await adapter.isSessionActive(run.sessionId, run.directory);
        if (!started && (await this.turnHasOutcome(run, adapter))) break;
      } catch {
        break;
      }
      if (!started) await sleep(ACTIVE_POLL_MS);
    }
    if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null };

    try {
      await adapter.waitSession(run.sessionId, run.directory, WAIT_TIMEOUT_MS);
    } catch (error) {
      if (run.aborted) return { text: null, error: null, reasoning: null, tokens: null };
      const name = (error as { name?: string })?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        return {
          text: null,
          error: `timeout aguardando conclusão do turno (${WAIT_TIMEOUT_MS / 60_000} min)`,
          reasoning: null,
          tokens: null,
        };
      }
      return {
        text: null,
        error: `falha ao aguardar turno no side-car: ${String(error)}`,
        reasoning: null,
        tokens: null,
      };
    }

    try {
      const messages = await adapter.listSessionMessages(run.sessionId, run.directory);
      return { ...resolveTurnOutcome(messages, run.promptSentAt), ...extractTurnDetails(messages) };
    } catch (error) {
      return { text: null, error: `falha ao ler mensagens da sessão: ${String(error)}`, reasoning: null, tokens: null };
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
    const data = frame.data ?? {};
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
    // Resumo de tool calls do chat: tracking genérico de frames `.tool.`
    // (session.tool.called/success/failed no OpenAPI v2.6.7).
    if (frame.type.includes(".tool.") && run.kind === "chat") {
      const tool =
        (typeof data.tool === "string" && data.tool) ||
        (typeof data.name === "string" && data.name) ||
        (typeof (data.part as { tool?: unknown } | undefined)?.tool === "string"
          ? ((data.part as { tool: string }).tool)
          : "") ||
        "?";
      const phase = frame.type.split(".tool.")[1] || "update";
      this.deps.bus.publish({ type: "chat.tool", payload: { agentId: run.agentId, tool, phase } });
      return;
    }
    // Badges de estado do agente (sinal secundário; a conclusão vem do awaitTurn).
    if (frame.type === "session.execution.started") {
      this.setAgentState(run.agentId, "thinking");
    } else if (frame.type.includes(".tool.")) {
      this.setAgentState(run.agentId, "coding");
    }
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

  async abortAgentChat(agentId: string): Promise<{ ok: boolean; error?: string }> {
    const run = [...this.runsByKey.values()].find((r) => r.kind === "chat" && r.agentId === agentId);
    if (!run) return { ok: false, error: `nenhum chat em execução para '${agentId}'` };
    run.aborted = true;
    const adapter = this.deps.sidecar.getAdapter();
    if (adapter) {
      await adapter.abortSession(run.sessionId, run.directory).catch(() => undefined);
    }
    return { ok: true };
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

  private setAgentState(agentId: string, state: AgentState, message?: string | null): void {
    setAgentRuntime(agentId, message === undefined ? { state } : { state, stateMessage: message });
    if (this.agentStateCache.get(agentId) === state) return;
    this.agentStateCache.set(agentId, state);
    this.deps.bus.publish({ type: "agent.state", payload: { agentId, state } });
  }

  // Prompt da task: demanda + resultados upstream + feedback de rework +
  // instrução de memória APENAS para agentes com canWriteMemory.
  private buildTaskPrompt(task: Task): string {
    const demand = getDemand(task.demandId);
    const agent = task.agentId ? getAgentById(task.agentId) : undefined;
    const sections: string[] = [];

    sections.push(`# Demanda: ${demand?.title ?? task.demandId}`);
    if (demand?.description) sections.push(demand.description);
    sections.push(`## Sua etapa: ${task.stepKey}`);

    const workflow = demand?.workflowId ? getWorkflowById(demand.workflowId) : undefined;
    const step = workflow?.steps.find((s) => s.stepKey === task.stepKey);
    if (step && step.dependsOn.length > 0) {
      const all = listTasks(task.demandId);
      const lines = step.dependsOn.map((key) => {
        const dep = all.find((t) => t.stepKey === key);
        const res = truncate(dep?.result?.trim() || "(sem resultado registrado)", 2_000);
        return `- ${key} (${dep?.agentId ?? "sem agente"}): ${res}`;
      });
      sections.push(`## Resultados das etapas anteriores\n${lines.join("\n")}`);
    }

    if (task.feedback) {
      sections.push(`## Feedback do revisor (rework)\n${truncate(task.feedback, 2_000)}`);
    }

    if (agent?.canWriteMemory) {
      sections.push(
        "## Memória do projeto\nAo concluir, registre decisões relevantes e aprendizados em `data/memory/` " +
          "(crie o diretório se não existir).",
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
