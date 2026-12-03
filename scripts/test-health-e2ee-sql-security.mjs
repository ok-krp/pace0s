import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261203210001_repair_health_e2ee_legacy_map_idempotency.sql",
  "utf8",
);
const workspaceMigration = fs.readFileSync(
  "supabase/migrations/20261203210002_account_deletion_shared_workspace_safety.sql",
  "utf8",
);
const earlyPairingFix = fs.readFileSync(
  "supabase/migrations/20261203210004_fix_health_pairing_bruteforce_attempt_persistence.sql",
  "utf8",
);
const pairingSearchPathFix = fs.readFileSync(
  "supabase/migrations/20261203210005_fix_health_pairing_pgcrypto_search_path.sql",
  "utf8",
);
const pairing = fs.readFileSync(
  "supabase/migrations/20261203210008_harden_e2ee_pairing_consent_and_inputs.sql",
  "utf8",
);
const internalSearchPath = fs.readFileSync(
  "supabase/migrations/20261203210007_harden_internal_security_definer_search_paths.sql",
  "utf8",
);
const coachFoodMigration = fs.readFileSync(
  "supabase/migrations/20261203210009_fix_coach_ai_food_conversation_ownership.sql",
  "utf8",
);
const consentMigration = fs.readFileSync(
  "supabase/migrations/20261203210006_harden_consent_and_deletion_request_inputs.sql",
  "utf8",
);
const legalFunctions = fs.readFileSync("src/lib/legal.functions.ts", "utf8");

assert.match(migration, /p_records is null or jsonb_typeof\(p_records\) is distinct from 'array'/i);
assert.match(migration, /jsonb_array_length\(p_records\) > 100/i);
assert.match(migration, /legacy\.user_id = auth\.uid\(\)/i);
assert.match(migration, /existing_map_user <> auth\.uid\(\)/i);
assert.match(migration, /on conflict \(user_id, dedupe_hash\) do nothing/i);
assert.match(migration, /revoke all on function public\.migrate_health_legacy_chunk\(jsonb\) from public/i);
assert.match(migration, /grant execute on function public\.migrate_health_legacy_chunk\(jsonb\) to authenticated/i);

assert.match(workspaceMigration, /on delete set null/i);
assert.match(workspaceMigration, /on delete restrict/i);
assert.match(workspaceMigration, /create or replace function public\.prepare_account_deletion/i);
assert.match(workspaceMigration, /revoke all on function public\.prepare_account_deletion\(uuid\) from public, anon, authenticated/i);
assert.match(workspaceMigration, /grant execute on function public\.prepare_account_deletion\(uuid\) to service_role/i);
assert.match(workspaceMigration, /create or replace function public\.claim_account_deletion_request/i);
assert.match(workspaceMigration, /pg_catalog\.pg_advisory_xact_lock/i);
assert.match(workspaceMigration, /pg_catalog\.hashtextextended\(p_user_id::text, 0\)/i);
assert.match(workspaceMigration, /status in \('pending', 'processing'\)/i);
assert.match(workspaceMigration, /v_updated_at > now\(\) - interval '30 minutes'/i);
assert.match(workspaceMigration, /revoke all on function public\.claim_account_deletion_request\(uuid\) from public, anon, authenticated/i);
assert.match(workspaceMigration, /grant execute on function public\.claim_account_deletion_request\(uuid\) to service_role/i);

assert.match(earlyPairingFix, /extensions\.digest\(convert_to\(p_secret_plaintext, 'UTF8'\), 'sha256'\)/i);
assert.doesNotMatch(earlyPairingFix, /set status = 'expired'/i);
assert.match(pairingSearchPathFix, /extensions\.digest\(convert_to\(p_secret_plaintext, 'UTF8'\), 'sha256'\)/i);
assert.match(pairingSearchPathFix, /extensions\.gen_random_bytes\(32\)/i);

