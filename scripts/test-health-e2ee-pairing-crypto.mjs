import assert from "node:assert/strict";
import fs from "node:fs";

const cryptoFix = fs.readFileSync(
  "supabase/migrations/20261209195500_fix_health_e2ee_pairing_crypto_search_path.sql",
  "utf8",
);
const joinHardening = fs.readFileSync(
  "supabase/migrations/20261209201500_harden_health_e2ee_pairing_join.sql",
  "utf8",
);
const healthFunctions = fs.readFileSync("src/lib/health.functions.ts", "utf8");
const supabaseTypes = fs.readFileSync("src/integrations/supabase/types.ts", "utf8");
const flutterPairing = fs.readFileSync("pace_flutter/lib/core/security/health_e2ee_pairing.dart", "utf8");

assert.match(cryptoFix, /create or replace function public\\.join_pairing_session/);
assert.match(cryptoFix, /create or replace function public\\.complete_pairing_session/);
assert.equal((cryptoFix.match(/set search_path = ''/g) ?? []).length, 2);
assert.match(cryptoFix, /extensions\\.digest\\(pg_catalog\\.convert_to\\(p_secret_plaintext, 'UTF8'\\), 'sha256'\\)/);
assert.match(cryptoFix, /extensions\\.digest\\(extensions\\.gen_random_bytes\\(32\\), 'sha256'\\)/);
assert.doesNotMatch(cryptoFix, /(?<![.\\w])digest\\s*\\(/, "pgcrypto digest calls must be schema-qualified with search_path pinned empty");
assert.doesNotMatch(cryptoFix, /(?<![.\\w])gen_random_bytes\\s*\\(/, "pgcrypto random-byte calls must be schema-qualified with search_path pinned empty");

assert.match(joinHardening, /drop function public\\.join_pairing_session\\(uuid,text,uuid,jsonb\\)/);
assert.match(joinHardening, /function public\\.join_pairing_session[\\s\\S]*returns boolean/);
assert.match(joinHardening, /p_secret_plaintext is null[\\s\\S]*p_secret_plaintext !~ '\\^\\[A-Za-z0-9_-\\]\\{43\\}\\$'/);
assert.match(joinHardening, /set attempt_count = v_attempt[\\s\\S]*return false/);
assert.match(joinHardening, /p_ephemeral_pub is null/);
assert.match(joinHardening, /p_challenge is null[\\s\\S]*43/);
assert.match(joinHardening, /revoke all on function public\\.join_pairing_session\\(uuid,text,uuid,jsonb\\) from public/);
assert.match(healthFunctions, /secret_plaintext: z\\.string\\(\\)\\.regex\\(\\/\\^\\[A-Za-z0-9_-\\]\\{43\\}\\$\\/\\)/);
assert.match(healthFunctions, /joined !== true/);
assert.match(supabaseTypes, /join_pairing_session:[\\s\\S]*Returns: boolean/);
assert.match(flutterPairing, /if \\(joined != true\\)/);

console.log("health E2EE pairing crypto and brute-force contract: PASS");
