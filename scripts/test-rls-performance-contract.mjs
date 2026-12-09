import assert from "node:assert/strict";
import fs from "node:fs";

const migration = fs.readFileSync(
  "supabase/migrations/20261209202000_optimize_rls_initplans_and_drop_duplicate_indexes.sql",
  "utf8",
);

assert.ok(migration.includes("from pg_catalog.pg_policies"));
assert.ok(migration.includes("pg_catalog.replace(policy_row.qual, 'auth.uid()', '(select auth.uid())')"));
assert.ok(migration.includes("pg_catalog.replace(policy_row.with_check, 'auth.uid()', '(select auth.uid())')"));
assert.ok(migration.includes("'auth.jwt()', '(select auth.jwt())'"));
assert.ok(migration.includes("'auth.role()', '(select auth.role())'"));
assert.ok(migration.includes("alter policy %I on %I.%I using (%s) with check (%s)"));
assert.ok(migration.includes("drop index if exists public.idx_food_log_user_date"));
assert.ok(migration.includes("drop index if exists public.idx_food_scans_user"));
assert.ok(migration.includes("drop index if exists public.health_samples_user_type_ts_idx"));
assert.ok(migration.includes("drop index if exists public.profiles_user_id_unique_idx"));
assert.ok(!migration.includes("drop index if exists public.profiles_user_id_key"));
assert.ok(!/drop\s+table|delete\s+from/i.test(migration));

console.log("RLS initplan and duplicate-index contract: PASS");
