import assert from "node:assert/strict";
import fs from "node:fs";

const read = (file) => fs.readFileSync(file, "utf8");
const aiHistory = read("src/lib/ai-history.server.ts");
const aiChat = read("src/lib/ai-chat.server.ts");
const nutritionChat = read("src/components/NutritionDailyAiChat.tsx");
const webChat = read("src/routes/ai.$agentType.$conversationId.tsx");
const flutterAi = read("pace_flutter/lib/features/ai/ai_service.dart");
const flutterModels = read("pace_flutter/lib/features/ai/ai_models.dart");

assert.match(aiHistory, /\.not\("title",\s*"like",\s*"Nutrition du jour —%"/,
  "Hidden daily Nutrition conversations must be excluded from standard web history");
assert.match(nutritionChat, /setDraft\(!existing\?\.id\)/,
  "Opening a new daily Nutrition chat must create a draft, not a persisted conversation");
assert.doesNotMatch(nutritionChat, /createAiConversation/,
  "The Nutrition panel must not eagerly persist an empty conversation");
assert.match(nutritionChat, /draft, nutritionLogMode:\s*true/,
  "Daily Nutrition draft status must be sent to the server on first message");
assert.ok(aiChat.includes("loadHiddenNutritionHistory(client, userId, preferences.permissions, messages, localDate)"),
  "Nutrition history lookup must be scoped by current permission, request intent and local day");
  "The server must assign the hidden Nutrition title when a daily draft is first used");
assert.match(aiChat, /function asksAboutPastNutrition/,
  "The Coach must only look up hidden Nutrition history for an explicit past-history request");
assert.match(aiChat, /\.eq\('user_id', userId\)[\s\S]*\.like\('title', 'Nutrition du jour —%'/,
  "Hidden history reads must be scoped to the authenticated user");
assert.match(aiChat, /loadHiddenNutritionHistory\\(client, userId, preferences\\.permissions, messages, localDate\\)/,
  "Nutrition history lookup must be gated by the current permission and user request");
assert.match(aiChat, /HISTORIQUE INTERNE NUTRITION/,
  "Retrieved Nutrition history must be given to Coach as internal context");
assert.match(flutterAi, /!conversation\.isDraft && !conversation\.title\.startsWith\('Nutrition du jour —'\)/,
  "Flutter local history must omit unsubmitted drafts and private daily Nutrition chats");
assert.match(flutterAi, /\.not\('title', 'like', 'Nutrition du jour —%'\)/,
  "Flutter remote history must omit private daily Nutrition chats");
assert.match(flutterModels, /this\.isDraft = false/,
  "Flutter conversations must distinguish an unsaved draft from a persisted conversation");
assert.match(webChat, /search\.draft === true/,
  "Web assistant routes must recognize local-only conversation drafts");
assert.match(webChat, /const id = crypto\.randomUUID\(\); await navigate\([\s\S]*search: \{ draft: true \}/,
  "Starting a new chat from history must navigate to a new local-only draft");
assert.match(webChat, /if \(historyOpen && typeof document !== "undefined" && createPortal\([\s\S]*document\.body/,
  "The mobile history drawer must portal outside clipped chat surfaces");

console.log("ai-history-separation-contract-test: PASS");
