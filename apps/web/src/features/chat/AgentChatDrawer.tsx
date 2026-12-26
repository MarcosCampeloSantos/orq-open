import { useEffect, useRef, useState } from "react";
import type { AgentConfig, ChatMessage, SubagentInfo } from "@orq-open/shared";
import { getJson, postJson } from "../../api";
import { useOrqStore } from "../../store/useOrqStore";
import { AgentConfigForm } from "../../components/AgentConfigForm";
import { AGENT_STATE_LABELS, AGENT_STATE_TONES } from "../../components/agentState";
import { Alert, Badge } from "../../components/ui";
import { AgentStatusBanner } from "./AgentStatusBanner";
import { ChatMessageBubble, ChatStreamingBubble, formatTokenCount } from "./ChatMessageBubble";
import { SubagentsPanel } from "./SubagentsPanel";

// Drawer de chat direto 2D por agente — ponto de comunicação E configuração do
// escritório (a aba Agentes foi removida; tudo vive aqui):
// - histórico persistido (GET /api/agents/:id/chat) + envio imediato (201
//   devolve a mensagem gravada: aparece na hora, dedup por id contra o histórico);
// - streaming ao vivo (chat.delta + chat.reasoning + chat.activity) — bolhas
//   em ChatMessageBubble.tsx; atividades detalhadas do turno no painel
//   recolhível (ChatActivityPanel, ao vivo e no histórico persistido);
// - badge de estado vivo do agente (agent.state via SSE);
// - banner de espera ao vivo (AgentStatusBanner: fila/dependência/aprovação/
//   subagentes — faixa destacada no header) + card de subagentes do turno
//   (SubagentsPanel acima do input; lista de GET /api/agents/:id/chat,
//   recarregada quando o agent.state indica mudança na espera 'subagent');
// - botão Parar (POST /api/agents/:id/abort): interrompe o turno em andamento
//   e cancela mensagens ainda na fila;
// - aviso quando o agente não tem provider/modelo (POST devolve 409);
// - modo Configurar (botão no header): AgentConfigForm — provider/modelo/
//   reasoning/enabled/memória (PATCH /api/agents/:id).
// Fase 2:
// - auto-scroll inteligente: só acompanha o fundo quando o usuário está perto
//   dele (~72 px); botão flutuante "Ir para o final" reativa o acompanhamento;
// - "Tentar novamente" em mensagem do usuário falhou/interrompida (reenvia o
//   conteúdo original, com lock contra clique duplo);
// - toggle de largura normal/largo no header, persistido em localStorage;
// - Markdown seguro nas respostas assistant (MarkdownContent).

// Merge histórico × mensagem otimista: a ordem do servidor manda; mensagens
// locais ainda ausentes do snapshot (POST 201 chegou antes de um loadHistory
// defasado) ficam no fim — dedup por id, nunca duplica.
function mergeMessages(server: ChatMessage[], local: ChatMessage[]): ChatMessage[] {
  if (local.length === 0) return server;
  const serverIds = new Set(server.map((m) => m.id));
  const extra = local.filter((m) => !serverIds.has(m.id));
  return extra.length > 0 ? [...server, ...extra] : server;
}

// Largura do drawer persistida (normal/largo) — mesma convenção de chave do
// OfficeTab ("orq-office-mode").
const WIDTH_STORAGE_KEY = "orq-chat-width";
// Auto-scroll: distância (px) do fundo que ainda conta como "perto do final".
const AT_BOTTOM_PX = 72;

