import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { useServerFn } from "@tanstack/react-start";
import { Component, memo, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { createPortal } from "react-dom";
import { AlertTriangle, Archive, Check, ChevronRight, Clock3, History, ImagePlus, Loader2, Menu, MoreHorizontal, Plus, RefreshCw, Send, Sparkles, Star, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { supabase } from "@/integrations/supabase/client";
import { deleteAiConversation, getAiConversation, listAiConversations, updateAiConversation } from "@/lib/ai-history.functions";
import type { AgentType, AiConversation } from "@/lib/ai-history.types";
import { clearPendingMessage, describeChatError, logAiDebug, readPendingMessage, savePendingMessage } from "@/lib/ai-debug";
import { generateLocalAi, getLocalAiProfile, localAiSupported, type LocalAiMessage } from "@/lib/local-ai";
import { todayKey, useLocalState } from "@/lib/storage";
import { useUserGoals } from "@/hooks/use-user-goals";

export const Route = createFileRoute("/ai/$agentType/$conversationId")({
  validateSearch: (search: Record<string, unknown>) => ({
    ...(search.mode === "sport" ? { mode: "sport" as const } : {}),
    ...(search.draft === true ? { draft: true as const } : {}),
  }),
  params: { parse: (params) => ({ agentType: params.agentType === "build" ? "build" as const : "coach" as const, conversationId: params.conversationId }) },
  head: ({ params }) => ({ meta: [{ title: `${params.agentType === "build" ? "BUILD IA" : "Assistant IA"} — Pace` }, { name: "description", content: "Assistant intelligent Pace avec historique synchronisé et actions transparentes." }, { property: "og:title", content: `${params.agentType === "build" ? "BUILD IA" : "Assistant IA"} — Pace` }, { property: "og:description", content: "Assistant intelligent Pace avec historique synchronisé." }, { property: "og:type", content: "website" }, { name: "twitter:card", content: "summary" }] }),
  component: AiConversationPage,
});

const BUILD_SUGGESTIONS = ["Créer un bug : le scan se ferme trop tôt", "Proposer une amélioration pour le suivi du sommeil", "Structurer une fonctionnalité de planification des repas"];

function coachSuggestions(goals: ReturnType<typeof useUserGoals>): string[] {
  const trainingGoal = (goals.trainingGoal ?? "").toLocaleLowerCase("fr-FR");
  const direction = goals.weightKg != null && goals.weightGoalKg != null
    ? goals.weightGoalKg < goals.weightKg ? "perte" : goals.weightGoalKg > goals.weightKg ? "prise" : "maintenance"
    : /(cut|perte|maigrir|weight[-_ ]?loss|lose[-_ ]?weight)/.test(trainingGoal) ? "perte" : /(prise|bulk|gain|weight[-_ ]?gain|gain[-_ ]?weight)/.test(trainingGoal) ? "prise" : "maintenance";
  if (direction === "perte") return [
    "Propose un repas rassasiant cohérent avec mon objectif de perte de poids",
    `Aide-moi à organiser une journée autour de ${goals.kcal} kcal`,
    `Vérifie si mon apport en protéines approche mon objectif de ${goals.protein} g`,
  ];
  if (direction === "prise") return [
    "Propose un repas énergétique cohérent avec mon objectif de prise de poids",
    `Aide-moi à organiser une journée autour de ${goals.kcal} kcal`,
    `Vérifie si mon apport en protéines approche mon objectif de ${goals.protein} g`,
  ];
  if (trainingGoal === "hypertrophy") return [
    "Propose un repas riche en protéines adapté à mon objectif d’hypertrophie",
    `Aide-moi à atteindre mon objectif de ${goals.protein} g de protéines`,
    "Propose une progression d’entraînement orientée hypertrophie",
  ];
  if (trainingGoal === "strength") return [
    "Propose une stratégie de progression pour mon objectif de force",
    `Vérifie si mon apport en protéines approche ${goals.protein} g`,
    "Aide-moi à organiser ma récupération entre les séances",
  ];
  if (trainingGoal === "fitness") return [
    "Propose une routine équilibrée adaptée à mon objectif de remise en forme",
    "Analyse ma régularité et suggère un ajustement réaliste",
    `Aide-moi à organiser une journée autour de ${goals.kcal} kcal`,
  ];
  return [
    `Aide-moi à organiser une journée adaptée à ${goals.kcal} kcal et ${goals.protein} g de protéines`,
    "Analyse ma journée et indique-moi un ajustement utile",
    "Propose un repas équilibré adapté à mes objectifs",
  ];
}
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const LOCAL_SAFE_QUERY = /^(?!.*\b(ajoute|ajouter|supprime|supprimer|modifie|modifier|mets|mettre|crée|créer|enregistre|programme|séance|exercice|nutrition|repas|poids|objectif|calories|macro|scan|photo|bug|développement|donnée|donnees|data|habitude|routine|hydratation|eau|sommeil|dormi|travail|note|bu)\b).{1,4000}$/is;

class AiChatErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error("[AiChatErrorBoundary]", error, info.componentStack); }
  render() {
    if (!this.state.error) return this.props.children;
    return <div className="h-full min-h-0 grid place-items-center p-6"><div className="glass-card max-w-md w-full p-6 text-center"><AlertTriangle className="size-6 text-destructive mx-auto" /><h2 className="font-display text-lg font-semibold mt-3">Le chat IA a rencontré un problème</h2><p className="text-sm text-muted-foreground mt-2">La conversation reste intacte. Vous pouvez relancer le chat sans faire tomber le reste de Pace.</p><Button className="mt-4" onClick={() => this.setState({ error: null })}><RefreshCw className="size-4 mr-2" />Relancer le chat</Button></div></div>;
  }
}

