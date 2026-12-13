import assert from "node:assert/strict";
import fs from "node:fs";

const chat = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const dailyChat = fs.readFileSync("src/components/NutritionDailyAiChat.tsx", "utf8");
const generalChat = fs.readFileSync("src/routes/ai.$agentType.$conversationId.tsx", "utf8");
const consent = fs.readFileSync("src/lib/ai-consent.server.ts", "utf8");
const migrations = fs.readdirSync("supabase/migrations").filter((name) => name.includes("fix_coach_ai_food_rpc_security"));

assert.match(chat, /function deterministicCoachFoodId/);
assert.match(chat, /createHash\("sha256"\)/);
assert.match(chat, /from\("food_log"\)\.upsert\([\s\S]*?ignoreDuplicates: true/);
assert.match(chat, /source: "manual"/);
assert.match(chat, /ai_origin: "coach_ai"/);
assert.match(chat, /hasCurrentCloudSyncConsent\(client, userId\)/);
assert.match(chat, /input\.grams <= 0/);
assert.match(chat, /ai_conversation_id: conversationId/);
assert.match(chat, /ignoreDuplicates: true/);
assert.doesNotMatch(chat, /rpc\("insert_coach_ai_food_idempotent"/);
assert.match(chat, /normalizeChatLocalDate\(body\.localDate\)/);
assert.ok(chat.includes("!/^\\d{4}-\\d{2}-\\d{2}$/.test(value)"), "server date validator must accept YYYY-MM-DD values");
assert.doesNotMatch(chat, /\\\\\\\\d\{4\}-\\\\\\\\d\{2\}-\\\\\\\\d\{2\}/, "server date validator must not be double escaped");
assert.match(dailyChat, /nutritionLogMode: true, localDate: day/);
assert.match(generalChat, /const localDate = todayKey\(\)/);
assert.match(generalChat, /body: \{ conversationId, agentType, ephemeral, localDate \}/);
assert.match(generalChat, /localDate: todayKey\(\)/, "each chat request must refresh its local calendar date");
assert.match(chat, /contextForCoach\(client, userId, preferences\.permissions, localDate\)/);
assert.match(chat, /const today = localDate/);
assert.match(chat, /if \(!\(await hasCurrentCloudSyncConsent\(client, userId\)\)\)/);
assert.match(consent, /export async function hasCurrentCloudSyncConsent/);
assert.equal(migrations.length, 0, "the obsolete Coach RPC migration must not remain pending");

console.log("coach-food-write-contract-test: PASS");
