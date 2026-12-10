import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209202506_revoke_default_anon_table_grants.sql",
  "utf8",
);

const tables = [
  "ai_action_log", "ai_conversations", "ai_messages", "ai_preferences",
  "billing_customers", "billing_subscriptions", "billing_trials", "development_tasks",
  "grocery_list_items", "grocery_lists", "notification_log", "nutrition_calibration_feedback",
  "nutrition_canonical_dishes", "nutrition_dish_references", "nutrition_reference_dishes",
  "nutrition_reference_foods", "pantry_items", "reminder_debug_log", "sport_exercises",
  "sport_program_items", "sport_programs", "sport_progression_targets",
  "sport_workout_exercises", "sport_workout_sessions", "sport_workout_sets",
];
assert.equal(tables.length, 25);
for (const table of tables) {
  assert.ok(migration.includes(`public.${table}`), `missing table ACL hardening for ${table}`);
}
assert.match(migration, /revoke all privileges on table[\s\S]*from public, anon;/i);
assert.match(migration, /alter policy "members manage grocery items"[\s\S]*to authenticated;/i);
assert.match(migration, /alter policy "members manage grocery lists"[\s\S]*to authenticated;/i);
assert.match(migration, /alter policy "members manage pantry"[\s\S]*to authenticated;/i);
assert.doesNotMatch(migration, /grant\s+.*\s+to\s+anon/i);
assert.doesNotMatch(migration, /drop\s+table|delete\s+from/i);

console.log("anonymous table ACL contract: PASS");