function AiConversationPage() {
  const { agentType, conversationId } = Route.useParams();
  const { mode, draft: draftParam } = Route.useSearch();
  const navigate = useNavigate();
  const getConversation = useServerFn(getAiConversation);
  const [initialMessages, setInitialMessages] = useState<UIMessage[] | null>(null);
  const [title, setTitle] = useState("Nouvelle conversation");
  const [ephemeral, setEphemeral] = useState(false);
  const [draft, setDraft] = useState(draftParam === true);
  useEffect(() => {
    if (draftParam) {
      setTitle("Nouvelle conversation");
      setInitialMessages([]);
      setEphemeral(false);
      setDraft(true);
      return;
    }
    setDraft(false);
    setInitialMessages(null);
    void getConversation({ data: { id: conversationId, agentType } }).then((bundle) => {
      if (!bundle) { void navigate({ to: "/assistant", replace: true }); return; }
      setTitle(bundle.conversation.title);
      setInitialMessages(bundle.messages as UIMessage[]);
    }).catch((error) => toast.error(error instanceof Error ? error.message : "Conversation inaccessible"));
  }, [agentType, conversationId, draftParam, getConversation, navigate]);
  if (!initialMessages) return <div className="min-h-[60vh] grid place-items-center"><Loader2 className="size-6 animate-spin text-primary" /></div>;
  return <AiChatErrorBoundary><ChatWorkspace key={`${agentType}-${conversationId}-${mode ?? "general"}`} agentType={agentType} mode={mode ?? "general"} conversationId={conversationId} initialMessages={initialMessages} title={title} ephemeral={ephemeral} onEphemeralChange={setEphemeral} draft={draft} onDraftChange={setDraft} /></AiChatErrorBoundary>;
}

