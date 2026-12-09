import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209195500_fix_health_e2ee_pairing_crypto_search_path.sql",
  "utf8",
);

assert.match(migration, /create or replace function public\.join_pairing_session/);
assert.match(migration, /create or replace function public\.complete_pairing_session/);
assert.equal((migration.match(/set search_path = ''/g) ?? []).length, 2);
assert.match(migration, /extensions\.digest\(pg_catalog\.convert_to\(p_secret_plaintext, 'UTF8'\), 'sha256'\)/);
assert.match(migration, /extensions\.digest\(extensions\.gen_random_bytes\(32\), 'sha256'\)/);
assert.match(migration, /and user_id = auth\.uid\(\)/);
assert.match(migration, /and recipient_device_id = p_recipient_device_id/);
assert.doesNotMatch(migration, /(?<![.\w])digest\s*\(/, "pgcrypto digest calls must be schema-qualified with search_path pinned empty");
assert.doesNotMatch(migration, /(?<![.\w])gen_random_bytes\s*\(/, "pgcrypto random-byte calls must be schema-qualified with search_path pinned empty");

console.log("health E2EE pairing crypto search_path contract: PASS");
