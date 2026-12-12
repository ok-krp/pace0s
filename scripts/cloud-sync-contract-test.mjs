import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const engine = read("src/hooks/use-cloud-sync-engine.tsx");
const storage = read("src/lib/storage.ts");
const accountScope = read("src/lib/account-scope.ts");
const authProvider = read("src/hooks/use-auth.tsx");
const supabaseClient = read("src/integrations/supabase/client.ts");

// The sync engine must never reload the app or poll localStorage for changes.
assert.doesNotMatch(engine, /location\\.reload\\s*\\(/);
assert.equal(/setInterval\\s*\\(/.test(storage), false);
assert.match(storage, /pace\\.local\\.write/);
assert.match(engine, /onLocalWrite\\(/);
assert.match(engine, /REMOTE_WRITE_EVENT|lastRemoteValues/);
assert.match(engine, /applyRemoteWrite/);

// Every Realtime channel must use the shared factory, which forces private mode.
assert.match(supabaseClient, /export function createPrivateRealtimeChannel/);
assert.match(supabaseClient, /config: \\{ \\.\\.\\.options\\.config, private: true \\}/);
assert.equal(engine.includes("supabase.channel("), false);
assert.match(engine, /createPrivateRealtimeChannel\\(topic\\)/);
assert.match(engine, /\\.on\\("broadcast", \\{ event: "user_state_changed" \\}/);
assert.doesNotMatch(engine, /\\.on\\("postgres_changes"/);
assert.match(engine, /const reconcileTimer = window\\.setInterval/);
assert.match(engine, /\\}, 60_000\\)/, "Only a bounded 60-second consent/reconciliation fallback is allowed");
assert.match(engine, /document\\.visibilityState === "visible"/);
assert.match(engine, /window\\.addEventListener\\("online"/);
assert.match(engine, /window\\.addEventListener\\("offline"/);
assert.match(engine, /window\\.addEventListener\\("pageshow"/);

// The queue, versions and conflicts are namespaced by user. No account may
// consume another account's pending mutations after a sign-out/sign-in cycle.
assert.match(engine, /function scopedSyncStorageKey\\(base: string, userId: string\\)/);
assert.match(engine, /function readQueue\\(userId: string\\)/);
assert.match(engine, /function readMeta\\(userId: string\\)/);
assert.match(engine, /function readConflicts\\(userId: string\\)/);
assert.match(engine, /ownerUserId: userId/);
assert.doesNotMatch(engine, /readQueue\\(\\)/);
assert.doesNotMatch(engine, /readMeta\\(\\)/);
assert.doesNotMatch(engine, /readConflicts\\(\\)/);
assert.match(engine, /running\\.current\\[user\\.id\\]/);
assert.match(engine, /const writeKey = `\\$\\{user\\.id\\}:\\$\\{item\\.key\\}`/);

// A rejected monotonic write must become a conflict and remain in the outbox.
// Only the exact acknowledged mutation may be removed.
const writeItemStart = engine.indexOf("const writeItem =");
const pushItemStart = engine.indexOf("const pushItem =", writeItemStart);
const flushQueueStart = engine.indexOf("const flushQueue =", pushItemStart);
assert.ok(writeItemStart >= 0 && pushItemStart > writeItemStart && flushQueueStart > pushItemStart);
const writeItem = engine.slice(writeItemStart, pushItemStart);
const pushItem = engine.slice(pushItemStart, flushQueueStart);
assert.match(writeItem, /if \\(!payload\\.accepted\\)[\\s\\S]*recordConflict\\(row\\.key, item\\.value, row\\.value, row\\.updated_at\\)/);
assert.match(pushItem, /if \\(accepted\\) \\{[\\s\\S]*unqueueIfMutation\\(latest\\.key, latest\\.updatedAt, user\\.id\\)/);
assert.match(pushItem, /Rejected writes remain durable in the outbox/);
assert.doesNotMatch(pushItem, /\\}\\s*unqueueIfMutation\\(latest\\.key, latest\\.updatedAt\\)/);
assert.match(engine, /function queueItem\\(item: QueueItem, userId: string\\)/);
assert.match(engine, /function unqueueIfMutation\\(key: string, updatedAt: string, userId: string\\)/);
assert.match(engine, /const syncNow = async \\(\\) =>/);
assert.match(engine, /syncRequested = true/);
assert.match(engine, /if \\(syncRequested && !cancelled && allowed\\(\\) && navigator\\.onLine\\)/);

// Functional consent is read server-side before enabling sync. A stale local
// opt-in cannot survive a server-side withdrawal.
assert.match(engine, /from\\("legal_consent"\\)/);
assert.match(engine, /\\.order\\("updated_at", \\{ ascending: false \\}\\)/);
assert.match(engine, /\\.order\\("created_at", \\{ ascending: false \\}\\)/);
assert.match(engine, /remoteOptions\\.sync_cloud === true/);
assert.match(engine, /consentConfirmed = false/);
assert.match(engine, /stopRealtime\\(\\)/);

// Legacy local app state is preserved per account, not discarded or shared.
assert.match(accountScope, /ACCOUNT_DATA_PREFIX/);
assert.match(accountScope, /function migrateLegacySyncState\\(scope: string\\)/);
assert.match(accountScope, /function captureCurrentAccountState/);
assert.match(accountScope, /function readAccountSnapshot/);
assert.match(accountScope, /nextScope = userId \\?\\? "__guest__"/);
assert.match(accountScope, /restoreAccountSnapshot\\(currentSnapshot\\)/);
assert.match(accountScope, /pace\\.__sync_queue/);
assert.match(accountScope, /localStorage\\.removeItem\\(legacyKey\\)/);
assert.match(authProvider, /switchLocalAccountScope\\(nextSession\\?\\.user\\.id \\?\\? null\\)/);
assert.match(authProvider, /key=\\{session\\?\\.user\\.id \\?\\? "__guest__"\\}/);
assert.match(authProvider, /authEventVersion/);

// Storage-level sync remains event-driven, account-scoped and idempotent.
assert.match(engine, /Object\\.keys\\(object\\)\\.sort\\(\\)/);
assert.match(engine, /object\\.version === 1.*object\\.mutationId === "string"/s);
assert.match(engine, /const DEVICE_LOCAL_SYNC_KEYS =/);
assert.match(engine, /isSyncableRecord\\(key, value, user\\.id\\)/);
assert.match(engine, /new Date\\(pullStartedAt\\)\\.toISOString\\(\\)/);

// Canonical Nutrition data and its Realtime listener.
const nutritionLog = read("src/lib/nutrition-log.ts");
assert.match(nutritionLog, /from\\("food_log"\\)/);
assert.match(nutritionLog, /createPrivateRealtimeChannel\\(\`pace-food-log:\\$\\{user\\.id\\}\`\\)/);
assert.match(nutritionLog, /subscribeNutritionFoodLogChanges/);
assert.match(nutritionLog, /mutationId|idempotency/i);
assert.match(read("src/routes/nutrition.tsx"), /subscribeNutritionFoodLogChanges/);

// Profile, encrypted Health, and Development streams must not open public channels.
assert.match(read("src/hooks/use-profile-realtime.ts"), /createPrivateRealtimeChannel/);
assert.match(read("src/hooks/use-health.tsx"), /createPrivateRealtimeChannel\\(channelName\\)/);
assert.match(read("scripts/health-e2ee-realtime-contract-test.mjs"), /createPrivateRealtimeChannel/);
assert.match(read("src/routes/development.tsx"), /createPrivateRealtimeChannel/);

// Sport has a dedicated normalized database history. Reload only after a
// complete parent touch or a private server notification; no 15-second polling.
const sport = read("src/routes/sport.tsx");
assert.match(sport, /createPrivateRealtimeChannel\\(\`pace-user-state:\\$\\{userData\\.user\\.id\\}\`\\)/);
assert.match(sport, /event: "user_state_changed"/);
assert.match(sport, /key === "pace\\.sport\\.sessions"/);
assert.match(sport, /event: "sport_data_changed"/);
assert.match(sport, /Child rows are written after the parent session/);
assert.match(sport, /confirmedTouch/);
assert.match(sport, /retryActiveSave/);
assert.match(sport, /}, 60_000\\)/);
assert.doesNotMatch(sport, /}, 15000\\)/);

// The existing DB Broadcast migration remains reproducible from this branch.
// The Sport notification migration contains only IDs/operation metadata and
// sends on the account-private topic; it never includes workout values.
const userStateBroadcast = read("supabase/migrations/20261126171744_realtime_user_state_broadcast_sync.sql");
const userStateHardening = read("supabase/migrations/20261126173346_harden_realtime_user_state_broadcast_filters.sql");
const sportBroadcast = read("supabase/migrations/20261212220000_broadcast_sport_data_changes.sql");
assert.match(userStateBroadcast, /CREATE TRIGGER user_state_broadcast_sync_event/);
assert.match(userStateHardening, /realtime\\.messages\\.extension = 'broadcast'/);
assert.match(userStateHardening, /realtime\\.topic\\(\\) = 'pace-user-state:'/);
assert.match(sportBroadcast, /SECURITY DEFINER[\\s\\S]*SET search_path = ''/);
assert.match(sportBroadcast, /REVOKE ALL ON FUNCTION pace_private\\.broadcast_sport_data_changed\\(\\)/);
assert.match(sportBroadcast, /AFTER INSERT OR UPDATE OR DELETE ON public\\.sport_workout_sessions/);
assert.match(sportBroadcast, /AFTER INSERT OR UPDATE OR DELETE ON public\\.sport_progression_targets/);
assert.match(sportBroadcast, /'sport_data_changed'/);
assert.match(sportBroadcast, /'pace-user-state:' \\| v_user_id::text/);

// Monotonic ordering remains protected at database level.
const monotonicMigration = read("supabase/migrations/20260926192000_server_ordered_cloud_sync_monotonic_writes.sql");
assert.match(monotonicMigration, /WHERE public\\.user_state\\.updated_at < EXCLUDED\\.updated_at/);

// Deterministic two-device model: an older write and a duplicate notification
// cannot replace the newest canonical value.
const state = { value: "initial", updatedAt: "2026-08-20T10:00:00.000Z" };
const apply = (candidate) => {
  if (Date.parse(candidate.updatedAt) > Date.parse(state.updatedAt)) Object.assign(state, candidate);
};
apply({ value: "device-B", updatedAt: "2026-08-20T10:01:00.000Z" });
apply({ value: "stale-device-A", updatedAt: "2026-08-20T10:00:30.000Z" });
apply({ value: "duplicate-B", updatedAt: "2026-08-20T10:01:00.000Z" });
assert.equal(state.value, "device-B");

console.log("cloud-sync-contract-test: PASS");
