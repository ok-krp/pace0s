import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209202131_add_missing_foreign_key_indexes.sql",
  "utf8",
);

const statements = migration.match(/create index if not exists [a-z0-9_]+/gi) ?? [];
assert.equal(statements.length, 12, "all twelve verified uncovered foreign keys must receive an index");
for (const name of [
  "appearance_shares_revoked_by_idx",
  "ai_action_log_conversation_id_idx",
  "ai_tool_idempotency_conversation_id_idx",
  "ai_tool_idempotency_food_log_id_idx",
  "development_tasks_conversation_id_idx",
  "grocery_list_items_created_by_idx",
  "grocery_lists_created_by_idx",
  "nutrition_calibration_feedback_user_id_idx",
  "nutrition_canonical_dishes_source_id_idx",
  "nutrition_reference_foods_source_id_idx",
  "pantry_items_created_by_idx",
  "workspaces_owner_user_id_idx",
]) {
  assert.ok(migration.includes(`create index if not exists ${name}`), `missing index ${name}`);
}
assert.doesNotMatch(migration, /drop\s+index|drop\s+table|delete\s+from/i);

console.log("foreign-key index contract: PASS");
