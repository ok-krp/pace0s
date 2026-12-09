import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209203000_revoke_anonymous_legacy_rpc.sql",
  "utf8",
);

assert.match(migration, /has_current_health_e2ee_consent\(\)[\s\S]*from public, anon/i);
assert.match(migration, /has_current_health_e2ee_consent\(\)[\s\S]*to authenticated, service_role/i);
assert.match(migration, /insert_coach_ai_food_idempotent\([\s\S]*\) from public, anon/i);
assert.match(migration, /insert_coach_ai_food_idempotent\([\s\S]*\) to authenticated, service_role/i);
assert.doesNotMatch(migration, /grant execute[\s\S]*to anon/i);
assert.doesNotMatch(migration, /drop\s+function|drop\s+table|delete\s+from/i);

console.log("anonymous legacy RPC contract: PASS");
