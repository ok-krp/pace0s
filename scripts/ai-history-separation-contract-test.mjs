import assert from "node:assert/strict";
import fs from "node:fs";

const read = (file) => fs.readFileSync(file, "utf8");
const aiHistory = read("src/lib/ai-history.server.ts");
const aiChat = read("src/lib/ai-chat.server.ts");
const nutritionChat = read("src/components/NutritionDailyAiChat.tsx");
const webChat = read("src/routes/ai.$agentType.$conversationId.tsx");
const flutterAi = read("pace_flutter/lib/features/ai/ai_service.dart");
const flutterModels = read("pace_flutter/lib/features/ai/ai_models.dart");
const schema = read("src/integrations/supabase/types.ts");
const flutterPage = read("pace_flutter/lib/features/ai/ai_page.dart");
const aiSettings = read("src/components/AiSettings.tsx");
const goals = read("src/hooks/use-user-goals.tsx");
const historyComponent = webChat.slice(webChat.indexOf("function ConversationHistory("));

assert.ok(aiHistory.includes('.not("title", "like", "Nutrition du jour —%")'));
assert.ok(nutritionChat.includes("setDraft(!existing?.id)"));
assert.ok(!nutritionChat.includes("createAiConversation"));
assert.ok(nutritionChat.includes("draft, nutritionLogMode: true"));
assert.ok(aiChat.includes("const draftTitle = nutritionLogMode ? dailyNutritionTitle(localDate)"));
assert.ok(aiChat.includes("loadHiddenNutritionHistory(client, userId, preferences.permissions, messages, localDate)"));
assert.ok(aiChat.includes("function asksAboutPastNutrition"));
assert.ok(aiChat.includes(".eq('user_id', userId)") && aiChat.includes(".like('title', 'Nutrition du jour —%')"));
assert.ok(aiChat.includes("HISTORIQUE INTERNE NUTRITION"));
assert.ok(aiChat.includes("get_nutrition_history: tool("));
assert.ok(aiChat.includes("La période maximale par consultation est de 90 jours"));
assert.ok(aiChat.includes("const nutritionTitleDate = (title: string)") && aiChat.includes("const frenchDate =") && aiChat.includes("return frenchDate ?"),
  "Hidden daily conversations must translate French DD/MM/YYYY titles to ISO dates for filtering");
assert.ok(aiChat.includes("gte('log_date', fromDate)") && aiChat.includes("lt('log_date', localDate)"));
const foodLogType = schema.split("food_log: {")[1]?.split("food_scans: {")[0] ?? "";
assert.ok(foodLogType.length > 0 && !foodLogType.includes("grams:") && !foodLogType.includes("grams?:"),
  "The canonical food_log schema stores grams in meta, not a dedicated column");
assert.ok(aiChat.includes('.select("log_date,meal,name,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,meta")'),
  "Nutrition history reads must select only real food_log columns");
assert.ok(aiChat.includes("grams: typeof meta.grams === \"number\" ? meta.grams : null") &&
  aiChat.includes("ai_components: Array.isArray(meta.ai_components)"),
  "Historical meal details must be reconstructed from the metadata envelope");
assert.ok(aiChat.includes("hasCurrentCloudSyncConsent(client, userId)"));
assert.ok(flutterAi.includes("!conversation.isDraft && !conversation.title.startsWith('Nutrition du jour —')"));
assert.ok(flutterAi.includes(".not('title', 'like', 'Nutrition du jour —%')"));
assert.ok(flutterModels.includes("this.isDraft = false"));
assert.ok(webChat.includes("search.draft === true"));
assert.ok(webChat.includes("search: { draft: true }"));
assert.ok(webChat.includes("createPortal(") && webChat.includes("document.body"));


assert.ok(webChat.includes("const id = crypto.randomUUID(); await navigate(") && webChat.includes("search: { draft: true }"),
  "The history drawer must create a local-only draft instead of persisting an empty conversation");
assert.ok(!historyComponent.includes("createAiConversation") && !historyComponent.includes(".from(\"ai_conversations\").insert("),
  "Starting a blank web conversation from history must not write an empty row");
assert.ok(!webChat.includes("<Brain") && !webChat.includes("Brain className"),
  "Assistant IA must not show the removed brain icon or Coach IA selector");
assert.match(webChat, /function EmptyState\([\s\S]*Assistant IA/,
  "The empty chat state must use the Assistant IA title rather than the Coach IA branding");
assert.ok(aiSettings.includes("Suggestions de conversation") && aiSettings.includes("checked={suggestionsEnabled}"),
  "Conversation suggestions must be explicitly toggleable in AI settings");
assert.ok(webChat.includes('useLocalState<boolean>("pace.settings.ai.suggestions.enabled", true)'),
  "The assistant must read the same persisted suggestions toggle as settings");
assert.ok(goals.includes("trainingGoal") && goals.includes("weightGoalKg"),
  "Personalized suggestions must use the user's profile training and weight goals");
assert.ok(webChat.includes("Propose un repas rassasiant cohérent avec mon objectif de perte de poids") &&
  webChat.includes("Propose un repas énergétique cohérent avec mon objectif de prise de poids"),
  "Weight-loss and weight-gain suggestions must not contradict the active weight objective");


assert.match(flutterAi, /Future<AiConversation> createConversation\([\s\S]*isDraft: !ephemeral/,
  "Flutter must open a new local-only draft without inserting a conversation row");
assert.match(flutterAi, /final activeConversation = await _ensureConversationPersisted\(conversation\)/,
  "Flutter must persist a draft only when sending its first text message");
assert.match(read("pace_flutter/lib/features/ai/ai_service_image.dart"), /_ensureConversationPersisted\(conversation\)/,
  "Flutter must also persist a draft only after the first image message is sent");
assert.match(flutterPage, /await _newConversation\(\)/,
  "Opening the native Assistant page must open a fresh conversation");
assert.match(flutterPage, /final history = await _service\.loadConversations\(\)/,
  "Native Assistant history must be loaded separately from the fresh draft");

console.log("ai-history-separation-contract-test: PASS");
