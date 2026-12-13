import assert from "node:assert/strict";
import fs from "node:fs";

const chat = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const dailyChat = fs.readFileSync("src/components/NutritionDailyAiChat.tsx", "utf8");
const generalChat = fs.readFileSync("src/routes/ai.$agentType.$conversationId.tsx", "utf8");
const consent = fs.readFileSync("src/lib/ai-consent.server.ts", "utf8");
const migrations = fs.readdirSync("supabase/migrations").filter((name) => name.includes("fix_coach_ai_food_rpc_security"));

assert.match(chat, /rpc\("insert_coach_ai_food_idempotent_v2"/);
assert.match(chat, /p_meta: meta/);
assert.match(chat, /ai_origin: "coach_ai"/);
assert.match(chat, /hasCurrentCloudSyncConsent\(client, userId\)/);
assert.match(chat, /\(data as \{ accepted\?: unknown \}\)\.accepted === true/, "Coach state writes must inspect the server-ordered RPC result");
assert.match(chat, /for \(let attempt = 0; attempt < 4; attempt \+= 1\)/, "Coach state mirrors must retry bounded monotonic-write conflicts");
assert.match(chat, /async function syncNutritionStateFromDb[\s\S]*readCanonicalDay[\s\S]*reconcileItems[\s\S]*latestTotals\[day\]/, "Nutrition projection retries must preserve the latest other-day state and re-read canonical food_log");
assert.match(chat, /Écriture concurrente refusée pour/);
assert.match(chat, /const isFoodLogUuid = \(id: unknown\)/);
assert.match(chat, /legacyRows = previousDay\.filter\(\(item\) => !isFoodLogUuid\(item\.id\)\)/, "Coach Nutrition snapshots must retain legacy non-UUID native entries");
assert.match(chat, /latestItemsForTotals = await readUserState\(client, userId, "pace\.nutrition\.items"\)/, "totals retries must use the latest full item snapshot");
assert.match(chat, /input\.grams <= 0/);
assert.match(chat, /ai_conversation_id: conversationId/);
assert.doesNotMatch(chat, /createHash\("sha256"\)/);
assert.doesNotMatch(chat, /rpc\("insert_coach_ai_food_idempotent"\)/);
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
