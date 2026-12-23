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
const firstAwaitIndex = foodTool.indexOf("await");
assert.ok(claimIndex >= 0 && firstAwaitIndex > claimIndex,
  "the mutation lock must be claimed synchronously before any await to block parallel tool calls");

assert.match(chat, /function latestUserMessageId\(messages: readonly unknown\[\]\)[\s\S]*role\?: unknown[\s\S]*id\?: unknown/,
  "the stable idempotency key must be derived from the latest user message ID");
assert.match(foodTool, /latestUserMessageId\(requestMessages\) \?\? options\.toolCallId/,
  "the stable message ID must take precedence over a transient model toolCallId");
assert.match(foodTool, /p_tool_call_id: toolCallId/,
  "the stable request key must reach the database idempotency RPC");

assert.match(chat, /prepareStep: \(\{ stepNumber, steps \}\) => \{[\s\S]*nutritionToolAlreadyRan[\s\S]*step\.toolResults\.some\(\(result\) => result\.toolName === "add_food"\)[\s\S]*activeTools:[\s\S]*name !== "add_food"/,
  "after the first add_food result, future model steps must not be offered add_food");
assert.match(chat, /return output\.terminal === true/,
  "explicit terminal operations such as whole-day deletion must still stop the loop");
assert.doesNotMatch(chat, /return output\.idempotent === true \|\| output\.terminal === true/,
  "an idempotent replay must still allow the model to produce a user-facing final response");

console.log("nutrition-ai-loop-guard-contract-test: PASS");
