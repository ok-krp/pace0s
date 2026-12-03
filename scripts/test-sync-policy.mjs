import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const engine = await readFile("src/hooks/use-cloud-sync-engine.tsx", "utf8");
const storage = await readFile("src/lib/storage.ts", "utf8");
const domainStore = await readFile("src/lib/domain-store.ts", "utf8");
const profileSync = await readFile("src/hooks/use-profile-realtime.ts", "utf8");
const profileRoute = await readFile("src/routes/profile.tsx", "utf8");
const goals = await readFile("src/hooks/use-user-goals.tsx", "utf8");
const profileMigration = await readFile("supabase/migrations/20260821090000_profile_sync_hardening.sql", "utf8");
const migrations = await readFile("supabase/migrations/20260902092340_fix_event_driven_sync_timestamp_reconciliation.sql", "utf8");

assert.match(
  engine,
  /const reconcileTimer = window\.setInterval\(\(\) => \{[\s\S]*document\.visibilityState === "visible"[\s\S]*reconcileConsentFromServer\(\)[\s\S]*60_000/,
  "user_state remote changes and server-side consent must reconcile through a foreground-only 60-second cycle",
);
assert.equal(engine.includes("location.reload"), false, "sync engine must not reload the app");
assert.match(engine, /onLocalWrite\(/, "local writes must be observed through an explicit mutation event");
assert.doesNotMatch(
  engine,
  /\.on\(\s*["']postgres_changes["']/,
  "user_state must not use Postgres Changes where device-local prefix filters cannot be applied before payload delivery",
);
assert.match(
  engine,
  /const startRealtime = \(\) => \{[\s\S]*session\?\.access_token[\s\S]*allowed\(\)[\s\S]*createPrivateRealtimeChannel\(topic\)[\s\S]*on\("broadcast", \{ event: "user_state_changed" \}/,
  "Remote changes must use low-payload private Broadcast only while cloud-sync consent is active",
);
assert.match(
  engine,
  /const stopRealtime = \(\) => \{[\s\S]*supabase\.removeChannel\(previous\)/,
  "Withdrawing cloud-sync consent must remove the private Broadcast channel",
);
assert.match(
  engine,
  /request = request\.not\("key", "match", keyPrefixRegex\(prefix\)\)/,
  "device-local prefixes must be filtered by PostgREST before user_state values cross the network",
);
assert.match(engine, /const writeKey = `\$\{user\.id\}:\$\{item\.key\}`[\s\S]*keyWrites\.current\[writeKey\]/, "in-flight writes must be serialized per account and key so Realtime cannot overwrite local mutations");
assert.match(engine, /latest\.updatedAt !== item\.updatedAt/, "rapid local mutations must be protected from late remote results");
assert.match(engine, /queueItem\(/, "failed/offline writes must remain queued");
assert.match(engine, /unqueueIfMutation\(/, "successful writes must leave the queue only after confirmation");

assert.match(storage, /REMOTE_WRITE_EVENT/, "storage must expose a remote-write channel");
assert.match(storage, /LOCAL_WRITE_EVENT/, "storage must expose a local-write channel");
assert.match(storage, /pendingRemoteValueRef/, "remote React state hydration must remember the exact remote snapshot");
assert.match(storage, /hasPendingRemoteValueRef/, "remote hydration echo suppression must be scoped to the exact pending value");
assert.match(storage, /hasPendingRemoteValueRef\.current = false;\s*pendingRemoteValueRef\.current = undefined;\s*valueRef\.current = resolved/s, "a user mutation racing with Realtime hydration must clear the pending remote echo");
assert.match(storage, /if \(!hydratedRef\.current\) \{\s*hydratedRef\.current = true;/s, "initial hydration must complete before suppressing a remote echo");
assert.doesNotMatch(storage, /suppressPersistRef/, "a global suppression boolean must not discard the next manual state change");
assert.match(storage, /remoteWrite|REMOTE_WRITE/, "remote hydration must have an explicit remote-write path");
assert.match(storage, /previous === serialized/, "unchanged local values must not emit writes");
assert.doesNotMatch(domainStore, /enqueueDomainWrite|peekDomainOutbox|markDomainOutboxSent/, "there must not be a second domain outbox architecture");

assert.match(profileSync, /postgres_changes/, "profiles must use Realtime");
assert.match(profileSync, /updated_by === deviceId/, "profile self-originated events must be ignored");
assert.match(profileRoute, /upsert_profile_if_newer/, "profile writes must use the version-safe RPC");
assert.match(profileRoute, /PROFILE_REMOTE_EVENT/, "profile UI must consume centralized remote events");
assert.match(goals, /PROFILE_REMOTE_EVENT/, "derived profile consumers must receive remote changes");
assert.match(profileMigration, /upsert_profile_if_newer/, "profile conflict RPC must exist");
assert.match(profileMigration, /auth\.uid\(\) IS NULL OR auth\.uid\(\) <> p_user_id/, "profile RPC must enforce ownership");

assert.match(migrations, /IF NEW\.updated_at IS NOT DISTINCT FROM OLD\.updated_at/, "timestamp trigger must preserve explicit sync timestamps");
assert.match(migrations, /upsert_user_state_if_newer/, "sync RPC repair migration must exist");

console.log("Cloud sync regression checks passed.");
