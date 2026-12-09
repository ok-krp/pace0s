import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209202833_revoke_anonymous_legacy_rpc.sql",
  "utf8",
);
const legacyFoodRpcMigration = fs.readFileSync(
  "supabase/migrations/20261209203624_harden_legacy_coach_food_rpc.sql",
  "utf8",
);
const defaultAclMigration = fs.readFileSync(
  "supabase/migrations/20261209203340_revoke_anon_default_privileges.sql",
  "utf8",
);
const initialDefaultAclMigration = fs.readFileSync(
  "supabase/migrations/20261209203024_revoke_anon_default_privileges.sql",
  "utf8",
);
const publicFunctionAclMigration = fs.readFileSync(
  "supabase/migrations/20261209203129_revoke_public_function_execute.sql",
  "utf8",
);
const initialLegacyFoodRpcMigration = fs.readFileSync(
  "supabase/migrations/20261209203445_harden_legacy_coach_food_rpc.sql",
  "utf8",
);

assert.match(migration, /has_current_health_e2ee_consent\(\)[\s\S]*from public, anon/i);
assert.match(migration, /has_current_health_e2ee_consent\(\)[\s\S]*to authenticated, service_role/i);
assert.match(migration, /insert_coach_ai_food_idempotent\([\s\S]*\) from public, anon/i);
assert.match(migration, /insert_coach_ai_food_idempotent\([\s\S]*\) to authenticated, service_role/i);
assert.doesNotMatch(migration, /grant execute[\s\S]*to anon/i);
assert.ok(legacyFoodRpcMigration.includes("auth.uid() is null or p_user_id is distinct from auth.uid()"));
assert.ok(legacyFoodRpcMigration.includes("sync_cloud"));
assert.ok(legacyFoodRpcMigration.includes("cloud sync consent required"));
assert.ok(legacyFoodRpcMigration.includes("security definer"), "legacy RPC must bypass client-denied idempotency RLS only behind explicit ownership guards");
assert.ok(legacyFoodRpcMigration.includes("set search_path = ''"), "legacy security-definer RPC must pin search_path");
assert.ok(legacyFoodRpcMigration.includes("revoke all on function public.insert_coach_ai_food_idempotent("), "legacy RPC must revoke PUBLIC/anon execute");
assert.ok(legacyFoodRpcMigration.includes("to authenticated, service_role"), "legacy RPC must remain available only to signed-in clients and service role");
assert.ok(legacyFoodRpcMigration.includes("c.agent_type = 'coach'"));
assert.ok(initialDefaultAclMigration.includes("revoke all privileges on all tables in schema public from anon"));
assert.ok(initialDefaultAclMigration.includes("alter default privileges in schema public"));
assert.ok(publicFunctionAclMigration.includes("revoke execute on all functions in schema public from public, anon"));
assert.ok(publicFunctionAclMigration.includes("revoke execute on functions from public, anon"));
assert.ok(initialLegacyFoodRpcMigration.includes("auth.uid() is null or p_user_id is distinct from auth.uid()"));
assert.ok(initialLegacyFoodRpcMigration.includes("cloud sync consent required"));
assert.ok(initialLegacyFoodRpcMigration.includes("set search_path = ''"));
assert.ok(defaultAclMigration.includes("revoke execute on all functions in schema public from public, anon"));
assert.ok(defaultAclMigration.includes("revoke all privileges on all sequences in schema public from public, anon"));
assert.ok(defaultAclMigration.includes("alter default privileges in schema public"));
assert.ok(defaultAclMigration.includes("revoke all on tables from public, anon"));
assert.ok(defaultAclMigration.includes("revoke all on sequences from public, anon"));
assert.ok(defaultAclMigration.includes("revoke execute on functions from public, anon"));
assert.doesNotMatch(migration, /drop\s+function|drop\s+table|delete\s+from/i);

console.log("anonymous legacy RPC contract: PASS");
