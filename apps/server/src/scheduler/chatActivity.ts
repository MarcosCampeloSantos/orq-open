import type { ChatActivityItem } from "@orq-open/shared";
import type { SidecarSessionMessage } from "../opencode/OpencodeAdapter.js";
import { turnAssistants } from "./turnOutcome.js";

// Atividades detalhadas do turno de chat (Fase 1) — lógica pura (testada em
// chatActivity.test.ts).
//
// Fontes (formas confirmadas na sonda real do motor v2.6.7):
// - mensagens da sessão (GET /api/session/{id}/message): assistant traz partes
//   {type:"tool", id, name, executed, state:{status, input, content, error}};
// - frames SSE `.tool.` (session.tool.input.started/called/success/failed):
//   acompanhamento AO VIVO do mesmo ciclo de vida (upsert por id no store).
//
// Trava de tamanho: summary/output ≤ ~1.5 KB por atividade e ≤ 40 atividades
// por mensagem (excedente vira marcador "[truncado]"). Segredos (Bearer,
// api_key=, token=, password=, sk-..., AIza...) são REDIGIDOS na origem —
// nenhuma credencial atravessa para o SQLite/SSE/UI.

export const ACTIVITY_MAX_TEXT = 1_500; // ~1.5 KB por campo de texto
export const ACTIVITY_MAX_COUNT = 40; // teto de atividades por mensagem

const TRUNCATION_MARKER = "[truncado]";
// Id do marcador de contagem: nunca colide com ids reais do motor (prt_*).
const TRUNCATED_ID = "__truncado__";

// Formas conhecidas de segredo -> "[redigido]". key=value é case-insensitive.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [redigido]"],
  [/api[_-]?key\s*[=:]\s*\S+/gi, "api_key=[redigido]"],
  [/token\s*[=:]\s*\S+/gi, "token=[redigido]"],
  [/password\s*[=:]\s*\S+/gi, "password=[redigido]"],
  [/\bsk-[A-Za-z0-9\-_]{8,}/g, "sk-[redigido]"],
  [/\bAIza[A-Za-z0-9\-_]{10,}/g, "AIza[redigido]"],
  // Tokens do GitHub (contas conectadas): ghp_/gho_/ghu_/ghs_/ghr_/github_pat_.
  [/\bghp_[A-Za-z0-9\-_]{8,}/g, "ghp_[redigido]"],
  [/\bgho_[A-Za-z0-9\-_]{8,}/g, "gho_[redigido]"],
  [/\bghu_[A-Za-z0-9\-_]{8,}/g, "ghu_[redigido]"],
  [/\bghs_[A-Za-z0-9\-_]{8,}/g, "ghs_[redigido]"],
  [/\bghr_[A-Za-z0-9\-_]{8,}/g, "ghr_[redigido]"],
  [/\bgithub_pat_[A-Za-z0-9\-_]{8,}/g, "github_pat_[redigido]"],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

