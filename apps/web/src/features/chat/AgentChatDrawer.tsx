import { useEffect, useRef, useState } from "react";
import type { AgentConfig, ChatMessage } from "@orq-open/shared";
import { getJson, postJson } from "../../api";
import { useOrqStore } from "../../store/useOrqStore";
import { AgentConfigForm } from "../../components/AgentConfigForm";
import { AGENT_STATE_LABELS, AGENT_STATE_TONES } from "../../components/agentState";
import { Alert, Badge } from "../../components/ui";

// Drawer de chat direto 2D por agente — ponto de comunicação E configuração do
// escritório (a aba Agentes foi removida; tudo vive aqui):
// - histórico persistido (GET /api/agents/:id/chat);
// - streaming ao vivo (chat.delta) + resumo de tool calls (chat.tool);
// - badge de estado vivo do agente (agent.state via SSE);
// - botão Abortar (POST /api/agents/:id/abort);
// - aviso quando o agente não tem provider/modelo (POST devolve 409);
// - modo Configurar (botão no header): AgentConfigForm — provider/modelo/
//   reasoning/enabled/memória (PATCH /api/agents/:id).

const MESSAGE_STATUS_LABELS: Record<string, string> = {
  pending: "enviada",
  answered: "respondida",
  failed: "falhou",
  interrupted: "interrompida",
  done: "ok",
};

