import { useEffect, useRef, useState } from "react";
import {
  ChevronsDown,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  Send,
  Settings,
  Square,
  X,
} from "lucide-react";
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
//   em ChatMessageBubble.tsx; desde a Fase 4 o streaming mostra UMA linha
//   discreta de status (reticências + mini frase de reasoningPreview.ts, com
//   peek inline opcional) em vez do bloco de pensamento/atividades por padrão;
//   atividades detalhadas do turno ficam no painel recolhível (ChatActivityPanel)
//   acessado pelo menu ⋯ (MessageActionsMenu) ou pelo peek da linha ao vivo;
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
// Fase 3:
// - barra de uso de contexto no header (tokensInput + tokensCacheRead do
//   último turno da sessão atual vs limite do modelo — GET /api/agents/:id/chat
//   devolve `context`; destaque âmbar ~75% e rose ~90%; omitida sem limite
//   cadastrado);
// - botão "Nova sessão" (POST /api/agents/:id/new-session): histórico
//   preservado + divisor "— Nova sessão —" + barra zerada;
// - divisores de sessão/compactação: mensagens role 'system' renderizam como
//   régua centralizada, nunca bolha;
// - gate de aprovação direto no banner (AgentStatusBanner: Aprovar/Rejeitar).
// Fase 4 (UX arejado, 2026-12-26):
// - mais respiro: space-y-5 entre mensagens, bolhas px-4 py-3 (text-sm),
//   header/composer com padding maior e Markdown com leading-respiro — o
//   input continua SEMPRE visível na viewport (fix 30e6e69 intacto: min-h-0
//   no wrapper da lista, scroll só na lista de mensagens, botões de ícone);
// - rodapé de metadados das bolhas discreto e arejado (gap-x-3 gap-y-1);
// - pensamento/atividades não ocupam mais espaço por padrão: menu ⋯
//   (MessageActionsMenu.tsx) abre peek inline controlado por useState;
// - linha de status ao vivo única durante a geração (reasoningPreview.ts).

// Merge histórico × mensagem otimista: a ordem do servidor manda; mensagens
// locais ainda ausentes do snapshot (POST 201 chegou antes de um loadHistory
// defasado) ficam no fim — dedup por id, nunca duplica.
function mergeMessages(server: ChatMessage[], local: ChatMessage[]): ChatMessage[] {
  if (local.length === 0) return server;
  const serverIds = new Set(server.map((m) => m.id));
  const extra = local.filter((m) => !serverIds.has(m.id));
  return extra.length > 0 ? [...server, ...extra] : server;
}

// Uso de contexto da barra do header (Fase 3): tokens usados na sessão atual
// vs limite do modelo. O servidor calcula (services/contextUsage.ts); null
// quando o agente não tem limite cadastrado — a barra é omitida.
type ContextUsage = { usedTokens: number; limit: number | null };

// Formato da barra: "42k / 131k" (k inteiro — o formatTokenCount das bolhas
// usa 1 decimal, que deixaria "131.1k" onde se espera "131k").
function formatContextTokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

