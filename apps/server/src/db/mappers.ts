import type {
  AgentConfig,
  AgentState,
  ChatMessage,
  Demand,
  ProviderKind,
  ProviderModel,
  ProviderProtocol,
  ProviderPublic,
  ProviderSource,
  Task,
  Workflow,
  WorkflowStep,
} from "@orq-open/shared";

export type ProviderRow = {
  id: string;
  name: string;
  source: string;
  protocol: string;
  kind: string;
  base_url: string | null;
  api_key: string | null;
  models: string;
  max_concurrency: number;
  configured: number;
  enabled: number;
  created_at: string;
  updated_at: string;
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
};

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

// api_key é lida apenas para derivar hasApiKey; o valor nunca vai para a resposta.
export function toProviderPublic(row: ProviderRow): ProviderPublic {
  return {
    id: row.id,
    name: row.name,
    source: row.source as ProviderSource,
    protocol: row.protocol as ProviderProtocol,
    kind: row.kind as ProviderKind,
    baseUrl: row.base_url ?? null,
    hasApiKey: Boolean(row.api_key),
    configured: Boolean(row.configured),
    models: parseJson<ProviderModel[]>(row.models),
    maxConcurrency: Number(row.max_concurrency),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toAgentConfig(row: AgentRow): AgentConfig {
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
    stateMessage: row.state_message ?? null,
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
  };
}
