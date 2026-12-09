import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209204629_harden_health_e2ee_rpc_consent_and_payloads.sql",
  "utf8",
);
const secured = [
  "create_pairing_session",
  "join_pairing_session",
  "get_pairing_session",
  "confirm_pairing_session",
  "complete_pairing_session",
  "create_pairing_envelope",
  "migrate_health_legacy_chunk",
  "backfill_health_e2ee_dedupe_hashes",
];

assert.match(migration, /create or replace function public\.has_current_health_e2ee_consent\(\)[\s\S]*set search_path to ''/i);
assert.equal((migration.match(/if not public\.has_current_health_e2ee_consent\(\)/g) ?? []).length, 8,
  "every SECURITY DEFINER Health E2EE RPC must enforce current Health consent");
for (const name of secured) {
  assert.match(migration, new RegExp(`create or replace function public\\.${name}\\(`,"i"), `missing replacement for ${name}`);
}
assert.ok((migration.match(/set search_path to ''/gi) ?? []).length >= 9,
  "all replaced functions and the consent helper must pin an empty search_path");
assert.match(migration, /invalid pairing envelope size/i);
assert.match(migration, /invalid pairing key bundle/i);
assert.match(migration, /pg_catalog\.length\(p_envelope\) > 100000/i);
assert.match(migration, /migration payload too large/i);
assert.match(migration, /invalid encrypted sample nonce/i);
assert.match(migration, /pg_catalog\.length\(ciphertext_value\) > 2000000/i);
assert.match(migration, /backfill payload too large/i);
assert.doesNotMatch(migration, /grant execute[\s\S]*to anon/i);
assert.doesNotMatch(migration, /drop\s+table|delete\s+from/i);

console.log("Health E2EE RPC consent + payload contract: PASS");
