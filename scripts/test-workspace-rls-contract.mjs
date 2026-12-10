import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209201403_harden_workspace_rls_and_user_policy_performance.sql",
  "utf8",
);
const anonGrantMigration = fs.readFileSync(
  "supabase/migrations/20261209202506_revoke_default_anon_table_grants.sql",
  "utf8",
);

assert.equal((migration.match(/set search_path = ''/g) ?? []).length, 2);
assert.ok(migration.includes("pace_private.is_workspace_owner"));
assert.ok(migration.includes("pace_private.is_workspace_member"));
assert.ok(migration.includes("grant usage on schema pace_private to authenticated"));
assert.ok(migration.includes("grant execute on function pace_private.is_workspace_owner(uuid) to authenticated"));
assert.ok(migration.includes("grant execute on function pace_private.is_workspace_member(uuid) to authenticated"));
assert.ok(migration.includes('drop policy if exists "workspace owners manage membership"'));
assert.ok(migration.includes("workspace owners can add members"));
assert.ok(migration.includes("workspace owners can update members"));
assert.ok(migration.includes("workspace owners can remove members"));
assert.ok(migration.includes("or pace_private.is_workspace_member(id)"));
assert.ok(migration.includes('drop policy if exists "Users can view own push subscriptions"'));
assert.ok(migration.includes('drop policy if exists "Users can update own reminders"'));
assert.ok(migration.includes("revoke all on table public.workspaces, public.workspace_members from public, anon"));
assert.ok(migration.includes("revoke all on table public.push_subscriptions, public.reminder_settings from public, anon"));
assert.doesNotMatch(migration, /for (?:select|insert|update|delete|all)\s+to\s+public/i);
assert.doesNotMatch(migration, /grant execute on function pace_private\.[^;]+ to anon/i);
assert.ok(anonGrantMigration.includes("revoke all privileges on table"));
assert.ok(anonGrantMigration.includes("from public, anon"));
assert.ok(anonGrantMigration.includes('alter policy "members manage grocery items"\n  on public.grocery_list_items to authenticated'));
assert.ok(anonGrantMigration.includes('alter policy "members manage grocery lists"\n  on public.grocery_lists to authenticated'));
assert.ok(anonGrantMigration.includes('alter policy "members manage pantry"\n  on public.pantry_items to authenticated'));

console.log("workspace and user-owned RLS policy contract: PASS");
