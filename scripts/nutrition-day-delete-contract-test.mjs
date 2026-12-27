import assert from "node:assert/strict";
import fs from "node:fs";

const chat = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const chatPage = fs.readFileSync("src/routes/ai.$agentType.$conversationId.tsx", "utf8");
const dailyChat = fs.readFileSync("src/components/NutritionDailyAiChat.tsx", "utf8");
const nutritionLog = fs.readFileSync("src/lib/nutrition-log.ts", "utf8");
const flutterSync = fs.readFileSync("pace_flutter/lib/core/sync/sync_service.dart", "utf8");
const migration = fs.readFileSync("supabase/migrations/20261227120000_clear_coach_ai_nutrition_day.sql", "utf8");
const integration = fs.readFileSync("scripts/nutrition-day-delete-migration-integration-test.sql", "utf8");

assert.match(chat, /function explicitlyDeletesNutritionDay[\s\S]*ajourd/, "recognize explicit full-day deletion, including the reported French typo");
assert.match(chat, /const singleItem = \/[\s\S]*if \(singleItem\) return false/, "a request naming one meal or food must never trigger a whole-day deletion");
assert.match(chat, /default\(explicitlyDeletesNutritionDay\(requestMessages\) \? "delete_day" : "add"\)/, "the schema must default explicit day deletion to delete_day");
assert.match(chat, /requestedDayDelete && input\.operation !== "delete_day"[\s\S]*terminal: true/, "the server must never downgrade a full-day delete into an add or edit");
assert.match(chat, /operation === "delete_day"[\s\S]*clear_coach_ai_nutrition_day_v1/, "whole-day deletion must use the dedicated atomic RPC");
assert.match(chat, /p_log_date: localDate/, "the RPC must receive the validated device-local calendar date");
assert.match(chat, /mustDeleteNutritionDay[\s\S]*!mustDeleteNutritionDay && \(requestsNutritionAdd/, "day deletion must not be forced into the ordinary add path");
assert.match(chat, /stepNumber === 0 && \(mustLogNutrition \|\| mustDeleteNutritionDay\)/, "the first model step must be forced to call add_food for an explicit day deletion");
assert.match(chat, /output\.terminal === true/, "a terminal delete must stop the AI tool loop");
assert.doesNotMatch(chat, /output\.idempotent === true/, "an idempotent add replay must retain the final assistant response step");
assert.match(chat, /normalizeChatLocalDate\(body\.localDate\)/, "the API must validate the local date instead of trusting arbitrary date strings");
assert.match(chat, /contextForCoach\(client, userId, preferences\.permissions, localDate\)/, "Nutrition context must use the same local date as the deletion action");
assert.match(chatPage, /localDate: todayKey\(\)/, "general Coach requests must send the device-local calendar date");
assert.match(dailyChat, /localDate: day/, "the daily Nutrition chat must send the displayed day");
assert.match(dailyChat, /day=\{day\}/, "the daily Nutrition chat session must receive the selected day");

assert.match(nutritionLog, /async function syncRemoteDeletedNutritionIds/);
assert.match(nutritionLog, /await syncRemoteDeletedNutritionIds\(user\.id\)[\s\S]*const deletedIds = readDeletedNutritionIds\(user\.id\)/, "the Web bridge must import cloud tombstones before bridging stale local snapshots");
assert.match(flutterSync, /pace\.nutrition\.deleted_ids[\s\S]*deletedIds\.addAll[\s\S]*for \(final rawItem in initialCurrentDay/, "Flutter must import remote tombstones before retrying pending offline inserts");

assert.match(migration, /SECURITY DEFINER[\s\S]*SET search_path = ''/, "the RPC must be a locked-down SECURITY DEFINER function");
assert.match(migration, /auth\.uid\(\) <> p_user_id/, "the RPC must enforce account ownership at the database boundary");
assert.match(migration, /public\.legal_consent[\s\S]*sync_cloud/, "the RPC must enforce the current cloud-sync consent");
assert.match(migration, /DELETE FROM public\.food_log[\s\S]*log_date = p_log_date/, "the RPC must delete only canonical rows for the requested date");
assert.match(migration, /pace\.nutrition\.items[\s\S]*pace\.nutrition\.totals/, "raw compatibility Nutrition projections must be cleared for that date");
assert.match(migration, /pace\.domain\.nutrition\.items[\s\S]*pace\.domain\.nutrition\.totals/, "current domain-envelope Nutrition projections must also be cleared");
assert.match(migration, /CREATE TRIGGER guard_deleted_nutrition_food_log_v1[\s\S]*BEFORE INSERT OR UPDATE ON public\.food_log/, "a database trigger must reject resurrection of tombstoned canonical food rows");
assert.match(migration, /CREATE OR REPLACE FUNCTION public\.delete_coach_ai_nutrition_items_v1[\s\S]*REVOKE ALL ON FUNCTION public\.delete_coach_ai_nutrition_items_v1[\s\S]*GRANT EXECUTE ON FUNCTION public\.delete_coach_ai_nutrition_items_v1/, "single-item deletion must use a restricted atomic tombstone-first RPC");
assert.match(chat, /client\.rpc\("delete_coach_ai_nutrition_items_v1"/, "Coach AI must use the same atomic tombstone-first RPC for explicit single-meal deletion");
assert.match(nutritionLog, /supabase\.rpc\("delete_coach_ai_nutrition_items_v1"/, "Web single-item and pending deletes must use the atomic tombstone-first RPC");
assert.match(migration, /CREATE TRIGGER filter_deleted_nutrition_snapshot_v1[\s\S]*BEFORE INSERT OR UPDATE ON public\.user_state/, "a database trigger must filter stale raw and domain snapshots before persistence");
assert.match(migration, /hashtextextended\(NEW\.user_id::text \|\| ':pace\.nutrition\.deleted_ids'/, "snapshot and food_log guards must serialize with day deletion on the same tombstone lock");
assert.match(migration, /IF NOT pg_catalog\.pg_try_advisory_xact_lock[\s\S]*ERRCODE = '40001'/,
  "row-level guards must fail fast on a concurrent day-delete lock rather than deadlocking");
assert.match(migration, /CREATE OR REPLACE FUNCTION public\.upsert_user_state_if_newer[\s\S]*IF p_key IN \([\s\S]*pace\.nutrition\.deleted_ids[\s\S]*pg_advisory_xact_lock[\s\S]*INSERT INTO public\.user_state/,
  "the normal sync RPC must acquire the tombstone lock before taking the snapshot row lock");
assert.match(migration, /NEW\.key = 'pace\.nutrition\.deleted_ids'[\s\S]*jsonb_agg[\s\S]*DISTINCT entry\.value/, "single-item deletion writes must merge tombstone arrays instead of replacing existing day tombstones");
assert.match(migration, /pace\.nutrition\.deleted_ids[\s\S]*removed_ids/, "remote tombstones must prevent another device from replaying stale meals");
assert.match(migration, /REVOKE ALL ON FUNCTION[\s\S]*FROM PUBLIC, anon[\s\S]*GRANT EXECUTE[\s\S]*authenticated/, "only authenticated users may execute the RPC");

assert.match(integration, /ROLLBACK;/, "the migration integration test must roll back its disposable fixtures");
assert.match(integration, /Cross-account day deletion unexpectedly succeeded/, "the integration test must verify cross-account isolation");
assert.match(integration, /consent was revoked/, "the integration test must verify the latest consent denial");
assert.match(integration, /A tombstoned food_log ID was unexpectedly reinserted[\s\S]*Nouvelle entrée après suppression[\s\S]*domain snapshot trigger/, "the integration test must cover stale replay rejection while allowing a genuinely new item");
assert.match(integration, /delete_coach_ai_nutrition_items_v1[\s\S]*A single-item tombstoned ID was unexpectedly reinserted/, "the integration test must cover the atomic single-item deletion RPC and replay rejection");
console.log("nutrition-day-delete-contract-test: PASS");
