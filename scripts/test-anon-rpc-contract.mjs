import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209203000_revoke_anonymous_legacy_rpc.sql",
  "utf8",
);
const defaultAclMigration = fs.readFileSync(
  "supabase/migrations/20261209203500_revoke_anon_default_privileges.sql",
  "utf8",
);
const publicFunctionAclMigration = fs.readFileSync(
  "supabase/migrations/20261209204000_revoke_public_function_execute.sql",
  "utf8",
);

assert.match(migration, /has_current_health_e2ee_consent\(\)[\s\S]*from public, anon/i);
assert.match(migration, /has_current_health_e2ee_consent\(\)[\s\S]*to authenticated, service_role/i);
assert.match(migration, /insert_coach_ai_food_idempotent\([\s\S]*\) from public, anon/i);
assert.match(migration, /insert_coach_ai_food_idempotent\([\s\S]*\) to authenticated, service_role/i);
assert.doesNotMatch(migration, /grant execute[\s\S]*to anon/i);
assert.ok(defaultAclMigration.includes("revoke execute on all functions in schema public from anon"));
assert.ok(defaultAclMigration.includes("revoke all on all sequences in schema public from anon"));
assert.ok(defaultAclMigration.includes("alter default privileges in schema public"));
assert.ok(defaultAclMigration.includes("revoke all on tables from anon"));
assert.ok(defaultAclMigration.includes("revoke all on sequences from anon"));
assert.ok(defaultAclMigration.includes("revoke execute on functions from anon"));
assert.ok(publicFunctionAclMigration.includes("revoke execute on all functions in schema public from public, anon"));
assert.ok(publicFunctionAclMigration.includes("revoke execute on functions from public, anon"));
assert.doesNotMatch(migration, /drop\s+function|drop\s+table|delete\s+from/i);

console.log("anonymous legacy RPC contract: PASS");