// Truncamento com marcador explícito (a UI mostra que há mais).
export function truncateText(text: string, max: number = ACTIVITY_MAX_TEXT): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…${TRUNCATION_MARKER}`;
}

// Normaliza uma atividade: redige segredos + trunca os campos de texto. TODO
// dado que sai do servidor (SSE chat.activity + SQLite activities_json) passa
// por aqui — nunca publicar/item persistir sem sanitize.
export function sanitizeActivity(item: {
  id: string;
  kind: "tool" | "subagent";
  name: string;
  status: "running" | "completed" | "error";
  summary?: string | null;
  output?: string | null;
}): ChatActivityItem {
  return {
    id: item.id,
    kind: item.kind,
    name: truncateText(item.name, 120),
    status: item.status,
    summary: item.summary != null ? truncateText(redactSecrets(item.summary)) : null,
    output: item.output != null ? truncateText(redactSecrets(item.output)) : null,
  };
}

// Teto de atividades por mensagem: mantém as primeiras N; o excedente vira um
// marcador visível (a UI nunca perde dados em silêncio).
export function capActivities(items: ChatActivityItem[]): ChatActivityItem[] {
  if (items.length <= ACTIVITY_MAX_COUNT) return items;
  const dropped = items.length - ACTIVITY_MAX_COUNT;
  return [
    ...items.slice(0, ACTIVITY_MAX_COUNT),
    {
      id: TRUNCATED_ID,
      kind: "tool",
      name: TRUNCATION_MARKER,
      status: "completed",
      summary: `${dropped} atividade(s) adicional(ns) não exibidas`,
      output: null,
    },
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Texto de um content[] de tool part: partes text viram texto, partes file
// viram "arquivo: <uri>". Sem partes -> null.
function toolContentToText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    if (entry.type === "text" && typeof entry.text === "string" && entry.text) {
      parts.push(entry.text);
    } else if (entry.type === "file" && typeof entry.uri === "string" && entry.uri) {
      parts.push(`arquivo: ${entry.uri}`);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

// Motivo de falha (Session.StructuredError {type, message}) + saída parcial.
function toolErrorToText(error: unknown, content: unknown): string | null {
  const parts: string[] = [];
  if (isRecord(error)) {
    const detail =
      (typeof error.message === "string" && error.message) ||
      (typeof error.type === "string" && error.type) ||
      "";
    if (detail) parts.push(`erro: ${detail}`);
  }
  const text = toolContentToText(content);
  if (text) parts.push(text);
  return parts.length > 0 ? parts.join("\n") : null;
}

// Resumo legível da chamada (ferramenta + argumento principal). Inputs
// confirmados na sonda v2.6.7: read{path,limit}; write{content,path};
// shell{command,timeout}; glob{pattern,path}; grep{pattern,path,limit};
// subagent{agent,description,prompt}. Ferramenta desconhecida: primeiro
// argumento string significativo entre os mais comuns.
export function summarizeToolInput(
  name: string,
  input?: Record<string, unknown>,
): string | null {
  if (!input) return name;
  const str = (key: string): string | null => {
    const value = input[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  };
  switch (name) {
    case "read": {
      const path = str("path");
      return path ? `ler ${path}` : "ler arquivo";
    }
    case "write": {
      const path = str("path");
      return path ? `escrever ${path}` : "escrever arquivo";
    }
    case "edit": {
      const path = str("path");
      return path ? `editar ${path}` : "editar arquivo";
    }
    case "shell":
    case "bash": {
      const command = str("command");
      return command ? `executar: ${command}` : "executar comando";
    }
    case "glob": {
      const pattern = str("pattern");
      return pattern ? `buscar ${pattern}` : "buscar arquivos";
    }
    case "grep": {
      const pattern = str("pattern");
      return pattern ? `procurar ${pattern}` : "procurar em arquivos";
    }
    case "subagent": {
      const agent = str("agent");
      const description = str("description");
      if (agent && description) return `delegar para ${agent}: ${description}`;
      if (agent) return `delegar para ${agent}`;
      return description ?? "delegar para subagente";
    }
    default: {
      for (const key of ["path", "command", "pattern", "query", "url", "description"]) {
        const value = str(key);
        if (value) return `${name} ${value}`;
      }
      return name;
    }
  }
}

// Ciclo de vida AO VIVO (frames `.tool.`): a partir do item atual (ou novo) e
// do frame, devolve o item atualizado — ou null quando o frame não altera a
// atividade (progress/durable/input.ended/frames sem id).
export function applyToolFrame(
  current: ChatActivityItem | undefined,
  frameType: string,
  data: Record<string, unknown>,
): ChatActivityItem | null {
  const id = typeof data.id === "string" && data.id.length > 0 ? data.id : null;
  if (!id) return null;
  const name = (typeof data.name === "string" && data.name) || current?.name || "?";
  const kind: "tool" | "subagent" = name === "subagent" ? "subagent" : "tool";
  let status = current?.status ?? "running";
  let summary = current?.summary ?? null;
  let output = current?.output ?? null;

  switch (frameType) {
    case "session.tool.input.started":
      status = "running";
      break;
    case "session.tool.called":
      summary = summarizeToolInput(name, isRecord(data.input) ? data.input : undefined);
      status = "running";
      break;
    case "session.tool.success": {
      status = "completed";
      const text = toolContentToText(data.content);
      if (text) output = text;
      break;
    }
    case "session.tool.failed": {
      status = "error";
      const text = toolErrorToText(data.error, data.content);
      if (text) output = text;
      break;
    }
    default:
      return null;
  }
  return sanitizeActivity({ id, kind, name, status, summary, output });
}

function mapStatus(status: unknown): "running" | "completed" | "error" {
  if (status === "completed") return "completed";
  if (status === "error") return "error";
  return "running"; // running/streaming/desconhecido: ainda em curso
}

// Atividades detalhadas do turno atual a partir das mensagens da sessão:
// partes tool das assistants POSTERIORES à última mensagem user (ordem
// cronológica — a API do motor devolve MAIS RECENTE PRIMEIRO). Mesma trava
// de applyToolFrame (redação + truncamento + teto).
export function extractTurnActivities(
  messages: SidecarSessionMessage[],
): ChatActivityItem[] {
  const ordered = [...messages].sort(
    (a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0),
  );
  const items: ChatActivityItem[] = [];
  for (const message of turnAssistants(ordered)) {
    for (const part of message.content ?? []) {
      if (!part || part.type !== "tool") continue;
      const id = typeof part.id === "string" && part.id.length > 0 ? part.id : null;
      if (!id) continue;
      const name = typeof part.name === "string" && part.name ? part.name : "?";
      const state = part.state;
      const output =
        toolErrorToText(state?.error, state?.content) ?? toolContentToText(state?.content);
      items.push(
        sanitizeActivity({
          id,
          kind: name === "subagent" ? "subagent" : "tool",
          name,
          status: mapStatus(state?.status),
          summary: summarizeToolInput(
            name,
            isRecord(state?.input) ? state?.input : undefined,
          ),
          output,
        }),
      );
    }
  }
  return capActivities(items);
}
