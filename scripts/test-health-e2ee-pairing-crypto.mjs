import assert from "node:assert/strict";
import fs from "node:fs";

const cryptoFix = fs.readFileSync(
  "supabase/migrations/20261209200208_fix_health_e2ee_pairing_crypto_search_path.sql",
  "utf8",
);
const joinHardening = fs.readFileSync(
  "supabase/migrations/20261209200405_harden_health_e2ee_pairing_join.sql",
  "utf8",
);
const aclFix = fs.readFileSync("supabase/migrations/20261209200435_revoke_anon_health_pairing_join.sql", "utf8");
const rotationHardening = fs.readFileSync("supabase/migrations/20261209200530_pin_health_key_rotation_search_path.sql", "utf8");
const schemaReload = fs.readFileSync("supabase/migrations/20261209200605_reload_postgrest_pairing_schema.sql", "utf8");
const healthFunctions = fs.readFileSync("src/lib/health.functions.ts", "utf8");
const supabaseTypes = fs.readFileSync("src/integrations/supabase/types.ts", "utf8");
const flutterPairing = fs.readFileSync("pace_flutter/lib/core/security/health_e2ee_pairing.dart", "utf8");

assert.ok(cryptoFix.includes("create or replace function public.join_pairing_session"));
assert.ok(cryptoFix.includes("create or replace function public.complete_pairing_session"));
assert.equal((cryptoFix.match(/set search_path = ''/g) ?? []).length, 2);
assert.ok(cryptoFix.includes("extensions.digest(pg_catalog.convert_to(p_secret_plaintext, 'UTF8'), 'sha256')"));
assert.ok(cryptoFix.includes("extensions.digest(extensions.gen_random_bytes(32), 'sha256')"));
const unqualifiedCrypto = cryptoFix
  .replaceAll("extensions.digest(", "")
  .replaceAll("extensions.gen_random_bytes(", "");
assert.ok(!unqualifiedCrypto.includes("digest("), "pgcrypto digest calls must be schema-qualified");
assert.ok(!unqualifiedCrypto.includes("gen_random_bytes("), "pgcrypto random-byte calls must be schema-qualified");

assert.ok(joinHardening.includes("drop function public.join_pairing_session(uuid,text,uuid,jsonb)"));
assert.ok(joinHardening.includes(") returns boolean"));
assert.ok(joinHardening.includes("p_secret_plaintext is null"));
assert.ok(joinHardening.includes("p_secret_plaintext !~ '^[A-Za-z0-9_-]{43}$'"));
assert.ok(joinHardening.includes("set attempt_count = v_attempt"));
assert.ok(joinHardening.includes("return false;"), "failed pairing attempts must commit their counter before returning");
assert.ok(joinHardening.includes("p_ephemeral_pub is null"));
assert.ok(joinHardening.includes("p_challenge is null"));
assert.ok(joinHardening.includes("revoke all on function public.join_pairing_session(uuid,text,uuid,jsonb) from anon, public"));
assert.ok(aclFix.includes("revoke all on function public.join_pairing_session(uuid,text,uuid,jsonb) from anon, public"));
assert.ok(aclFix.includes("grant execute on function public.join_pairing_session(uuid,text,uuid,jsonb) to authenticated"));
assert.ok(healthFunctions.includes("secret_plaintext: z.string().regex(/^[A-Za-z0-9_-]{43}$/)"));
assert.ok(healthFunctions.includes("challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/)"));
assert.ok(healthFunctions.includes("x: z.string().regex(/^[A-Za-z0-9_-]{43}$/)"));
assert.ok(healthFunctions.includes("y: z.string().regex(/^[A-Za-z0-9_-]{43}$/)"));
assert.ok(healthFunctions.includes("joined !== true"));
assert.ok(supabaseTypes.includes("join_pairing_session:") && supabaseTypes.includes("Returns: boolean"));
assert.ok(flutterPairing.includes("if (joined != true)"));
assert.ok(rotationHardening.includes("set search_path = ''"));
assert.ok(rotationHardening.includes("public.health_e2ee_key_versions"));
assert.ok(rotationHardening.includes("pg_catalog.now()"));
assert.ok(schemaReload.includes("notify pgrst, 'reload schema'"));

console.log("health E2EE pairing crypto and brute-force contract: PASS");