export function AgentChatDrawer({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const snapshot = useOrqStore((s) => s.snapshot);
  const stream = useOrqStore((s) => s.chatStreams[agentId]);
  const doneSeq = useOrqStore((s) => s.chatDoneSeq[agentId] ?? 0);
  const resetChatStream = useOrqStore((s) => s.resetChatStream);
  const clearChatStream = useOrqStore((s) => s.clearChatStream);

  const agent = snapshot?.agents.find((candidate) => candidate.id === agentId) ?? null;

  const [mode, setMode] = useState<"chat" | "config">("chat");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [subagents, setSubagents] = useState<SubagentInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wide, setWide] = useState(() => {
    try {
      return localStorage.getItem(WIDTH_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [retryPending, setRetryPending] = useState(false);
  const [showJump, setShowJump] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Auto-scroll inteligente: o usuário está perto do fundo? (ref: eventos de
  // scroll não precisam re-renderizar; showJump é só o botão visível).
  const atBottomRef = useRef(true);
  const smoothScrollRef = useRef(false);
  const smoothTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      const result = await getJson<{
        messages: ChatMessage[];
        subagents?: SubagentInfo[];
      }>(`/api/agents/${agentId}/chat`);
      // Merge (não replace): um loadHistory defasado não apaga a mensagem
      // otimista recém-anexada pelo send().
      setMessages((current) => mergeMessages(result.messages, current));
      setSubagents(result.subagents ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    setMessages([]); // troca de agente: não mesclar mensagens do agente anterior
    setSubagents([]); // ... nem subagentes de um turno anterior
    atBottomRef.current = true; // ... e recomeça ancorado no fundo
    setShowJump(false);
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

  // Auto-scroll INTELIGENTE (Fase 2): só acompanha o fundo quando o usuário
  // está perto dele (~72 px). Rolando para cima, novos deltas/mensagens não
  // puxam a viewport; o botão "Ir para o final" volta a ativá-lo.
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, stream?.text, stream?.reasoning, stream?.running]);

  function handleScroll() {
    const el = scrollRef.current;
    if (!el) return;
    if (smoothScrollRef.current) {
      // Durante o scroll suave do botão: ignora eventos até chegar ao fundo.
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= 4) {
        smoothScrollRef.current = false;
      }
      return;
    }
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_PX;
    atBottomRef.current = near;
    setShowJump(!near);
  }

  function scrollToBottom(smooth = false) {
    const el = scrollRef.current;
    if (!el) return;
    atBottomRef.current = true;
    setShowJump(false);
    if (smooth) {
      smoothScrollRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      // Fallback: se o scroll suave for interrompido, libera o lock.
      if (smoothTimerRef.current !== null) clearTimeout(smoothTimerRef.current);
      smoothTimerRef.current = setTimeout(() => {
        smoothScrollRef.current = false;
      }, 600);
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }

  // Toggle de largura normal/largo (persistido); mantém o fundo ancorado se o
  // usuário estava nele (a mudança de largura refluxa o conteúdo).
  function toggleWidth() {
    const next = !wide;
    setWide(next);
    try {
      localStorage.setItem(WIDTH_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // storage indisponível: o toggle vale só para a sessão atual
    }
    if (atBottomRef.current) requestAnimationFrame(() => scrollToBottom());
  }

  // Subagentes ao vivo: o agent.state chega quando a contagem/mensagem da
  // espera 'subagent' muda (gatilho do servidor — o tracker parentID roda no
  // scheduler). Recarrega a rota de chat para renovar a lista recolhível —
  // inclusive ao SAIR da espera (limpa o card).
  const waitingKey = `${agent?.waitingReason ?? ""}::${agent?.stateMessage ?? ""}`;
  const lastWaitingKey = useRef(waitingKey);
  useEffect(() => {
    if (lastWaitingKey.current === waitingKey) return;
    const previous = lastWaitingKey.current;
    lastWaitingKey.current = waitingKey;
    if (waitingKey.startsWith("subagent::") || previous.startsWith("subagent::")) {
      void refreshSubagents();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingKey]);

  async function refreshSubagents() {
    try {
      const result = await getJson<{ messages: ChatMessage[]; subagents?: SubagentInfo[] }>(
        `/api/agents/${agentId}/chat`,
      );
      setSubagents(result.subagents ?? []);
      setMessages((current) => mergeMessages(result.messages, current));
    } catch {
      // card de subagentes é acompanhamento do turno: falha não trava o chat
    }
  }

  // Envio compartilhado (send + retry): o 201 já traz a mensagem persistida e
  // anexa IMEDIATAMENTE (dedup por id contra loadHistory) — o usuário vê a
  // própria mensagem sem esperar o chat.done.
  async function submit(content: string) {
    const result = await postJson<{ message: ChatMessage }>(`/api/agents/${agentId}/chat`, {
      content,
    });
    setMessages((current) =>
      current.some((m) => m.id === result.message.id) ? current : [...current, result.message],
    );
    resetChatStream(agentId);
  }

  async function send() {
    const content = input.trim();
    if (!content || sending || retryPending) return; // lock: um envio por vez
    setSending(true);
    setError(null);
    try {
      await submit(content);
      setInput(""); // só em sucesso: em falha o texto fica p/ retry manual
      scrollToBottom(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  // "Tentar novamente" (Fase 2): repete o conteúdo de uma mensagem do usuário
  // que falhou/foi interrompida. Lock contra clique duplo; a mensagem antiga
  // permanece no histórico (marcada como falhou) — sem duplicata silenciosa.
  async function retry(message: ChatMessage) {
    if (retryPending || sending || notRunnable) return;
    if (!message.content.trim()) return;
    setRetryPending(true);
    setError(null);
    try {
      await submit(message.content);
      scrollToBottom(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryPending(false);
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
  // Total acumulado do chat (soma dos tokens_total das mensagens assistant).
  const totalTokens = messages.reduce((sum, m) => sum + (m.tokensTotal ?? 0), 0);

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button
        type="button"
        aria-label="fechar chat"
        className="flex-1 bg-black/50"
        onClick={onClose}
      />
      <aside
        className={`flex h-full w-full flex-col border-l border-slate-700 bg-slate-900 shadow-2xl transition-[max-width] duration-200 ${
          wide ? "max-w-2xl" : "max-w-md"
        }`}
      >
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
              {/* Mensagem-base no subtítulo; durante espera o banner assume */}
              {agent?.stateMessage && !agent.waitingReason ? ` — ${agent.stateMessage}` : ""}
              {totalTokens > 0 ? ` · ${formatTokenCount(totalTokens)} tokens` : ""}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={toggleWidth}
              title={wide ? "voltar à largura normal" : "ampliar a largura do chat"}
              aria-label={wide ? "voltar à largura normal" : "ampliar a largura do chat"}
              className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
            >
              {wide ? "normal" : "largo"}
            </button>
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

        {/* Banner de espera ao vivo (fila/dependência/aprovação/subagentes) */}
        <AgentStatusBanner agent={agent} />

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

            {/* Histórico + streaming (área relativa: ancoragem do botão de
                "Ir para o final") */}
            <div className="relative flex-1">
              <div
                ref={scrollRef}
                onScroll={handleScroll}
                className="h-full space-y-3 overflow-y-auto px-4 py-3"
              >
                {loading && <p className="text-xs text-slate-500">carregando histórico…</p>}
                {!loading && messages.length === 0 && !running && (
                  <p className="text-xs text-slate-500">
                    Sem mensagens. Diga algo para {agent?.name ?? "o agente"} — a conversa fica
                    persistida.
                  </p>
                )}

                {messages.map((message) => (
                  <ChatMessageBubble
                    key={message.id}
                    message={message}
                    onRetry={retry}
                    retryBusy={retryPending || sending || notRunnable}
                  />
                ))}

                {/* Bolha de streaming (resposta em andamento + atividades ao vivo) */}
                {running && (
                  <ChatStreamingBubble
                    text={stream?.text ?? ""}
                    reasoning={stream?.reasoning ?? ""}
                    activities={stream?.activities ?? []}
                  />
                )}
              </div>
              {showJump && (
                <button
                  type="button"
                  onClick={() => scrollToBottom(true)}
                  className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-slate-600 bg-slate-800/95 px-3 py-1.5 text-[11px] text-slate-200 shadow-lg hover:bg-slate-700"
                >
                  ↓ Ir para o final
                </button>
              )}
            </div>

            {/* Erro + input */}
            {error && (
              <Alert tone="danger" className="mx-4 mb-2">
                {error}
              </Alert>
            )}
            <div className="border-t border-slate-800 p-3">
              {/* Card compacto: subagentes do turno atual (recolhível) */}
              <SubagentsPanel subagents={subagents} />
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
                    Parar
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