assert.match(pairing, /create or replace function public\.create_pairing_session/i);
assert.match(pairing, /create or replace function public\.join_pairing_session/i);
assert.match(pairing, /create or replace function public\.confirm_pairing_session/i);
assert.match(pairing, /create or replace function public\.create_pairing_envelope/i);
assert.match(pairing, /create or replace function public\.complete_pairing_session/i);
assert.match(pairing, /create or replace function public\.get_pairing_session/i);
assert.equal(
  (pairing.match(/^CREATE OR REPLACE FUNCTION public\./gim) ?? []).length,
  6,
  "pairing migration must define exactly six functions once",
);
assert.ok(
  pairing.includes("if p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then"),
  "pairing secret hash must retain strict SHA-256 hex validation",
);
assert.equal((pairing.match(/p_challenge is null/g) ?? []).length, 1);
assert.equal((pairing.match(/p_envelope is null/g) ?? []).length, 1);
assert.equal(
  (pairing.match(/p_ephemeral_pub is null or jsonb_typeof\(p_ephemeral_pub\) is distinct from 'object'/g) ?? []).length,
  2,
  "initiator and recipient ephemeral keys must reject SQL NULL",
);
assert.ok((pairing.match(/security definer/gi) ?? []).length >= 6);
assert.ok((pairing.match(/set search_path to ''/gi) ?? []).length >= 6);
assert.ok((pairing.match(/has_current_health_e2ee_consent\(\)/gi) ?? []).length >= 6);
assert.match(pairing, /p_challenge is null or length\(p_challenge\) < 1 or length\(p_challenge\) > 256/i);
assert.match(pairing, /p_envelope is null or length\(p_envelope\) < 1 or length\(p_envelope\) > 100000/i);
assert.match(pairing, /p_key_version is null or p_key_version < 1 or p_key_version > 100/i);
assert.match(pairing, /p_algorithm is distinct from 'ECDH-P256\/HKDF-SHA256\/AES-256-KW'/i);

const invalidSecretBranch = pairingSearchPathFix.slice(
  pairingSearchPathFix.indexOf("if encode(extensions.digest"),
  pairingSearchPathFix.indexOf(
    "if jsonb_typeof(p_ephemeral_pub)",
    pairingSearchPathFix.indexOf("if encode(extensions.digest"),
  ),
);
assert.ok(invalidSecretBranch.includes("attempt_count = v_attempt"));
assert.ok(invalidSecretBranch.includes("status = case"));
assert.match(invalidSecretBranch, /-- Do not raise here: an uncaught exception would roll back attempt_count\.[\s\S]*return;/);
assert.doesNotMatch(invalidSecretBranch, /raise exception/i);

for (const fn of [
  "delete_temporary_workout_after_finish",
  "delete_user_data",
  "prevent_audit_log_mutation",
  "set_deletion_request_updated_at",
  "sync_sport_user_state",
  "touch_ai_provider_secret_updated_at",
]) {
  const alterStatement = "alter function public." + fn + "()";
  const deleteUserDataStatement = "alter function public.delete_user_data(uuid)";
  assert.ok(
    internalSearchPath.includes(alterStatement) ||
      (fn === "delete_user_data" && internalSearchPath.includes(deleteUserDataStatement)),
    "internal search_path hardening must target existing function " + fn,
  );
}
assert.doesNotMatch(internalSearchPath, /alter function public\.handle_new_user\(\)/i);

assert.match(coachFoodMigration, /create or replace function public\.insert_coach_ai_food_idempotent_v2/i);
assert.match(coachFoodMigration, /set search_path to ''/i);
assert.match(coachFoodMigration, /p_user_id is distinct from auth\.uid\(\)/i);
assert.match(coachFoodMigration, /c\.id = p_conversation_id\s+and c\.user_id = auth\.uid\(\)/i);
assert.doesNotMatch(coachFoodMigration, /alter function public\.insert_coach_ai_food_idempotent_v2/i);

assert.match(consentMigration, /new\.created_at := clock_timestamp\(\)/i);
assert.match(
  consentMigration,
  /grant insert \(user_id, consent_type, granted, legal_version, policy_version\)[\s\S]*on public\.consent_records to authenticated/i,
);
assert.match(legalFunctions, /rpc\(\s*"save_legal_consent_atomic"/);
assert.doesNotMatch(legalFunctions, /from\("consent_records"\)\.insert\(/);
const saveLegalConsentStart = legalFunctions.indexOf("export const saveLegalConsent =");
assert.ok(saveLegalConsentStart >= 0, "legal consent save handler must exist");
const saveLegalConsentHandler = legalFunctions.slice(saveLegalConsentStart);
assert.match(saveLegalConsentHandler, /rpc\(\s*"save_legal_consent_atomic"/);
assert.doesNotMatch(saveLegalConsentHandler, /created_at\s*:/, "client must not submit the server-owned consent timestamp");

console.log("Health E2EE SQL security boundary contract: PASS");
