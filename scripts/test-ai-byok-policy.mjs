import fs from "node:fs";
import assert from "node:assert/strict";

const provider = fs.readFileSync("src/lib/ai-provider.server.ts", "utf8");
const chat = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const chatUi = fs.readFileSync("src/routes/ai.$agentType.$conversationId.tsx", "utf8");
const settings = fs.readFileSync("src/components/AiSettings.tsx", "utf8");
const migration = fs.readFileSync("supabase/migrations/20260821103000_ai_byok.sql", "utf8");
const aiConsent = fs.readFileSync("src/lib/ai-consent.server.ts", "utf8");
const cloudSyncConsentMigration = fs.readFileSync("supabase/migrations/20261209202411_require_cloud_sync_consent_for_ai_food.sql", "utf8");

for (const name of ["openai", "anthropic", "gemini", "openrouter", "custom"]) {
  assert.match(provider, new RegExp(String.raw`\b${name}\b`), `${name} provider missing`);
}
assert.match(provider, /aes-256-gcm/, "BYOK secrets must use authenticated encryption");
assert.match(provider, /encrypted_api_key/, "encrypted secret column missing");
assert.match(provider, /supabaseAdmin/, "BYOK secrets must use the server-only Supabase admin client");
assert.doesNotMatch(provider, /localStorage/, "BYOK secrets must not use localStorage");
assert.match(provider, /eq\("user_id", userId\)/, "BYOK secret reads must be scoped to the authenticated user");
assert.match(provider, /decryptApiKey\(secret\.encrypted_api_key\)/, "BYOK secret must be decrypted server-side only");
assert.match(provider, /PACE_BYOK_ENCRYPTION_KEY/, "BYOK encryption must use the dedicated environment secret");
assert.doesNotMatch(chat, /GEMINI_API_KEY/, "chat handler must not bypass provider selection with a hard-coded Gemini key");
assert.match(chat, /getAiRuntimeConfig/, "chat handler must resolve its provider at runtime");
assert.match(chat, /toUIMessageStreamResponse\(\{\s*originalMessages:\s*windowed/, "UI stream must receive original messages so approved tools from the previous turn can be resolved");
assert.match(chat, /async function persistAssistantMessages/, "assistant message persistence must handle tool approval continuations");
assert.match(chat, /originalById\.get\(message\.id\)/, "assistant persistence must detect updated historical tool messages");
assert.match(chat, /from\("ai_messages"\)\.update\(values\)/, "updated historical tool messages must be persisted instead of remaining approval-pending");
assert.match(chatUi, /state === "output-error"/, "tool execution errors must be shown as failures rather than perpetual loading");
assert.match(chatUi, /state === "output-denied"/, "denied tool calls must be shown as denied rather than perpetual loading");
assert.match(chatUi, /output\?\.ok === false/, "tools returning ok:false must not be rendered as successful");
assert.match(provider, /source !== "pace" && source !== "byok"/, "provider resolver must reject unsupported sources and preserve the explicit BYOK path");
assert.match(settings, /Cloud — ma clé API/, "BYOK UI option missing");
assert.match(settings, /Tester la connexion/, "connection test UI missing");
assert.match(settings, /Supprimer la clé/, "key deletion UI missing");
assert.match(migration, /ai_provider_secrets/, "secret table migration missing");
assert.match(migration, /ROW LEVEL SECURITY/, "secret table RLS missing");
assert.match(migration, /REVOKE ALL ON TABLE public\.ai_provider_secrets FROM anon, authenticated/, "browser roles must not access BYOK secrets");
assert.match(migration, /GRANT ALL ON TABLE public\.ai_provider_secrets TO service_role/, "service role access missing");
assert.match(migration, /encrypted_api_key/, "secret encryption storage missing");
assert.match(aiConsent, /hasCurrentCloudSyncConsent/, "server must resolve current cloud-sync consent");
assert.match(chat, /hasCurrentCloudSyncConsent\(client, userId\)/, "Nutrition AI actions must check cloud-sync consent before reading or writing food_log");
assert.ok(chat.includes("let nutritionCloudSyncAllowed = false;"), "Nutrition context must default to denied");
assert.ok(chat.includes("nutritionCloudSyncAllowed = await hasCurrentCloudSyncConsent(client, userId);"), "Nutrition context requires current cloud-sync consent");
assert.ok(chat.includes("if (nutritionCloudSyncAllowed) jobs.push("), "Nutrition data reads are gated by consent");
assert.ok(chat.includes("cloud-sync consent lookup failed; skipping Nutrition context"), "a consent lookup failure must fail closed for Nutrition without disabling unrelated Coach context");
assert.match(cloudSyncConsentMigration, /opts @> '\{"sync_cloud": true\}'::jsonb/, "AI food RPC must enforce current sync_cloud consent at the database boundary");
assert.match(cloudSyncConsentMigration, /cloud sync consent required/, "AI food RPC must reject cloud writes without consent");

console.log("BYOK policy checks passed");
