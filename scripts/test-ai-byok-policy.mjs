import fs from "node:fs";
import assert from "node:assert/strict";

const provider = fs.readFileSync("src/lib/ai-provider.server.ts", "utf8");
const chat = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const settings = fs.readFileSync("src/components/AiSettings.tsx", "utf8");
const migration = fs.readFileSync("supabase/migrations/20260821103000_ai_byok.sql", "utf8");

for (const name of ["openai", "anthropic", "gemini", "openrouter", "custom"]) {
  assert.match(provider, new RegExp(String.raw`\b${name}\b`), `${name} provider missing`);
}
assert.match(provider, /aes-256-gcm/, "BYOK secrets must use authenticated encryption");
assert.match(provider, /encrypted_api_key/, "encrypted secret column missing");
assert.match(provider, /supabaseAdmin/, "BYOK secrets must use the server-only Supabase admin client");
assert.match(provider, /SUPABASE_SECRET_KEY \|\| process\.env\.SUPABASE_SERVICE_ROLE_KEY/, "BYOK must guard privileged access when Preview has no server secret");
assert.match(provider, /backend serveur dédié/, "BYOK must fail with an explicit isolation explanation in Preview");
assert.match(provider, /placeholder/, "Pace IA must reject placeholder Gemini credentials before making provider calls");
assert.match(provider, /Pace IA Cloud n’est pas configurée sur cet environnement/, "Pace IA must return an actionable preview configuration error");
assert.doesNotMatch(provider, /localStorage/, "BYOK secrets must not use localStorage");
assert.doesNotMatch(chat, /GEMINI_API_KEY/, "chat handler must not bypass provider selection with a hard-coded Gemini key");
assert.match(chat, /getAiRuntimeConfig/, "chat handler must resolve its provider at runtime");
assert.match(provider, /source: "byok" as const/, "runtime configuration must identify BYOK as its selected source");
assert.match(chat, /runtime\.gateway\(runtime\.model\)/, "chat handler must execute the gateway selected by the runtime configuration");
assert.match(settings, /Cloud — ma clé API/, "BYOK UI option missing");
assert.match(settings, /Tester la connexion/, "connection test UI missing");
assert.match(settings, /Supprimer la clé/, "key deletion UI missing");
assert.match(migration, /ai_provider_secrets/, "secret table migration missing");
assert.match(migration, /ROW LEVEL SECURITY/, "secret table RLS missing");
assert.match(migration, /REVOKE ALL ON TABLE public\.ai_provider_secrets FROM anon, authenticated/, "browser roles must not access BYOK secrets");
assert.match(migration, /GRANT ALL ON TABLE public\.ai_provider_secrets TO service_role/, "service role access missing");
assert.match(migration, /encrypted_api_key/, "secret encryption storage missing");

console.log("BYOK policy checks passed");
