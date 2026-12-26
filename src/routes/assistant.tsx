import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Loader2 } from "lucide-react";
import { createAiConversation, listAiConversations, updateAiConversation } from "@/lib/ai-history.functions";

export const Route = createFileRoute("/assistant")({
  validateSearch: (search: Record<string, unknown>) => search.mode === "sport" ? { mode: "sport" as const } : {},
  head: () => ({ meta: [{ title: "Intelligence Artificielle — Pace" }, { name: "description", content: "Accédez à Assistant IA dans Pace." }, { property: "og:title", content: "Intelligence Artificielle — Pace" }, { property: "og:description", content: "Accédez à Assistant IA dans Pace." }, { property: "og:type", content: "website" }, { name: "twitter:card", content: "summary" }] }),
  component: AssistantEntry,
});

function AssistantEntry() {
  const { mode } = Route.useSearch();
  const navigate = useNavigate();
  const list = useServerFn(listAiConversations);
  const create = useServerFn(createAiConversation);
  const update = useServerFn(updateAiConversation);
  useEffect(() => {
    void (async () => {
      const conversations = await list({ data: { agentType: "coach" } });
      const conversation = mode === "sport"
        ? (conversations.find((item) => item.title === "Coach Sport" && !item.is_archived) ?? await create({ data: { agentType: "coach" } }))
        : (conversations.find((item) => item.title !== "Coach Sport" && !item.is_archived) ?? await create({ data: { agentType: "coach" } }));
      if (mode === "sport" && conversation.title !== "Coach Sport") await update({ data: { id: conversation.id, title: "Coach Sport" } });
      await navigate({ to: "/ai/$agentType/$conversationId", params: { agentType: "coach", conversationId: conversation.id }, search: mode === "sport" ? { mode: "sport" } : {}, replace: true });
    })();
  }, [create, list, navigate, mode, update]);
  return <div className="min-h-[50vh] grid place-items-center"><div className="w-full max-w-3xl glass-card rounded-[24px] p-4 sm:p-6"><div className="flex items-center gap-3 overflow-x-auto scrollbar-none"><div className="flex shrink-0 rounded-xl glass-thin p-1"><div className="rounded-lg bg-primary text-primary-foreground px-3 py-2 text-sm font-medium whitespace-nowrap">{mode === "sport" ? "Assistant IA — Sport" : "Assistant IA"}</div></div><div className="ml-auto shrink-0 flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-4 animate-spin text-primary" />Ouverture de l’assistant…</div></div><div className="mt-6 space-y-3"><div className="h-4 w-40 rounded-full bg-muted/50 animate-pulse" /><div className="h-20 rounded-2xl bg-muted/30 animate-pulse" /><div className="h-11 rounded-2xl bg-muted/30 animate-pulse" /></div></div></div>;
}