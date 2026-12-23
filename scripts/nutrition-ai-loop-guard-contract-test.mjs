import assert from "node:assert/strict";
import fs from "node:fs";

const chat = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const coachStart = chat.indexOf("function coachTools(");
const foodStart = chat.indexOf("add_food: tool(", coachStart);
const foodEnd = chat.indexOf("add_health_sample: tool(", foodStart);
assert.ok(coachStart >= 0 && foodStart > coachStart && foodEnd > foodStart,
  "Coach Nutrition tool boundaries must remain identifiable");

const requestScope = chat.slice(coachStart, foodStart);
const foodTool = chat.slice(foodStart, foodEnd);
assert.match(requestScope, /let nutritionMutationClaimed = false/,
  "the one-shot guard must be scoped to one server request");
assert.match(foodTool, /if \(nutritionMutationClaimed\)[\s\S]*return \{ ok: false, message:/,
  "a second add_food call in the same request must be refused");
const claimIndex = foodTool.indexOf("nutritionMutationClaimed = true");
const firstAwaitIndex = foodTool.indexOf("await", claimIndex);
assert.ok(claimIndex >= 0 && firstAwaitIndex > claimIndex,
  "the mutation lock must be claimed synchronously before any await to block parallel tool calls");

assert.match(chat, /function latestUserMessageId\(messages: readonly unknown\[\]\)[\s\S]*role\?: unknown[\s\S]*id\?: unknown/,
  "the stable idempotency key must be derived from the latest user message ID");
assert.match(foodTool, /const baseKey = latestUserMessageId\(requestMessages\);[\s\S]*if \(!baseKey\) return/,
  "batch writes must fail closed when no stable user message ID is available");
assert.match(foodTool, /const messageKey = latestUserMessageId\(requestMessages\); if \(!messageKey\)[\s\S]*const toolCallId = await stableNutritionItemKey\(messageKey, input\)/,
  "single-item writes must fail closed without a stable message ID and use the content-based idempotency strategy");
assert.doesNotMatch(foodTool, /latestUserMessageId\(requestMessages\)[^;]*options\.toolCallId/,
  "Nutrition idempotency must never fall back to a transient model toolCallId");
assert.match(foodTool, /p_tool_call_id: toolCallId/,
  "the stable request key must reach the database idempotency RPC");

assert.match(foodTool, /items: z\.array\(z\.object\([\s\S]*\.max\(12\)\.optional\(\)/,
  "one request may batch up to twelve distinct dishes in one add_food call");

assert.match(foodTool, /name: z\.string\(\)\.trim\(\)\.min\(1\), meal: z\.string\(\)\.trim\(\)\.min\(1\)/,
  "batch dish names and meal labels must be trimmed and non-empty");

assert.match(foodTool, /superRefine\(\(input, ctx\) => \{[\s\S]*input\.operation !== "add" \|\| input\.items\?\.length[\s\S]*input\.name\.trim\(\)[\s\S]*input\.grams <= 0[\s\S]*value < 0/,
  "single-item adds must reject blank names, zero grams and negative macros before reaching the database");
assert.match(foodTool, /for \(const \[index, item\] of aggregateNutritionItems\(input\.items\)\.entries\(\)/,
  "distinct meals must be persisted from one batch tool call");
assert.match(chat, /async function stableNutritionItemKey[\s\S]*globalThis\.crypto\.subtle\.digest\("SHA-256"/,
  "Nutrition item idempotency must use a stable SHA-256 identity fingerprint");
const keyHelper = chat.slice(chat.indexOf("async function stableNutritionItemKey"), chat.indexOf("function aggregateNutritionItems"));
assert.match(keyHelper, /name: normalizeFoodName\(item\.name\)[\s\S]*meal: normalizeFoodName\(item\.meal\)/,
  "the idempotency identity must include the normalized dish and meal");
assert.doesNotMatch(keyHelper, /grams|components|macros|item\.kcal|item\.protein_g|item\.carbs_g|item\.fat_g/,
  "portion and macro estimates must not create new idempotency keys on model retries");
const aggregator = chat.slice(chat.indexOf("function aggregateNutritionItems"), chat.indexOf("function ", chat.indexOf("function aggregateNutritionItems") + 10));
assert.match(aggregator, /normalizeFoodName\(item\.name\)[\s\S]*normalizeFoodName\(item\.meal\)[\s\S]*current\.grams \+= item\.grams[\s\S]*current\.kcal \+= item\.kcal[\s\S]*current\.components =/,
  "repeated items with the same dish and meal must be combined with summed portions/macros and merged components");
assert.match(foodTool, /const itemKey = await stableNutritionItemKey\(baseKey, item\)[\s\S]*p_tool_call_id: itemKey/,
  "batch items must use content-based keys so model reordering cannot create duplicates");
assert.match(foodTool, /const baseKey = latestUserMessageId\(requestMessages\);[\s\S]*if \(!baseKey\) return/,
  "batch writes must fail closed when no stable user message ID is available");
assert.match(foodTool, /const messageKey = latestUserMessageId\(requestMessages\); if \(!messageKey\)[\s\S]*const toolCallId = await stableNutritionItemKey\(messageKey, input\)/,
  "single-item writes must fail closed without a stable message ID and use the content-based idempotency strategy");
assert.doesNotMatch(foodTool, /latestUserMessageId\(requestMessages\)[^;]*options\.toolCallId/,
  "Nutrition idempotency must never fall back to a transient model toolCallId");
assert.match(foodTool, /syncNutritionStateFromDb\(client, userId, date\)/,
  "successful batch rows must refresh the canonical Nutrition projection");
assert.match(chat, /plusieurs plats ou repas distincts[\s\S]*items[\s\S]*un seul appel add_food/,
  "the Coach instructions must tell the model to batch multiple dishes in one action");

assert.match(chat, /Ne fusionne jamais un nouvel ajout avec une entrée déjà enregistrée[\s\S]*Si le même plat est mentionné plusieurs fois dans le même message et le même repas[\s\S]*Les répétitions entre deux messages utilisateurs distincts restent deux ajouts distincts/i,
  "the append-only rule must distinguish duplicates within one message from intentional additions in later messages");

assert.match(chat, /prepareStep: \(\{ stepNumber, steps \}\) => \{[\s\S]*nutritionToolAlreadyAttempted[\s\S]*step\.toolCalls\.some\(\(toolCall\) => toolCall\.toolName === "add_food"\)[\s\S]*step\.toolResults\.some\(\(result\) => result\.toolName === "add_food"\)[\s\S]*activeTools:[\s\S]*name !== "add_food"/,
  "after any first add_food attempt, including an invalid input, future model steps must not be offered add_food");
assert.match(chat, /return output\.terminal === true/,
  "explicit terminal operations such as whole-day deletion must still stop the loop");
assert.doesNotMatch(chat, /return output\.idempotent === true \|\| output\.terminal === true/,
  "an idempotent replay must still allow the model to produce a user-facing final response");

console.log("nutrition-ai-loop-guard-contract-test: PASS");