async function persistClientAssistantMessage(conversationId: string, message: UIMessage) {
  if (message.role !== "assistant" || message.parts.length === 0) return;
  const user = (await supabase.auth.getUser()).data.user;
  if (!user) return;
  const { data: existing, error: lookupError } = await supabase.from("ai_messages").select("id").eq("conversation_id", conversationId).eq("user_id", user.id).eq("model_message_id", message.id).maybeSingle();
  if (lookupError) throw lookupError;
  if (!existing) {
    const { error } = await supabase.from("ai_messages").insert({ conversation_id: conversationId, user_id: user.id, role: "assistant", parts: message.parts as unknown as never, plain_text: message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n"), model_message_id: message.id });
    if (error) throw error;
  }
  await supabase.from("ai_conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId).eq("user_id", user.id);
}

const MemoizedMarkdown = memo(function MemoizedMarkdown({ children }: { children: string }) {
  return <ReactMarkdown>{children}</ReactMarkdown>;
});

function ChatWorkspace({ agentType, mode, conversationId, initialMessages, title, ephemeral, onEphemeralChange, draft, onDraftChange }: { agentType: AgentType; mode: "general" | "sport"; conversationId: string; initialMessages: UIMessage[]; title: string; ephemeral: boolean; onEphemeralChange: (value: boolean) => void; draft: boolean; onDraftChange: (value: boolean) => void }) {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const autoApprovalKeyRef = useRef<string | null>(null);
  const [input, setInput] = useState("");
  const [selectedImage, setSelectedImage] = useState<File | null>(null);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const pendingFileMessageRef = useRef<{ file: File; messageId: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const goals = useUserGoals();
  const [suggestionsEnabled] = useLocalState<boolean>("pace.settings.ai.suggestions.enabled", true);
  const suggestions = agentType === "coach" ? coachSuggestions(goals) : BUILD_SUGGESTIONS;
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => {
    if (!historyOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setHistoryOpen(false); };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [historyOpen]);
  const finishDraft = async () => {
    if (!draft || ephemeral) return;
    onDraftChange(false);
    await navigate({
      to: "/ai/$agentType/$conversationId",
      params: { agentType, conversationId },
      search: mode === "sport" ? { mode: "sport" } : {},
      replace: true,
    });
    window.dispatchEvent(new Event("pace.ai.conversation.saved"));
  };
  const transport = useMemo(() => new DefaultChatTransport({
    api: "/api/ai-chat",
    fetch: async (url, init) => {
      const startedAt = performance.now();
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !data.session) throw new Error("Authentification expirée : reconnectez-vous puis renvoyez votre message.");
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${data.session.access_token}`);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 300_000);
      init?.signal?.addEventListener("abort", () => controller.abort());
      logAiDebug({ phase: "envoi", message: `POST /api/ai-chat (${agentType})` });
      try {
        const response = await fetch(url, { ...init, headers, signal: controller.signal });
        const ms = Math.round(performance.now() - startedAt);
        if (!response.ok) {
          const detail = (await response.clone().text().catch(() => "")).slice(0, 400);
          logAiDebug({ phase: "erreur", message: `HTTP ${response.status}`, durationMs: ms, detail });
          throw new Error(detail || `Serveur indisponible (HTTP ${response.status}).`);
        }
        logAiDebug({ phase: "réception", message: "Flux de réponse ouvert", durationMs: ms });
        return response;
      } catch (fetchError) {
        const ms = Math.round(performance.now() - startedAt);
        const described = describeChatError(fetchError);
        logAiDebug({ phase: "erreur", message: described, durationMs: ms });
        throw fetchError instanceof Error ? new Error(described) : new Error(described);
      } finally { clearTimeout(timeout); }
    },
    prepareSendMessagesRequest: ({ messages: all, body }) => ({ body: { ...body, messages: all.slice(-30), localDate: todayKey() } }),
    body: { conversationId, agentType, ephemeral, draft, contextArea: mode },
  }), [agentType, conversationId, draft, ephemeral, mode]);
  const sendAutomaticallyWhen = useMemo(() => ({ messages }: { messages: UIMessage[] }) => {
    const last = messages.at(-1);
    if (!last || last.role !== "assistant") return false;
    const responses = last.parts.filter((part) => { const candidate = part as unknown as Record<string, unknown>; const approval = candidate.approval; return candidate.state === "approval-responded" && typeof approval === "object" && approval !== null && typeof (approval as Record<string, unknown>).id === "string"; }).map((part) => { const candidate = part as unknown as Record<string, unknown>; const approval = candidate.approval as Record<string, unknown>; return `${approval.id}:${approval.approved === true ? "approved" : "denied"}`; });
    if (responses.length === 0) return false;
    const key = `${last.id}:${responses.join("|")}`;
    if (autoApprovalKeyRef.current === key) return false;
    autoApprovalKeyRef.current = key;
    return true;
  }, []);
  const { messages, sendMessage, status, error, addToolApprovalResponse, setMessages } = useChat({ id: conversationId, messages: initialMessages, transport, experimental_throttle: 60, sendAutomaticallyWhen, onResponse: () => { logAiDebug({ phase: "réception", message: "HTTP response reçue" }); }, onFinish: ({ message }) => {
    setPendingUserText(null);
    if (!ephemeral) void persistClientAssistantMessage(conversationId, message)
      .catch((saveError) => console.error("[ai-chat] persistance client impossible", saveError))
      .finally(() => finishDraft());
    clearPendingMessage(conversationId);
    pendingFileMessageRef.current = null;
    setFailure(null);
    inputRef.current?.focus();
  }, onError: (chatError) => {
    setPendingUserText(null);
    setFailure(describeChatError(chatError));
    if (draft && !ephemeral) void supabase.from("ai_conversations").select("id")
      .eq("id", conversationId).maybeSingle()
      .then(({ data }) => { if (data) void finishDraft(); });
  } });
  const busy = status === "submitted" || status === "streaming";
  useEffect(() => { inputRef.current?.focus(); }, [conversationId]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, status, pendingUserText]);
  useEffect(() => { if (error) setFailure(describeChatError(error)); }, [error]);

  const chooseImage = (file: File | undefined) => { if (!file) return; if (!file.type.startsWith("image/")) { toast.error("Sélectionnez une image."); return; } if (file.size > MAX_IMAGE_BYTES) { toast.error("L’image doit faire au maximum 5 Mo."); return; } setSelectedImage(file); setFailure(null); };

  const send = async (text = input, file: File | null = selectedImage, retryMessageId?: string) => {
    const clean = text.trim();
    if ((!clean && !file) || busy) return;
    const messageText = clean || "Analyse cette image.";
    const previousPending = !file ? readPendingMessage(conversationId) : null;
    const messageId = retryMessageId ?? (file
      ? pendingFileMessageRef.current?.file === file ? pendingFileMessageRef.current.messageId : crypto.randomUUID()
      : previousPending?.text === messageText ? previousPending.messageId : crypto.randomUUID());
    if (file) pendingFileMessageRef.current = { file, messageId };
    else savePendingMessage(conversationId, messageText, messageId);
    setPendingUserText(messageText);
    setInput("");
    setSelectedImage(null);
    setFailure(null);
    try {
      const localEligible = agentType === "coach" && mode === "general" && !file && LOCAL_SAFE_QUERY.test(clean) && getLocalAiProfile() !== "cloud";
      if (localEligible) {
        const history: LocalAiMessage[] = messages.filter((message) => message.role === "user" || message.role === "assistant").slice(-6).map((message) => ({ role: message.role, content: message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n") })).filter((message) => message.content.trim().length > 0);
        const localResponse = await generateLocalAi([{ role: "system", content: "Tu es Pace, un coach sportif et nutritionnel concis. Réponds en français. Tu ne modifies jamais les données et ne prétends jamais avoir effectué une action. Si une question demande une action, explique que l'action doit passer par PaceOS." }, ...history, { role: "user", content: messageText }]);
        if (localResponse) {
          const userId = (await supabase.auth.getUser()).data.user?.id;
          if (userId && !ephemeral) {
            if (draft) {
              const { data: existingConversation, error: lookupError } = await supabase.from("ai_conversations").select("id").eq("id", conversationId).eq("user_id", userId).maybeSingle();
              if (lookupError) throw lookupError;
              if (!existingConversation) {
                const { error: createError } = await supabase.from("ai_conversations").insert({ id: conversationId, user_id: userId, agent_type: agentType });
                if (createError) throw createError;
              }
            }
            const { error: localSaveError } = await supabase.from("ai_messages").insert([{ conversation_id: conversationId, user_id: userId, role: "user", plain_text: messageText, parts: [{ type: "text", text: messageText }] }, { conversation_id: conversationId, user_id: userId, role: "assistant", plain_text: localResponse, parts: [{ type: "text", text: localResponse }] }]);
            if (localSaveError) throw localSaveError;
            await supabase.from("ai_conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId).eq("user_id", userId);
            await finishDraft();
          }
          setMessages((current) => [...current, { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: messageText }] }, { id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text: localResponse }] }]);
          clearPendingMessage(conversationId);
          setPendingUserText(null);
          return;
        }
      }
      if (file) { const files = new DataTransfer(); files.items.add(file); await sendMessage({ text: messageText, files: files.files, messageId }); }
      else await sendMessage({ text: messageText, messageId });
    } catch (sendError) {
      setPendingUserText(null);
      if (file) setSelectedImage(file);
      setFailure(describeChatError(sendError));
    } finally { inputRef.current?.focus(); }
  };
  const retryPending = useMemo(() => () => { const pending = readPendingMessage(conversationId); if (pending && !busy) void send(pending.text, null, pending.messageId); }, [busy, conversationId, send]);
  useEffect(() => { const onOnline = () => retryPending(); window.addEventListener("online", onOnline); return () => window.removeEventListener("online", onOnline); }, [retryPending]);
  const toggleEphemeral = (value: boolean) => { onEphemeralChange(value); setMessages([]); };

  return <div className="h-[calc(100dvh-7rem)] md:h-[calc(100dvh-5rem)] flex gap-3 overflow-hidden">
    <section className="flex-1 min-w-0 flex flex-col glass-card rounded-[24px] overflow-hidden">
      <header className="relative z-10 shrink-0 px-2 sm:px-5 py-3 border-b border-border/60 bg-[rgb(var(--glass-tint)/0.12)] backdrop-blur-[5px] flex items-center gap-2 sm:gap-3 overflow-x-auto scrollbar-none">
        <div className="md:hidden"><Button variant="ghost" size="icon" aria-label="Ouvrir les conversations" onClick={() => setHistoryOpen(true)}><Menu className="size-4" /></Button></div>
        <div className="min-w-0 flex-1 hidden sm:block"><div className="text-sm font-medium truncate">{ephemeral ? "Chat éphémère" : title}</div><div className="text-[11px] text-muted-foreground">{agentType === "coach" ? "Assistant personnel & actions autorisées" : "Bugs, idées & développement"}</div></div>
        <div className="ml-auto shrink-0 flex items-center gap-2"><Clock3 className="size-3.5 text-muted-foreground" /><span className="hidden lg:inline text-xs text-muted-foreground">Éphémère</span><Switch checked={ephemeral} onCheckedChange={toggleEphemeral} /></div>
      </header>
      {historyOpen && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[10000] md:hidden" role="presentation">
          <button type="button" className="absolute inset-0 bg-slate-950/60 backdrop-blur-sm" onClick={() => setHistoryOpen(false)} aria-label="Fermer les conversations" />
          <aside className="absolute inset-y-0 left-0 z-[10001] flex w-[min(88vw,360px)] max-w-[calc(100vw-1.5rem)] flex-col rounded-r-2xl glass-card p-4 shadow-2xl" role="dialog" aria-modal="true" aria-label="Historique des conversations">
            <Button type="button" variant="ghost" size="icon" className="absolute right-3 top-3 z-10" onClick={() => setHistoryOpen(false)} aria-label="Fermer"><X className="size-4" /></Button>
            <ConversationHistory activeId={conversationId} agentType={agentType} onNavigate={() => setHistoryOpen(false)} />
          </aside>
        </div>,
        document.body
      )}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-6 py-5 space-y-5">
        {messages.length === 0 && !pendingUserText && <EmptyState agentType={agentType} suggestions={suggestionsEnabled ? suggestions : []} onPick={(text) => void send(text)} />}
        {messages.map((message) => <MessageBubble key={message.id} message={message} onApproval={(id, approved) => addToolApprovalResponse({ id, approved })} />)}
        {pendingUserText && !messages.some((message) => message.role === "user" && message.parts.some((part) => part.type === "text" && part.text === pendingUserText)) && <div className="flex gap-3 justify-end"><div className="max-w-[88%] sm:max-w-[78%] rounded-2xl bg-primary text-primary-foreground px-4 py-2.5"><div className="text-sm leading-relaxed">{pendingUserText}</div></div></div>}
        {status === "submitted" && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Réflexion en cours…</div>}
        {failure && <div className="glass-card rounded-2xl p-3 text-sm border border-destructive/40"><div className="flex items-start gap-2"><AlertTriangle className="size-4 text-destructive mt-0.5 shrink-0" /><div className="min-w-0 flex-1"><div className="font-medium text-destructive">Envoi impossible</div><div className="text-muted-foreground mt-1 break-words">{failure}</div><div className="flex gap-2 mt-3"><Button size="sm" variant="outline" onClick={retryPending} disabled={busy}><RefreshCw className="size-3.5 mr-1" />Réessayer</Button><Button size="sm" variant="ghost" onClick={() => setFailure(null)}>Ignorer</Button></div></div></div></div>}
        <div ref={bottomRef} />
      </div>
      <footer className="shrink-0 p-3 sm:p-4 border-t border-border/60">
        {selectedImage && <div className="mb-2 flex items-center gap-2 rounded-xl glass-thin p-2"><img src={URL.createObjectURL(selectedImage)} alt="Aperçu de la photo" className="size-16 rounded-lg object-cover" /><div className="min-w-0 flex-1"><div className="text-xs font-medium truncate">{selectedImage.name}</div><div className="text-[11px] text-muted-foreground">Photo prête pour l’analyse</div></div><Button size="icon" variant="ghost" onClick={() => setSelectedImage(null)} aria-label="Supprimer la photo"><X className="size-4" /></Button></div>}
        <div className="glass-thin rounded-2xl p-2 flex items-end gap-2">
          <input ref={galleryInputRef} type="file" accept="image/*" className="hidden" onChange={(event) => { chooseImage(event.target.files?.[0]); event.currentTarget.value = ""; }} />
          <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(event) => { chooseImage(event.target.files?.[0]); event.currentTarget.value = ""; }} />
          <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label="Ajouter une photo" disabled={busy}><ImagePlus className="size-5" /></Button></DropdownMenuTrigger><DropdownMenuContent align="start" side="top"><DropdownMenuItem onSelect={() => cameraInputRef.current?.click()}><ImagePlus className="size-4" />Prendre une photo</DropdownMenuItem><DropdownMenuItem onSelect={() => galleryInputRef.current?.click()}><Plus className="size-4" />Choisir dans la galerie</DropdownMenuItem><DropdownMenuItem onSelect={() => setSelectedImage(null)} disabled={!selectedImage}><X className="size-4" />Annuler</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
          <Textarea ref={inputRef} autoFocus value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); } }} placeholder={selectedImage ? "Décrivez ce que Pace doit analyser…" : agentType === "coach" ? "Parlez de votre journée ou demandez une action…" : "Décrivez un bug, une idée ou une fonctionnalité…"} rows={1} className="min-h-11 max-h-40 resize-none border-0 bg-transparent focus-visible:ring-0" />
          <Button size="icon" onClick={() => void send()} disabled={(!input.trim() && !selectedImage) || busy} aria-label="Envoyer">{busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}</Button>
        </div>

      </footer>
    </section>
    <aside className="hidden md:block w-72 shrink-0 glass-card rounded-[24px] p-3 overflow-hidden"><ConversationHistory activeId={conversationId} agentType={agentType} /></aside>
  </div>;
}

function EmptyState({ agentType, suggestions, onPick }: { agentType: AgentType; suggestions: string[]; onPick: (text: string) => void }) { return <div className="max-w-xl mx-auto pt-12 text-center"><h1 className="font-display text-2xl font-semibold mt-4">{agentType === "coach" ? "Assistant IA" : "Construisons Pace intelligemment"}</h1><p className="text-sm text-muted-foreground mt-2">{agentType === "coach" ? "Analyse, conseils et actions directes sur vos données autorisées." : "Transformez vos retours en éléments de développement structurés."}</p>{suggestions.length > 0 && <div className="mt-6 grid gap-2 text-left">{suggestions.map((suggestion) => <Button key={suggestion} variant="outline" className="h-auto justify-between text-left py-3 whitespace-normal" onClick={() => onPick(suggestion)}><span>{suggestion}</span><ChevronRight className="size-4 shrink-0" /></Button>)}</div>}</div>; }

function MessageBubble({ message, onApproval }: { message: UIMessage; onApproval: (id: string, approved: boolean) => void }) { const assistant = message.role === "assistant"; return <div className={`flex gap-3 ${assistant ? "justify-start" : "justify-end"}`}>{assistant && <span className="glass-icon size-8 shrink-0"><Sparkles className="size-4 text-primary" /></span>}<div className={`max-w-[88%] sm:max-w-[78%] space-y-2 ${assistant ? "" : "rounded-2xl bg-primary text-primary-foreground px-4 py-2.5"}`}>{message.parts.map((part, index) => { if (part.type === "text") return <div key={index} className="text-sm leading-relaxed [&_p]:my-1 [&_ul]:list-disc [&_ul]:pl-5"><MemoizedMarkdown>{part.text}</MemoizedMarkdown></div>; if (part.type === "file") return part.mediaType.startsWith("image/") ? <img key={index} src={part.url} alt={part.filename ?? "Image jointe"} className="max-w-full rounded-xl max-h-72 object-contain" /> : null; if (part.type === "reasoning") return <details key={index} className="text-xs text-muted-foreground glass-thin rounded-xl px-3 py-2"><summary className="cursor-pointer">Raisonnement</summary><div className="mt-2 whitespace-pre-wrap">{part.text}</div></details>; if (part.type.startsWith("tool-")) return <ToolPart key={index} part={part as unknown as Record<string, unknown>} onApproval={onApproval} />; return null; })}</div></div>; }

function ToolPart({ part, onApproval }: { part: Record<string, unknown>; onApproval: (id: string, approved: boolean) => void }) {
  const state = typeof part.state === "string" ? part.state : "";
  const approval = typeof part.approval === "object" && part.approval ? part.approval as Record<string, unknown> : null;
  const toolName = typeof part.type === "string" ? part.type.replace("tool-", "").replaceAll("_", " ") : "action";

  if (state === "approval-requested" && approval && approval.isAutomatic !== true && typeof approval.id === "string") {
    return <div className="glass-card rounded-2xl p-3 text-sm">
      <div className="font-medium">Autoriser : {toolName} ?</div>
      <div className="flex gap-2 mt-3">
        <Button size="sm" onClick={() => onApproval(approval.id as string, true)}><Check className="size-3.5 mr-1" />Confirmer</Button>
        <Button size="sm" variant="outline" onClick={() => onApproval(approval.id as string, false)}><X className="size-3.5 mr-1" />Refuser</Button>
      </div>
    </div>;
  }

  const output = typeof part.output === "object" && part.output !== null ? part.output as Record<string, unknown> : null;
  const outputMessage = typeof output?.message === "string"
    ? output.message
    : typeof part.output === "string" ? part.output : null;
  const failed = state === "output-error" || state === "output-denied" || (state === "output-available" && output?.ok === false);
  const success = state === "output-available" && !failed;
  const pending = state === "input-streaming" || state === "input-available" || state === "approval-responded";
  const detail = state === "output-error"
    ? (typeof part.errorText === "string" ? part.errorText : "L’action a échoué.")
    : state === "output-denied"
      ? "Action refusée. Aucune modification effectuée."
      : output?.ok === false
        ? (outputMessage ?? "L’action n’a pas été effectuée.")
        : success
          ? (outputMessage ?? "Action terminée.")
          : pending
            ? "En cours…"
            : "État de l’action indisponible.";

  return <div className="glass-thin rounded-xl px-3 py-2 flex items-start gap-2 text-xs">
    <span className={`size-5 shrink-0 rounded-full grid place-items-center ${success ? "bg-emerald-500/15 text-emerald-500" : failed ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground"}`}>
      {success ? <Check className="size-3" /> : failed ? <AlertTriangle className="size-3" /> : pending ? <Loader2 className="size-3 animate-spin" /> : <AlertTriangle className="size-3" />}
    </span>
    <span className="min-w-0"><span className="capitalize font-medium">{toolName}</span><span className="text-muted-foreground"> — {detail}</span></span>
  </div>;
}

function ConversationHistory({ activeId, agentType, onNavigate }: { activeId: string; agentType: AgentType; onNavigate?: () => void }) {
  const navigate = useNavigate(); const list = useServerFn(listAiConversations); const update = useServerFn(updateAiConversation); const remove = useServerFn(deleteAiConversation); const [rows, setRows] = useState<AiConversation[]>([]);
  const refresh = async () => setRows((await list({ data: { agentType } })) as AiConversation[]);
  useEffect(() => {
    void refresh();
    const onSaved = () => { void refresh(); };
    window.addEventListener("pace.ai.conversation.saved", onSaved);
    return () => window.removeEventListener("pace.ai.conversation.saved", onSaved);
  }, [agentType]);
  const goToConversation = async (id: string) => { await navigate({ to: "/ai/$agentType/$conversationId", params: { agentType, conversationId: id } }); onNavigate?.(); };
  const newConversation = async () => { const id = crypto.randomUUID(); await navigate({ to: "/ai/$agentType/$conversationId", params: { agentType, conversationId: id }, search: { draft: true } }); onNavigate?.(); };
  return <div className="h-full flex flex-col"><div className="flex items-center justify-between px-1 pb-3"><div className="font-medium flex items-center gap-2"><History className="size-4" />Conversations</div><Button size="icon" variant="ghost" onClick={() => void newConversation()} aria-label="Nouvelle conversation"><Plus className="size-4" /></Button></div><div className="flex-1 min-h-0 overflow-y-auto space-y-1">{rows.map((row) => <div key={row.id} className={`group flex items-center rounded-xl ${row.id === activeId ? "bg-primary/10 text-foreground" : "hover:bg-muted/50 text-muted-foreground"}`}><Button variant="ghost" className="flex-1 min-w-0 justify-start font-normal" onClick={() => void goToConversation(row.id)}>{row.is_starred && <Star className="size-3.5 fill-current text-amber-500 shrink-0" />}<span className="truncate">{row.title}</span></Button><DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="size-8 opacity-60 group-hover:opacity-100"><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onClick={async () => { await update({ data: { id: row.id, isStarred: !row.is_starred } }); await refresh(); }}><Star />{row.is_starred ? "Retirer des favoris" : "Ajouter aux favoris"}</DropdownMenuItem><DropdownMenuItem onClick={async () => { await update({ data: { id: row.id, isArchived: true } }); await refresh(); }}><Archive />Archiver</DropdownMenuItem><DropdownMenuItem className="text-destructive" onClick={async () => { await remove({ data: { id: row.id } }); const remaining = rows.filter((item) => item.id !== row.id); if (row.id === activeId) { const next = remaining[0]; if (next) await goToConversation(next.id); else { const id = crypto.randomUUID(); await navigate({ to: "/ai/$agentType/$conversationId", params: { agentType, conversationId: id }, search: { draft: true } }); onNavigate?.(); } } else await refresh(); }}><Trash2 />Supprimer</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>)}</div><Button variant="outline" className="mt-3" onClick={() => void navigate({ to: "/ai-activity" })}><Sparkles className="size-4 mr-2" />Historique des actions</Button></div>;
}