// Divisor de sessão/compactação (mensagens role 'system'): régua centralizada
// com o texto do servidor ("— Nova sessão —" / "— Contexto compactado —").
function ChatSessionDivider({ content }: { content: string }) {
  return (
    <div className="flex items-center gap-3 py-1" role="separator">
      <div className="h-px flex-1 bg-slate-800" aria-hidden />
      <span className="shrink-0 text-[10px] uppercase tracking-wider text-slate-500">
        {content}
      </span>
      <div className="h-px flex-1 bg-slate-800" aria-hidden />
    </div>
  );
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
  // Fase 3: uso de contexto da barra (GET devolve `context`; null até a
  // primeira carga ou sem limite cadastrado) + lock do botão "Nova sessão".
  const [context, setContext] = useState<ContextUsage | null>(null);
  const [newSessionPending, setNewSessionPending] = useState(false);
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
        context?: ContextUsage;
      }>(`/api/agents/${agentId}/chat`);
      // Merge (não replace): um loadHistory defasado não apaga a mensagem
      // otimista recém-anexada pelo send().
      setMessages((current) => mergeMessages(result.messages, current));
      setSubagents(result.subagents ?? []);
      // Fase 3: a barra acompanha o histórico (chat.done recarrega e o
      // turno novo reporta os tokens reais da sessão atual).
      setContext(result.context ?? null);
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
    setContext(null); // ... nem a barra de contexto do agente anterior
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
      const result = await getJson<{
        messages: ChatMessage[];
        subagents?: SubagentInfo[];
        context?: ContextUsage;
      }>(`/api/agents/${agentId}/chat`);
      setSubagents(result.subagents ?? []);
      setMessages((current) => mergeMessages(result.messages, current));
      if (result.context) setContext(result.context);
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

  // Nova sessão (Fase 3): o servidor preserva o histórico, grava o divisor
  // "— Nova sessão —" e rotaciona a sessão ativa do agente — o próximo turno
  // cria sessão limpa no motor. O marcador volta no corpo: anexa na hora
  // (dedup por id) e zera a barra; o chat.done que o scheduler publica
  // re-sincroniza tudo de qualquer drawer aberto. 409 (turno em andamento /
  // fila) vira erro visível — cancele antes com Parar.
  async function handleNewSession() {
    if (newSessionPending) return;
    setNewSessionPending(true);
    setError(null);
    try {
      const result = await postJson<{
        ok: boolean;
        message: ChatMessage;
        context: ContextUsage;
      }>(`/api/agents/${agentId}/new-session`);
      setMessages((current) =>
        current.some((m) => m.id === result.message.id)
          ? current
          : [...current, result.message],
      );
      setContext(result.context);
      resetChatStream(agentId);
      scrollToBottom(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setNewSessionPending(false);
    }
  }

  const state = agent?.state ?? "idle";
  const running = stream?.running ?? false;
  // Total acumulado do chat (soma dos tokens_total das mensagens assistant).
  const totalTokens = messages.reduce((sum, m) => sum + (m.tokensTotal ?? 0), 0);
  // Percentual da barra de contexto (pode passar de 100: o render limita).
  const contextPct = context?.limit ? (context.usedTokens / context.limit) * 100 : 0;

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
        <div className="border-b border-slate-800 px-5 py-4">
          <div className="flex items-center justify-between gap-2">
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
                onClick={() => void handleNewSession()}
                disabled={newSessionPending || running || notRunnable}
                title="nova sessão de chat — o histórico fica preservado e a conversa recomeça do zero"
                aria-label="Nova sessão"
                className="rounded-md border border-slate-700 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-50"
              >
                {newSessionPending ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden />
                )}
              </button>
              <button
                type="button"
                onClick={toggleWidth}
                title={wide ? "voltar à largura normal" : "ampliar a largura do chat"}
                aria-label={wide ? "voltar à largura normal" : "ampliar a largura do chat"}
                className="rounded-md border border-slate-700 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                {wide ? (
                  <Minimize2 className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" aria-hidden />
                )}
              </button>
              {agent && (
                <button
                  type="button"
                  onClick={() => setMode(mode === "chat" ? "config" : "chat")}
                  title={mode === "chat" ? "configurar o agente" : "voltar ao chat"}
                  aria-label={mode === "chat" ? "configurar o agente" : "voltar ao chat"}
                  className="rounded-md border border-slate-700 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                >
                  {mode === "chat" ? (
                    <Settings className="h-3.5 w-3.5" aria-hidden />
                  ) : (
                    <MessageSquare className="h-3.5 w-3.5" aria-hidden />
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                title="fechar"
                aria-label="fechar"
                className="rounded-md border border-slate-700 px-2 py-1.5 text-xs text-slate-400 hover:bg-slate-800"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          </div>
          {/* Barra de uso de contexto (Fase 3): tokens da sessão atual vs
              limite do modelo. Omitida sem limite cadastrado; destaque âmbar
              a partir de ~75% e rose a partir de ~90%. */}
          {context?.limit ? (
            <div
              className="mt-2.5 flex items-center gap-2"
              title={`contexto da sessão atual: ${formatContextTokens(context.usedTokens)} de ${formatContextTokens(context.limit)} tokens`}
            >
              <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full transition-[width] ${
                    contextPct >= 90 ? "bg-rose-400" : contextPct >= 75 ? "bg-amber-400" : "bg-indigo-400"
                  }`}
                  style={{ width: `${Math.min(100, contextPct)}%` }}
                />
              </div>
              <span className="shrink-0 text-[10px] tabular-nums text-slate-500">
                {formatContextTokens(context.usedTokens)} / {formatContextTokens(context.limit)}
              </span>
            </div>
          ) : null}
        </div>

        {/* Banner de espera ao vivo (fila/dependência/aprovação/subagentes).
            key=agentId: estado interno (gate em edição) não vaza entre agentes. */}
        <AgentStatusBanner key={agentId} agent={agent} />

        {mode === "config" && agent ? (
          /* Modo Configurar: editor do agente (ex-aba Agentes) */
          <div className="flex-1 overflow-y-auto px-5 py-4">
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
              <div className="px-5 pt-4">
                <Alert tone="warning">
                  {notRunnableReason} — abra Configurar para habilitar o chat.
                </Alert>
              </div>
            )}

            {/* Histórico + streaming (área relativa: ancoragem do botão de
                "Ir para o final"). min-h-0 É OBRIGATÓRIO: sem ele o flex item
                não encolhe abaixo do conteúdo (min-height:auto) e o input —
                irmão seguinte — é empurrado para fora da viewport quando o
                histórico cresce; com ele o scroll interno (h-full
                overflow-y-auto) rola e o input fica ancorado embaixo. */}
            <div className="relative flex-1 min-h-0">
              <div
                ref={scrollRef}
                onScroll={handleScroll}
                className="h-full space-y-5 overflow-y-auto px-5 py-4"
              >
                {loading && <p className="text-xs text-slate-500">carregando histórico…</p>}
                {!loading && messages.length === 0 && !running && (
                  <p className="text-xs text-slate-500">
                    Sem mensagens. Diga algo para {agent?.name ?? "o agente"} — a conversa fica
                    persistida.
                  </p>
                )}

                {/* role 'system' = divisor de sessão/compactação (régua
                    centralizada, nunca bolha); demais vão para a bolha. */}
                {messages.map((message) =>
                  message.role === "system" ? (
                    <ChatSessionDivider key={message.id} content={message.content} />
                  ) : (
                    <ChatMessageBubble
                      key={message.id}
                      message={message}
                      onRetry={retry}
                      retryBusy={retryPending || sending || notRunnable}
                    />
                  ),
                )}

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
                  title="Ir para o final"
                  aria-label="Ir para o final"
                  className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-slate-600 bg-slate-800/95 p-2 text-slate-200 shadow-lg hover:bg-slate-700"
                >
                  <ChevronsDown className="h-4 w-4" aria-hidden />
                </button>
              )}
            </div>

            {/* Erro + input */}
            {error && (
              <Alert tone="danger" className="mx-5 mb-3">
                {error}
              </Alert>
            )}
            <div className="border-t border-slate-800 p-4">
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
                  className="flex-1 resize-none rounded-md border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 disabled:opacity-50"
                />
                {running ? (
                  <button
                    type="button"
                    onClick={abort}
                    title="parar o turno em andamento"
                    aria-label="Parar"
                    className="rounded-md border border-rose-400/25 bg-rose-400/10 px-3.5 py-2.5 text-rose-300/90 hover:bg-rose-400/15"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={send}
                    disabled={sending || notRunnable || input.trim() === ""}
                    title="enviar mensagem"
                    aria-label="Enviar"
                    className="rounded-md bg-indigo-500 px-3.5 py-2.5 text-white hover:bg-indigo-400 disabled:opacity-50"
                  >
                    {sending ? (
                      <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
                    ) : (
                      <Send className="h-4 w-4" aria-hidden />
                    )}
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