export function AgentChatDrawer({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const snapshot = useOrqStore((s) => s.snapshot);
  const stream = useOrqStore((s) => s.chatStreams[agentId]);
  const doneSeq = useOrqStore((s) => s.chatDoneSeq[agentId] ?? 0);
  const resetChatStream = useOrqStore((s) => s.resetChatStream);
  const clearChatStream = useOrqStore((s) => s.clearChatStream);

  const agent = snapshot?.agents.find((candidate) => candidate.id === agentId) ?? null;

  const [mode, setMode] = useState<"chat" | "config">("chat");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Agente sem provider/modelo (ou desabilitado): aviso + input bloqueado.
  const provider = agent?.providerId
    ? snapshot?.providers.find((candidate) => candidate.id === agent.providerId)
    : undefined;
  const notRunnable =
    !agent ||
    !agent.enabled ||
    !agent.providerId ||
    !agent.modelId ||
    (provider ? !provider.enabled : false);
  const notRunnableReason = !agent
    ? "agente não encontrado"
    : !agent.enabled
      ? "agente desabilitado"
      : !agent.providerId
        ? "sem provider configurado"
        : !agent.modelId
          ? "sem modelo configurado"
          : provider && !provider.enabled
            ? `provider '${provider.name}' desabilitado`
            : null;

  async function loadHistory() {
    try {
      const result = await getJson<{ messages: ChatMessage[] }>(`/api/agents/${agentId}/chat`);
      setMessages(result.messages);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  // chat.done increments the seq: recarrega o histórico persistido (a resposta
  // assistant já foi gravada no servidor) e limpa o buffer de streaming.
  const lastSeq = useRef(doneSeq);
  useEffect(() => {
    if (doneSeq === lastSeq.current) return;
    lastSeq.current = doneSeq;
    void loadHistory().then(() => clearChatStream(agentId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneSeq]);

  // Auto-scroll no fundo quando chegam mensagens/deltas.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, stream?.text, stream?.running]);

  async function send() {
    const content = input.trim();
    if (!content || sending) return;
    setSending(true);
    setError(null);
    try {
      await postJson(`/api/agents/${agentId}/chat`, { content });
      resetChatStream(agentId);
      setInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function abort() {
    setError(null);
    try {
      await postJson(`/api/agents/${agentId}/abort`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const state = agent?.state ?? "idle";
  const running = stream?.running ?? false;

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label="fechar chat"
        className="flex-1 bg-black/50"
        onClick={onClose}
      />
      <aside className="flex h-full w-full max-w-md flex-col border-l border-slate-700 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-sm font-semibold">{agent?.name ?? agentId}</h3>
              <Badge tone={AGENT_STATE_TONES[state] ?? "neutral"} dot>
                {AGENT_STATE_LABELS[state] ?? state}
              </Badge>
            </div>
            <p className="truncate text-[11px] text-slate-500">
              {agent?.roleTitle ?? ""}
              {agent?.stateMessage ? ` — ${agent.stateMessage}` : ""}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {agent && (
              <button
                type="button"
                onClick={() => setMode(mode === "chat" ? "config" : "chat")}
                className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
              >
                {mode === "chat" ? "Configurar" : "Chat"}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-400 hover:bg-slate-800"
            >
              fechar
            </button>
          </div>
        </div>

        {mode === "config" && agent ? (
          /* Modo Configurar: editor do agente (ex-aba Agentes) */
          <div className="flex-1 overflow-y-auto px-4 py-3">
            <AgentConfigForm
              key={agent.id}
              agent={agent}
              providers={snapshot?.providers ?? []}
              onSaved={() => setMode("chat")}
            />
          </div>
        ) : (
          <>
            {/* Aviso sem provider */}
            {notRunnable && notRunnableReason && (
              <div className="px-4 pt-3">
                <Alert tone="warning">
                  {notRunnableReason} — abra Configurar para habilitar o chat.
                </Alert>
              </div>
            )}

            {/* Histórico + streaming */}
            <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
              {loading && <p className="text-xs text-slate-500">carregando histórico…</p>}
              {!loading && messages.length === 0 && !running && (
                <p className="text-xs text-slate-500">
                  Sem mensagens. Diga algo para {agent?.name ?? "o agente"} — a conversa fica
                  persistida.
                </p>
              )}

              {messages.map((message) => (
                <div
                  key={message.id}
                  className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[85%] rounded-xl px-3 py-2 text-xs ${
                      message.role === "user"
                        ? "bg-indigo-500/20 text-indigo-100"
                        : "bg-slate-800 text-slate-200"
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words">{message.content}</p>
                    <p className="mt-1 text-[10px] text-slate-500">
                      {MESSAGE_STATUS_LABELS[message.status] ?? message.status} ·{" "}
                      {new Date(message.createdAt).toLocaleTimeString()}
                    </p>
                  </div>
                </div>
              ))}

              {/* Bolha de streaming (resposta em andamento) */}
              {running && (
                <div className="flex justify-start">
                  <div className="max-w-[85%] rounded-xl bg-slate-800 px-3 py-2 text-xs text-slate-200">
                    <p className="whitespace-pre-wrap break-words">{stream?.text ?? ""}</p>
                    {!stream?.text && (
                      <p className="animate-pulse text-slate-500">pensando…</p>
                    )}
                    {(stream?.tools.length ?? 0) > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1 border-t border-slate-700 pt-2">
                        {stream!.tools.map((call, index) => (
                          <Badge
                            key={`${call.tool}-${index}`}
                            tone={call.phase === "failed" ? "danger" : call.phase === "success" ? "success" : "neutral"}
                            className="px-1.5"
                          >
                            {call.tool} · {call.phase}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Erro + input */}
            {error && (
              <Alert tone="danger" className="mx-4 mb-2">
                {error}
              </Alert>
            )}
            <div className="border-t border-slate-800 p-3">
              <div className="flex items-end gap-2">
                <textarea
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={2}
                  disabled={notRunnable}
                  placeholder={
                    notRunnable ? "agente indisponível" : "mensagem (Enter envia, Shift+Enter quebra linha)"
                  }
                  className="flex-1 resize-none rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 disabled:opacity-50"
                />
                {running ? (
                  <button
                    type="button"
                    onClick={abort}
                    className="rounded-md border border-rose-400/25 bg-rose-400/10 px-3 py-2 text-xs font-semibold text-rose-300/90 hover:bg-rose-400/15"
                  >
                    Abortar
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={send}
                    disabled={sending || notRunnable || input.trim() === ""}
                    className="rounded-md bg-indigo-500 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
                  >
                    {sending ? "…" : "Enviar"}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}