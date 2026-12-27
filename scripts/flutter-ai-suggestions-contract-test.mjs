import assert from "node:assert/strict";
import fs from "node:fs";

const page = fs.readFileSync("pace_flutter/lib/features/ai/ai_page.dart", "utf8");
const webSettings = fs.readFileSync("src/components/AiSettings.tsx", "utf8");
const webChat = fs.readFileSync("src/routes/ai.$agentType.$conversationId.tsx", "utf8");

const preferenceKey = "pace.settings.ai.suggestions.enabled";
assert.ok(page.includes("localStore.read('" + preferenceKey + "')"),
  "Flutter must read the same suggestion preference as the web app");
assert.ok(page.includes("localStore.write('" + preferenceKey + "', next)"),
  "Flutter suggestion toggle must persist the shared preference");
assert.ok(page.includes("addChangeListener(_onLocalStoreChange)") &&
  page.includes("removeChangeListener(_onLocalStoreChange)"),
  "Flutter must react to synchronized preference changes and dispose its listener");
assert.ok(page.includes("_messages.isEmpty && _suggestionsEnabled"),
  "Suggestions must only appear on an empty chat when enabled");
assert.ok(page.includes("ActionChip(") && page.includes("_suggestionsForGoals()"),
  "Suggestions must be actionable prompts rather than decorative text");
assert.ok(page.includes("goals['weightGoalKg']") && page.includes("goals['weightKg']") && page.includes("pace.weight"),
  "Flutter suggestions must use the profile weight goal and latest available weight");
assert.ok(page.includes("goalWeight < currentWeight ? 'perte' : 'prise'"),
  "Flutter must infer loss versus gain from current and target weight");
assert.ok(page.includes("Propose un repas rassasiant adapté à mon objectif de perte de poids"),
  "Weight-loss suggestions must remain consistent with a loss goal");
assert.ok(page.includes("trainingGoal == 'hypertrophy'") && page.includes("objectif d’hypertrophie"),
  "Hypertrophy goals must receive hypertrophy-specific suggestions");
assert.ok(page.includes("trainingGoal == 'strength'") && page.includes("objectif de force"),
  "Strength goals must receive strength-specific suggestions");
assert.ok(page.includes("trainingGoal == 'fitness'") && page.includes("remise en forme"),
  "Fitness goals must receive fitness-specific suggestions");
assert.ok(page.includes("Propose un repas énergétique adapté à mon objectif de prise de poids"),
  "Weight-gain suggestions must remain consistent with a gain goal");
assert.ok(webSettings.includes(preferenceKey) && webChat.includes(preferenceKey),
  "Web settings and Web Assistant must use the same cross-client preference key");
assert.ok(page.includes("Pose ta question à Pace IA ou décris ce que tu veux enregistrer."),
  "Hiding suggestions must leave a neutral prompt instead of an empty screen");
assert.ok(page.includes("BorderRadius.circular(16)"),
  "Native AI messages and input must use the compact 16-point radius");

console.log("flutter-ai-suggestions-contract-test: PASS");
