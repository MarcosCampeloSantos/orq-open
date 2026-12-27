import { chatActivitySchema } from "@orq-open/shared";
import type {
  AgentConfig,
  AgentState,
  ChatActivityItem,
  ChatMessage,
  Demand,
  Task,
  Workflow,
  WorkflowStep,
} from "@orq-open/shared";
import { getAgentWaiting } from "../services/agentWaiting.js";

// v3: providers guarda SOMENTE metadados próprios (catálogo vive na config
// isolada do motor — ver sidecar/configGenerator.ts e services/modelCatalog.ts).
export type ProviderRow = {
  id: string;
  max_concurrency: number;
  enabled: number;
};

export type AgentRow = {
  id: string;
  name: string;
  role_title: string;
  system_prompt: string;
  provider_id: string | null;
  model_id: string | null;
  reasoning_effort: string | null;
  allowed_tools: string;
  can_write_memory: number;
  desk_x: number;
  desk_y: number;
  desk_z: number;
  enabled: number;
  active_session_id: string | null;
  state: string;
  state_message: string | null;
  created_at: string;
  updated_at: string;
};

export type WorkflowRow = {
  id: string;
  name: string;
  steps: string;
  is_default: number;
  created_at: string;
  updated_at: string;
};

export type DemandRow = {
  id: string;
  title: string;
  description: string;
  status: string;
  workflow_id: string | null;
  repo_path: string | null;
  created_at: string;
  updated_at: string;
};

export type TaskRow = {
  id: string;
  demand_id: string;
  step_key: string;
  agent_id: string | null;
  status: string;
  result: string | null;
  priority: number;
  feedback: string | null;
  started_at: string | null;
  finished_at: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type ChatMessageRow = {
  id: string;
  agent_id: string;
  role: string;
  content: string;
  status: string;
  directory: string | null;
  created_at: string;
  // v6: reasoning + tokens reais (NULL em mensagens antigas/usuário).
  reasoning: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_reasoning: number | null;
  tokens_cache_read: number | null;
  tokens_total: number | null;
  // v7: atividades detalhadas do turno (JSON) + tempos em ms.
  activities_json: string | null;
  duration_ms: number | null;
  queue_wait_ms: number | null;
  // v9: agente que delegou a mensagem (tool `delegar` do MCP office); NULL em
  // mensagens humanas diretas/de sistema.
  origin_agent_id: string | null;
};

// v7: activities_json é JSON array de ChatActivityItem (já truncado + redigido
// na origem). Item inválido é descartado; JSON corrompido -> undefined (o
// histórico nunca falha por causa de uma linha antiga/malformada).
function parseActivities(value: string | null): ChatActivityItem[] | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return undefined;
    const items: ChatActivityItem[] = [];
    for (const entry of parsed) {
      const result = chatActivitySchema.safeParse(entry);
      if (result.success) items.push(result.data);
    }
    return items;
  } catch {
    return undefined;
  }
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

export function toAgentConfig(row: AgentRow): AgentConfig {
  // Espera ao vivo (memória do scheduler): quando presente, a mensagem exibida
  // é a da espera (mesma do evento agent.state); os campos waiting* são
  // opcionais no contrato e não têm coluna no SQLite.
  const waiting = getAgentWaiting(row.id);
  return {
    id: row.id,
    name: row.name,
    roleTitle: row.role_title,
    systemPrompt: row.system_prompt,
    providerId: row.provider_id ?? null,
    modelId: row.model_id ?? null,
    reasoningEffort: row.reasoning_effort ?? null,
    allowedTools: parseJson<string[]>(row.allowed_tools),
    canWriteMemory: Boolean(row.can_write_memory),
    deskPosition: {
      x: Number(row.desk_x),
      y: Number(row.desk_y),
      z: Number(row.desk_z),
    },
    enabled: Boolean(row.enabled),
    state: row.state as AgentState,
    stateMessage: waiting?.message ?? (row.state_message ?? null),
    waitingForAgentId: waiting?.forAgentId ?? null,
    waitingReason: waiting?.reason ?? null,
    // Fase 3: task em gate (espera 'approval') — o banner do chat usa para
    // Aprovar/Rejeitar direto. Memória do scheduler (sem coluna SQLite).
    waitingTaskId: waiting?.taskId ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toWorkflow(row: WorkflowRow): Workflow {
  return {
    id: row.id,
    name: row.name,
    steps: parseJson<WorkflowStep[]>(row.steps),
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toDemand(row: DemandRow): Demand {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status as Demand["status"],
    workflowId: row.workflow_id ?? null,
    repoPath: row.repo_path ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    demandId: row.demand_id,
    stepKey: row.step_key,
    agentId: row.agent_id ?? null,
    status: row.status as Task["status"],
    result: row.result ?? null,
    priority: Number(row.priority),
    feedback: row.feedback ?? null,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toChatMessage(row: ChatMessageRow): ChatMessage {
  return {
    id: row.id,
    agentId: row.agent_id,
    role: row.role as ChatMessage["role"],
    content: row.content,
    status: row.status,
    directory: row.directory ?? null,
    createdAt: row.created_at,
    reasoning: row.reasoning ?? null,
    tokensInput: row.tokens_input ?? null,
    tokensOutput: row.tokens_output ?? null,
    tokensReasoning: row.tokens_reasoning ?? null,
    tokensCacheRead: row.tokens_cache_read ?? null,
    tokensTotal: row.tokens_total ?? null,
    activities: parseActivities(row.activities_json),
    durationMs: row.duration_ms ?? null,
    queueWaitMs: row.queue_wait_ms ?? null,
    // v9: ausência -> undefined (campo opcional no contrato; o JSON da API
    // omite a chave — a UI só exibe badge quando presente).
    originAgentId: row.origin_agent_id ?? undefined,
  };
}
