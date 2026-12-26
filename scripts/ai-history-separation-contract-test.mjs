import assert from "node:assert/strict";
import fs from "node:fs";

const read = (file) => fs.readFileSync(file, "utf8");
const aiHistory = read("src/lib/ai-history.server.ts");
const aiChat = read("src/lib/ai-chat.server.ts");
const nutritionChat = read("src/components/NutritionDailyAiChat.tsx");
const webChat = read("src/routes/ai.$agentType.$conversationId.tsx");
const flutterAi = read("pace_flutter/lib/features/ai/ai_service.dart");
const flutterModels = read("pace_flutter/lib/features/ai/ai_models.dart");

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
assert.ok(aiChat.includes("const nutritionTitleDate = (title: string)") && aiChat.includes("const frenchDate = /^(\\d{2})\\/(\\d{2})\\/(\\d{4})$/"),
  "Hidden daily conversations must translate their French DD/MM/YYYY titles to ISO dates for filtering");
assert.ok(aiChat.includes("gte('log_date', fromDate)") && aiChat.includes("lt('log_date', localDate)"));
assert.ok(aiChat.includes("hasCurrentCloudSyncConsent(client, userId)"));
assert.ok(flutterAi.includes("!conversation.isDraft && !conversation.title.startsWith('Nutrition du jour —')"));
assert.ok(flutterAi.includes(".not('title', 'like', 'Nutrition du jour —%')"));
assert.ok(flutterModels.includes("this.isDraft = false"));
assert.ok(webChat.includes("search.draft === true"));
assert.ok(webChat.includes("search: { draft: true }"));
assert.ok(webChat.includes("createPortal(") && webChat.includes("document.body"));

console.log("ai-history-separation-contract-test: PASS");
