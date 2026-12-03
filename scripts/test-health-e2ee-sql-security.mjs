import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261115092542_repair_health_e2ee_legacy_map_idempotency_20261115.sql",
  "utf8",
);
const pairing = fs.readFileSync(
  "supabase/migrations/20261115102219_harden_e2ee_pairing_consent_and_inputs.sql",
  "utf8",
);
const bruteForceFix = fs.readFileSync(
  "supabase/migrations/20261115100111_fix_health_pairing_pgcrypto_search_path.sql",
  "utf8",
);
const internalSearchPath = fs.readFileSync(
  "supabase/migrations/20261115100928_harden_internal_security_definer_search_paths.sql",
  "utf8",
);

assert.match(migration, /p_records is null or jsonb_typeof\(p_records\) is distinct from 'array'/i);
assert.match(migration, /jsonb_array_length\(p_records\) > 100/i);
assert.match(migration, /legacy\.user_id = auth\.uid\(\)/i);
assert.match(migration, /existing_map_user <> auth\.uid\(\)/i);
assert.match(migration, /on conflict \(user_id, dedupe_hash\) do nothing/i);
assert.match(migration, /revoke all on function public\.migrate_health_legacy_chunk\(jsonb\) from public/i);
assert.match(migration, /grant execute on function public\.migrate_health_legacy_chunk\(jsonb\) to authenticated/i);

assert.match(pairing, /create or replace function public\.create_pairing_session/i);
assert.match(pairing, /create or replace function public\.join_pairing_session/i);
assert.match(pairing, /create or replace function public\.confirm_pairing_session/i);
assert.match(pairing, /create or replace function public\.create_pairing_envelope/i);
assert.match(pairing, /create or replace function public\.complete_pairing_session/i);
assert.match(pairing, /create or replace function public\.get_pairing_session/i);
assert.equal(
  (pairing.match(/^CREATE OR REPLACE FUNCTION public\./gim) ?? []).length,
  6,
  "pairing migration must define exactly the six expected RPC functions once",
);
assert.ok(
  pairing.includes("if p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}assert.ok((pairing.match(/set search_path to ''/gi) ?? []).length >= 6);
assert.ok((pairing.match(/has_current_health_e2ee_consent\(\)/gi) ?? []).length >= 6);
assert.match(pairing, /p_challenge is null or length\(p_challenge\) < 1 or length\(p_challenge\) > 256/i);
assert.match(pairing, /p_envelope is null or length\(p_envelope\) < 1 or length\(p_envelope\) > 100000/i);
assert.match(pairing, /p_key_version is null or p_key_version < 1 or p_key_version > 100/i);
assert.match(pairing, /p_algorithm is distinct from 'ECDH-P256\/HKDF-SHA256\/AES-256-KW'/i);

const invalidSecretBranch = bruteForceFix.slice(
  bruteForceFix.indexOf("if encode(extensions.digest"),
  bruteForceFix.indexOf("if jsonb_typeof(p_ephemeral_pub)", bruteForceFix.indexOf("if encode(extensions.digest")),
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
  assert.ok(
    internalSearchPath.includes(`alter function public.${fn}()`) ||
      (fn === "delete_user_data" && internalSearchPath.includes("alter function public.delete_user_data(uuid)")),
    `internal search_path hardening must target existing function ${fn}`,
  );
}
assert.doesNotMatch(internalSearchPath, /alter function public\.handle_new_user\(\)/i);

console.log("Health E2EE SQL security boundary contract: PASS");
 then"),
  "pairing secret hash must retain strict SHA-256 hex validation",
);
assert.equal((pairing.match(/p_challenge is null/g) ?? []).length, 1);
assert.equal((pairing.match(/p_envelope is null/g) ?? []).length, 1);
assert.ok((pairing.match(/security definer/gi) ?? []).length >= 6);
assert.ok((pairing.match(/set search_path to ''/gi) ?? []).length >= 6);
assert.ok((pairing.match(/has_current_health_e2ee_consent\(\)/gi) ?? []).length >= 6);
assert.match(pairing, /p_challenge is null or length\(p_challenge\) < 1 or length\(p_challenge\) > 256/i);
assert.match(pairing, /p_envelope is null or length\(p_envelope\) < 1 or length\(p_envelope\) > 100000/i);
assert.match(pairing, /p_key_version is null or p_key_version < 1 or p_key_version > 100/i);
assert.match(pairing, /p_algorithm is distinct from 'ECDH-P256\/HKDF-SHA256\/AES-256-KW'/i);

const invalidSecretBranch = bruteForceFix.slice(
  bruteForceFix.indexOf("if encode(extensions.digest"),
  bruteForceFix.indexOf("if jsonb_typeof(p_ephemeral_pub)", bruteForceFix.indexOf("if encode(extensions.digest")),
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
  assert.ok(
    internalSearchPath.includes(`alter function public.${fn}()`) ||
      (fn === "delete_user_data" && internalSearchPath.includes("alter function public.delete_user_data(uuid)")),
    `internal search_path hardening must target existing function ${fn}`,
  );
}
assert.doesNotMatch(internalSearchPath, /alter function public\.handle_new_user\(\)/i);

console.log("Health E2EE SQL security boundary contract: PASS");
