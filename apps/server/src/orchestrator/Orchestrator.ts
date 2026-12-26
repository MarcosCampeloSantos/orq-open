import { existsSync } from "node:fs";
import type { CreateDemandInput, Demand, Task, TaskStatus } from "@orq-open/shared";
import { createDemand, getDemand, listDemands, recomputeDemandStatus } from "../db/demands.js";
import { getTask, createTask, listTasks, updateTask } from "../db/tasks.js";
import { getDefaultWorkflow, getWorkflowById } from "../db/workflows.js";
import type { Scheduler } from "../scheduler/Scheduler.js";
import type { EventBus } from "../services/EventBus.js";

export class OrchestratorError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type OrchestratorDeps = {
  bus: EventBus;
  scheduler: Scheduler;
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
};

// Orquestrador do workflow padrão: produto -> tech-lead -> [back-end, front-end]
// -> qa -> devops.
// - Criação da demanda materializa todas as tasks de uma vez.
// - Step com requiresApproval nasce 'waiting_approval' (gate ANTES de começar);
//   approve -> 'queued'; reject -> 'queued' + feedback (rework loop).
// - Avanço automático: o scheduler só executa task cujo dependsOn está 'done'
//   (handoff é emitido aqui quando uma task termina e libera downstream).
export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {
    // Reação única a qualquer transição de task: recalcula o status da demanda
    // e emite handoffs quando uma task fica 'done'.
    this.deps.bus.onEvent((event) => {
      if (event.type !== "task.updated") return;
      const task = getTask(event.payload.taskId);
      if (!task) return;
      recomputeDemandStatus(task.demandId);
      if (event.payload.status === "done") this.emitHandoffs(task);
    });
  }

  listDemands(): Demand[] {
    return listDemands();
  }

  createDemand(input: CreateDemandInput): { demand: Demand; tasks: Task[] } {
    const workflow = input.workflowId ? getWorkflowById(input.workflowId) : getDefaultWorkflow();
    if (!workflow) {
      throw new OrchestratorError(
        404,
        input.workflowId
          ? `workflow '${input.workflowId}' não encontrado`
          : "nenhum workflow padrão configurado",
      );
    }
    if (input.repoPath && !existsSync(input.repoPath)) {
      throw new OrchestratorError(400, `repoPath '${input.repoPath}' não existe`);
    }

    const demand = createDemand(input, workflow.id);
    const tasks: Task[] = [];
    for (const step of workflow.steps) {
      // Gate pertence ao step que exige aprovação, ANTES de começar:
      // nasce 'waiting_approval'; demais nascem 'queued'.
      const initial: TaskStatus = step.requiresApproval ? "waiting_approval" : "queued";
      tasks.push(createTask(demand.id, step.stepKey, step.agentId, initial));
    }
    recomputeDemandStatus(demand.id);
    this.deps.logger.info(
      `demanda '${demand.id}' criada com ${tasks.length} tasks (workflow '${workflow.id}')`,
    );
    this.deps.scheduler.notify();
    return { demand: getDemand(demand.id) as Demand, tasks };
  }

  getDemandDetail(id: string): { demand: Demand; tasks: Task[] } | null {
    const demand = getDemand(id);
    if (!demand) return null;
    return { demand, tasks: listTasks(id) };
  }

  approveTask(taskId: string): Task {
    const task = this.requireTask(taskId);
    if (task.status !== "waiting_approval") {
      throw new OrchestratorError(
        409,
        `task '${taskId}' não está aguardando aprovação (status: ${task.status})`,
      );
    }
    const updated = updateTask(taskId, { status: "queued" });
    this.publishTask(taskId, task.demandId, "queued", "aprovado");
    this.deps.scheduler.notify();
    return updated as Task;
  }

  rejectTask(taskId: string, feedback: string): Task {
    const task = this.requireTask(taskId);
    if (task.status !== "waiting_approval") {
      throw new OrchestratorError(
        409,
        `task '${taskId}' não está aguardando aprovação (status: ${task.status})`,
      );
    }
    // Reabre com feedback gravado: o prompt do step reexecutado o injeta.
    const updated = updateTask(taskId, { status: "queued", feedback });
    this.publishTask(taskId, task.demandId, "queued", "rejeitado com feedback");
    this.deps.scheduler.notify();
    return updated as Task;
  }

  retryTask(taskId: string): Task {
    const task = this.requireTask(taskId);
    if (task.status !== "blocked" && task.status !== "error") {
      throw new OrchestratorError(
        409,
        `task '${taskId}' não pode ser reexecutada (status: ${task.status}; use approve/reject se estiver em gate)`,
      );
    }
    const updated = updateTask(taskId, {
      status: "queued",
      errorMessage: null,
      startedAt: null,
      finishedAt: null,
    });
    this.publishTask(taskId, task.demandId, "queued", "reexecução solicitada");
    this.deps.scheduler.notify();
    return updated as Task;
  }

  async abortTask(taskId: string): Promise<Task> {
    const task = this.requireTask(taskId);
    const result = await this.deps.scheduler.abortTask(taskId);
    if (!result.ok) {
      throw new OrchestratorError(409, result.error ?? `falha ao abortar task '${taskId}'`);
    }
    // Task na fila/gate: o próprio scheduler já atualizou e publicou.
    // Task rodando: o estado final ('blocked') chega quando o turno termina.
    const fresh = getTask(taskId);
    if (fresh && fresh.status !== "running") return fresh;
    return task;
  }

  private requireTask(taskId: string): Task {
    const task = getTask(taskId);
    if (!task) throw new OrchestratorError(404, `task '${taskId}' não encontrada`);
    return task;
  }

  private publishTask(
    taskId: string,
    demandId: string,
    status: TaskStatus,
    message: string,
  ): void {
    this.deps.bus.publish({ type: "task.updated", payload: { taskId, demandId, status, message } });
  }

  // Handoff: task 'done' libera os steps que dependem dela — um evento por
  // downstream (paralelos como [back-end, front-end] emitem dois).
  private emitHandoffs(doneTask: Task): void {
    if (!doneTask.agentId) return;
    const demand = getDemand(doneTask.demandId);
    if (!demand?.workflowId) return;
    const workflow = getWorkflowById(demand.workflowId);
    if (!workflow) return;

    const all = listTasks(doneTask.demandId);
    const summary = truncate(doneTask.result?.trim() || "", 300);
    for (const step of workflow.steps) {
      if (!step.dependsOn.includes(doneTask.stepKey)) continue;
      const downstream = all.find((t) => t.stepKey === step.stepKey);
      if (!downstream?.agentId) continue;
      this.deps.bus.publish({
        type: "handoff",
        payload: {
          fromAgentId: doneTask.agentId,
          toAgentId: downstream.agentId,
          taskId: downstream.id,
          summary,
        },
      });
    }
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
