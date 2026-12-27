import { useEffect, useRef, useState } from "react";
import {
  ChevronsDown,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  Settings,
  X,
} from "lucide-react";
import type {
  AgentConfig,
  ApprovalRequest,
  ChatActivityItem,
  ChatMessage,
  PermissionRequest,
  QuestionForm,
  SubagentInfo,
} from "@orq-open/shared";
import { getJson, postJson } from "../../api";
import { useOrqStore } from "../../store/useOrqStore";
import { AgentConfigForm } from "../../components/AgentConfigForm";
import { AGENT_STATE_LABELS, AGENT_STATE_TONES } from "../../components/agentState";
import { Alert, Badge } from "../../components/ui";
import { AgentStatusBanner } from "./AgentStatusBanner";
import { ChatComposer } from "./ChatComposer";
import { InteractionCards } from "./InteractionCards";
import { ChatMessageBubble, ChatStreamingBubble, formatTokenCount } from "./ChatMessageBubble";
import { EmptyState } from "./EmptyState";
import { SubagentsPanel } from "./SubagentsPanel";
import { usePrefersReducedMotion, useSmoothStream } from "./useSmoothStream";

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
// Fase 5 (polimento final, 2026-12-26):
// - escrita suave do streaming (useSmoothStream.ts): reveal contínuo ~60 fps
//   com velocidade adaptativa; no chat.done drena o restante (~200 ms) antes
//   da mensagem persistida assumir (a "cauda" fica no lugar dela — sem
//   flicker/salto); Parar (abortedRef) e prefers-reduced-motion cortam na
//   hora; Markdown do texto revelado é parseado com throttle (~100 ms,
//   MarkdownContent.tsx) — a aba nunca re-parseia a 60 fps;
// - cards de largura fixa (ChatMessageBubble): assistente w-full, usuário
//   compacto; expandir Ver raciocínio/Ver ações só cresce em altura (painel
//   chat-collapse grid 0fr->1fr, sem teto/scroll interno);
// - composer integrado (ChatComposer.tsx): caixa única rounded-2xl com
//   textarea auto-resize + botão circular Enviar/Parar dentro, no canto
//   inferior direito;
// - animações (index.css): abertura/fechamento do drawer (fade no backdrop +
//   slide horizontal), fade+scale no menu ⋯, fade+translateY na entrada de
//   mensagens, fade na mini frase ao vivo + reticências animadas; TODAS
//   desligadas em prefers-reduced-motion (regra guarda-chuva + hook);
// - Esc em camadas: menu ⋯ aberto -> fecha só o menu (capture +
//   stopImmediatePropagation em MessageActionsMenu); senão fecha o drawer;
// - barra de contexto virou linha fina (2 px) colada na borda inferior do
//   header + número compacto "42k / 131k" com tooltip na linha do título;
// - estado vazio acolhedor (EmptyState.tsx): nome/cargo do agente + 3 chips
//   que apenas preenchem o input.
// Fase 2B (rastros visíveis, 2026-12-27 — estilo opencode no terminal):
// - raciocínio/ações SEMPRE visíveis: ao vivo, a bolha de streaming mostra a
//   linha de status + bloco de raciocínio aberto em streaming + painel de
//   atividades ao vivo (sem clique); no histórico, cada mensagem do
//   assistente traz os blocos de rastro abertos por padrão (quando existirem)
//   com controle discreto de recolher/expandir (ChatMessageBubble.tsx);
// - a cauda do chat.done captura reasoning/atividades (o clearChatStream do
//   done não apaga os rastros da bolha antes da mensagem persistida assumir);
// - o auto-scroll inteligente também acompanha o crescimento das atividades.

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
  const syncAgentInteractions = useOrqStore((s) => s.syncAgentInteractions);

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
  // Fase 5 — animação de abertura/fechamento do drawer: `entered` dispara o
  // slide/fade no primeiro frame montado; `closing` inverte a transição e o
  // timer chama o onClose real só depois dela (reduced motion: fecha na hora).
  const [entered, setEntered] = useState(false);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  // Fase 5 — cauda do streaming: texto final capturado no chat.done; a bolha
  // fica montada por mais ~200 ms drenando o reveal (useSmoothStream) no
  // MESMO lugar da mensagem persistida (que fica suprimida nesse ínterim) —
  // a troca não pisca nem salta. `cut`: Parar pediu interrupção -> mostra
  // tudo na hora, sem dreno animado. A cauda só sai quando o dreno CONCLUI E o
  // loadHistory do done JÁ CHEGOU (tailDrainedRef + historyReadyRef): senão a
  // resposta some até o reload resolver. Fase 2B: a cauda também captura
  // reasoning/atividades — o clearChatStream do done zera o buffer e os
  // rastros sumiriam da bolha antes da mensagem persistida assumir (flicker).
  const [tail, setTail] = useState<{
    text: string;
    reasoning: string;
    activities: ChatActivityItem[];
    cut: boolean;
  } | null>(null);
  const abortedRef = useRef(false);
  const tailDrainedRef = useRef(false);
  const historyReadyRef = useRef(true);
  const [prevDoneSeq, setPrevDoneSeq] = useState(doneSeq);
  // Contagem de mensagens no instante do done: a supressão da última
  // assistant só vale quando o loadHistory trouxer mensagem NOVA (evita
  // esconder a última resposta da sessão anterior enquanto o reload pende).
  const doneBaselineRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Fase 5 — sync do chat.done DURANTE o render (padrão "adjusting state when
  // props change" do React): captura o texto final da cauda ANTES do commit —
  // num effect, a bolha de streaming desmontaria por um frame (running=false)
  // e remontaria com a cauda -> flicker. O setState aqui faz o React
  // re-renderizar na hora, sem paint no meio.
  if (doneSeq !== prevDoneSeq) {
    setPrevDoneSeq(doneSeq);
    const finalText = stream?.text ?? "";
    doneBaselineRef.current = messages.length;
    tailDrainedRef.current = false;
    historyReadyRef.current = false;
    setTail(
      finalText
        ? {
            text: finalText,
            reasoning: stream?.reasoning ?? "",
            activities: stream?.activities ?? [],
            cut: abortedRef.current,
          }
        : null,
    );
    abortedRef.current = false;
  }

  // Derivados do turno/stream (os efeitos e o JSX abaixo dependem deles).
  const state = agent?.state ?? "idle";
  const running = stream?.running ?? false;
  // Total acumulado do chat (soma dos tokens_total das mensagens assistant).
  const totalTokens = messages.reduce((sum, m) => sum + (m.tokensTotal ?? 0), 0);
  // Fallback da barra de contexto: o servidor só reporta limite registrado
  // (override manual em model_limits ou config isolada — esta última cobre
  // apenas providers custom). Providers builtin (google/opencode/opencode-go)
  // não existem na config isolada: o limite real vem do catálogo do motor
  // (contextLimit — o mesmo número da aba Providers). Limite do servidor
  // sempre vence ("manual vence"); sem nenhum dos dois, a barra fica omitida.
  const catalogProvider = agent?.providerId
    ? (snapshot?.providers.find((candidate) => candidate.id === agent.providerId) ?? null)
    : null;
  const catalogContextLimit =
    catalogProvider && agent?.modelId
      ? (catalogProvider.models.find((model) => model.id === agent.modelId)?.contextLimit ?? null)
      : null;
  const effectiveContextLimit = context ? (context.limit ?? catalogContextLimit) : null;
  const contextUsage =
    context && effectiveContextLimit !== null
      ? { usedTokens: context.usedTokens, limit: effectiveContextLimit }
      : null;
  // Percentual da barra de contexto (pode passar de 100: o render limita).
  const contextPct = contextUsage ? (contextUsage.usedTokens / contextUsage.limit) * 100 : 0;

  // Fase 5 — escrita suave (useSmoothStream): o alvo é o texto bruto do
  // stream no turno ativo (perseguição ~60 fps) ou a cauda capturada no
  // chat.done (dreno ~200 ms). Parar (cut) e prefers-reduced-motion cortam
  // na hora. O reveal alimenta a bolha de streaming E o auto-scroll
  // inteligente (a viewport segue a digitação, não o backlog bruto).
  const tailVisible = tail !== null && !running;
  const revealTarget = tailVisible ? tail.text : (stream?.text ?? "");
  const revealedText = useSmoothStream(revealTarget, {
    active: running,
    cut: tail?.cut ?? false,
    onDrained: handleDrained,
  });

  // Fase 5 — cauda × histórico: com a bolha de cauda montada, a última
  // assistant persistida fica SUPRIMIDA — e só quando o reload do done já a
  // trouxe (mensagens.length > baseline no instante do done). A troca
  // streaming -> persistida acontece no MESMO lugar: sem flicker/duplicata.
  const lastMessage = messages[messages.length - 1];
  const suppressLastAssistant =
    tailVisible &&
    messages.length > doneBaselineRef.current &&
    lastMessage?.role === "assistant";
  const visibleMessages = suppressLastAssistant ? messages.slice(0, -1) : messages;

  // Dreno concluído: marca e só desmonta a cauda se o histórico já chegou.
  function handleDrained() {
    tailDrainedRef.current = true;
    tryDropTail();
  }

  function tryDropTail() {
    if (tailDrainedRef.current && historyReadyRef.current) setTail(null);
  }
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
        pendingPermissions?: PermissionRequest[];
        pendingForms?: QuestionForm[];
        pendingApprovals?: ApprovalRequest[];
      }>(`/api/agents/${agentId}/chat`);
      // Merge (não replace): um loadHistory defasado não apaga a mensagem
      // otimista recém-anexada pelo send().
      setMessages((current) => mergeMessages(result.messages, current));
      setSubagents(result.subagents ?? []);
      // Interações ao vivo do agente (permissões/perguntas/aprovações): a rota
      // é a fonte mais fresca do agente aberto — o badge do Escritório e os
      // cards ficam sincronizados já na abertura do chat (eventos SSE mantêm
      // depois).
      syncAgentInteractions(
        agentId,
        result.pendingPermissions ?? [],
        result.pendingForms ?? [],
        result.pendingApprovals ?? [],
      );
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
    setTail(null); // Fase 5: cauda de streaming não migra entre agentes
    abortedRef.current = false;
    tailDrainedRef.current = false;
    historyReadyRef.current = true;
    void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  // chat.done increments the seq: recarrega o histórico persistido (a resposta
  // assistant já foi gravada no servidor) e limpa o buffer de streaming.
  // Fase 5: o loadHistory também libera a cauda do dreno (historyReadyRef) —
  // a bolha de cauda só desmonta com dreno concluído E histórico em mãos.
  const lastSeq = useRef(doneSeq);
  useEffect(() => {
    if (doneSeq === lastSeq.current) return;
    lastSeq.current = doneSeq;
    void loadHistory().then(() => {
      historyReadyRef.current = true;
      tryDropTail();
      clearChatStream(agentId);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneSeq]);

  // Auto-scroll INTELIGENTE (Fase 2): só acompanha o fundo quando o usuário
  // está perto dele (~72 px). Rolando para cima, novos deltas/mensagens não
  // puxam a viewport; o botão "Ir para o final" volta a ativá-lo.
  // Fase 2B: os rastros abertos crescem mais (reasoning em streaming +
  // atividades chegando) — a viewport acompanha os dois também.
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom();
    // Fase 5: a viewport segue o texto REVELADO (useSmoothStream ~60 fps),
    // não o backlog bruto do stream — senão rolaria para um fundo que ainda
    // não foi pintado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, revealedText, stream?.reasoning, stream?.activities, stream?.running]);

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

  // Fase 5 — abrir/fechar com animação: o primeiro par de frames monta o
  // estado inicial (drawer fora da viewport, opacidade 0) e `entered`
  // dispara a transição de entrada (fade no backdrop + slide horizontal).
  // Fechar inverte (`closing`) e o timer chama o onClose real só depois da
  // transição; prefers-reduced-motion fecha na hora (a regra guarda-chuva do
  // index.css também zera as transições).
  useEffect(() => {
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      if (inner !== 0) cancelAnimationFrame(inner);
    };
  }, []);

  function requestClose() {
    if (closingRef.current) return; // já fechando: ignora cliques repetidos
    closingRef.current = true;
    if (reducedMotion) {
      onClose();
      return;
    }
    setClosing(true);
    closeTimerRef.current = setTimeout(() => onClose(), 200);
  }

  // Esc em CAMADAS: o menu ⋯ (MessageActionsMenu) tem listener em CAPTURE
  // com stopImmediatePropagation — com o menu aberto o evento para nele (só o
  // menu fecha). Este listener é da fase de bolha: só o recebe com o menu
  // fechado -> fecha o drawer.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") requestClose();
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, reducedMotion]);

  // Unmount: cancela o timer de fechamento pendente.
  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    },
    [],
  );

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
    // Fase 5: turno novo descarta a cauda pendente do turno anterior — sem
    // isso a bolha velha voltaria a aparecer entre o envio e o primeiro delta.
    setTail(null);
    tailDrainedRef.current = false;
    historyReadyRef.current = true;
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
    // Fase 5: marca o corte ANTES do POST — o chat.done que segue captura
    // cut=true e revela o texto restante na hora (sem dreno animado).
    abortedRef.current = true;
    setError(null);
    try {
      await postJson(`/api/agents/${agentId}/abort`);
    } catch (err) {
      abortedRef.current = false; // abort falhou: o turno segue, sem corte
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

  // Fase 5: shown controla a transição de entrada/saída do drawer + backdrop.
  const shown = entered && !closing;

  return (
    // overflow-hidden no container fixo: durante o slide de entrada o drawer
    // sai da viewport pela direita sem provocar scroll horizontal no body.
    <div className="fixed inset-0 z-40 flex justify-end overflow-hidden">
      <button
        type="button"
        aria-label="fechar chat"
        className={`flex-1 bg-black/50 transition-opacity duration-200 ${
          shown ? "opacity-100" : "opacity-0"
        }`}
        onClick={requestClose}
      />
      <aside
        className={`flex h-full w-full flex-col border-l border-slate-700 bg-slate-900 shadow-2xl transition-[max-width,transform,opacity] duration-200 ease-out ${
          wide ? "max-w-2xl" : "max-w-md"
        } ${shown ? "translate-x-0 opacity-100" : "translate-x-full opacity-0"}`}
      >
        {/* Header */}
        <div className="relative border-b border-slate-800 px-5 py-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="truncate text-sm font-semibold">{agent?.name ?? agentId}</h3>
                <Badge tone={AGENT_STATE_TONES[state] ?? "neutral"} dot>
                  {AGENT_STATE_LABELS[state] ?? state}
                </Badge>
                {/* Fase 5: número compacto do contexto na linha do título
                    (tooltip explica; a barra fina foi para a borda inferior
                    do header). */}
                {contextUsage ? (
                  <span
                    className="shrink-0 rounded-full border border-slate-700/60 bg-slate-800/60 px-1.5 py-0.5 text-[10px] tabular-nums text-slate-400"
                    title={`contexto da sessão atual: ${formatContextTokens(contextUsage.usedTokens)} de ${formatContextTokens(contextUsage.limit)} tokens`}
                  >
                    {formatContextTokens(contextUsage.usedTokens)} /{" "}
                    {formatContextTokens(contextUsage.limit)}
                  </span>
                ) : null}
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
                onClick={requestClose}
                title="fechar"
                aria-label="fechar"
                className="rounded-md border border-slate-700 px-2 py-1.5 text-xs text-slate-400 hover:bg-slate-800"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          </div>
          {/* Barra de uso de contexto (Fase 3 -> Fase 5): linha fina 2 px
              colada na borda inferior do header + número compacto no título
              (tooltip). Omitida sem limite conhecido (servidor sem registro e
              catálogo sem o modelo); destaque âmbar a partir de ~75% e rose
              a partir de ~90%. */}
          {contextUsage ? (
            <div className="absolute inset-x-0 bottom-0 h-0.5 bg-slate-800" aria-hidden>
              <div
                className={`h-full transition-[width] duration-300 ${
                  contextPct >= 90
                    ? "bg-rose-400"
                    : contextPct >= 75
                      ? "bg-amber-400"
                      : "bg-indigo-400"
                }`}
                style={{ width: `${Math.min(100, contextPct)}%` }}
              />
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
                {/* Fase 5: estado vazio acolhedor (nome/cargo + chips que
                    preenchem o input; o envio continua sendo do usuário). */}
                {!loading && messages.length === 0 && !running && tail === null && (
                  <EmptyState
                    name={agent?.name ?? agentId}
                    role={agent?.roleTitle}
                    onPick={(text) => setInput(text)}
                  />
                )}

                {/* role 'system' = divisor de sessão/compactação (régua
                    centralizada, nunca bolha); demais vão para a bolha.
                    Fase 5: visibleMessages suprime a última assistant
                    enquanto a bolha de cauda drena no lugar dela. */}
                {visibleMessages.map((message) =>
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

                {/* Bolha de streaming/cauda: o texto JÁ REVELADO suavemente
                    (useSmoothStream) cobre o turno ativo (perseguição) e a
                    cauda do chat.done (dreno ~200 ms no lugar da mensagem
                    persistida — suprimida nesse ínterim). Fase 2B: durante a
                    cauda os rastros vêm da captura do done (o buffer do
                    stream já foi limpo pelo clearChatStream). */}
                {(running || tailVisible) && (
                  <ChatStreamingBubble
                    text={revealedText}
                    reasoning={tailVisible ? tail.reasoning : (stream?.reasoning ?? "")}
                    activities={tailVisible ? tail.activities : (stream?.activities ?? [])}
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
            {/* px-5 = MESMO respiro horizontal da lista de mensagens (as
                bolhas e a caixa do composer ficam alinhadas nas bordas). */}
            <div className="border-t border-slate-800 px-5 py-4">
              {/* Card compacto: subagentes do turno atual (recolhível) */}
              <SubagentsPanel subagents={subagents} />
              {/* Interações ao vivo aguardando o usuário (permissões +
                  perguntas) — independentes do streaming: a espera é do
                  usuário, não do turno. Sempre acima do composer. */}
              <InteractionCards agentId={agentId} />
              {/* Fase 5: composer integrado — caixa única rounded-2xl com
                  textarea auto-resize + botão circular Enviar/Parar dentro
                  (canto inferior direito). Enter envia; Shift+Enter quebra. */}
              <ChatComposer
                value={input}
                onChange={setInput}
                onSend={() => void send()}
                onAbort={() => void abort()}
                running={running}
                sending={sending}
                disabled={notRunnable}
              />
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
