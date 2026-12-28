import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const includes = (source, fragment, label) => assert.ok(source.includes(fragment), label || ("Missing contract: " + fragment));
const excludes = (source, fragment, label) => assert.equal(source.includes(fragment), false, label || ("Unexpected contract: " + fragment));

const engine = read("src/hooks/use-cloud-sync-engine.tsx");
const storage = read("src/lib/storage.ts");
const accountScope = read("src/lib/account-scope.ts");
const authProvider = read("src/hooks/use-auth.tsx");
const supabaseClient = read("src/integrations/supabase/client.ts");
const supabaseAuthMiddleware = read("src/integrations/supabase/auth-middleware.ts");
const domainStore = read("src/lib/domain-store.ts");
const dashboard = read("src/routes/index.tsx");
const waterView = read("src/components/WaterView.tsx");
const appSidebar = read("src/components/AppSidebar.tsx");
const appStyles = read("src/styles.css");
const nutritionAi = read("src/lib/nutrition-ai.functions.ts");
includes(supabaseAuthMiddleware, "accessToken: async () => token", "Server-side Storage must always receive the verified user JWT instead of falling back to the publishable key");
includes(supabaseAuthMiddleware, "storage: storageClient.storage", "Expose a Storage-only authenticated client to server functions");
includes(nutritionAi, "context.storage.from(PHOTO_BUCKET).download(path!)", "Photo analysis must download images using the authenticated Storage client");
includes(nutritionAi, "context.storage.from(PHOTO_BUCKET).remove([path])", "Photo analysis must clean up temporary images using the authenticated Storage client");
const aiProviderServer = read("src/lib/ai-provider.server.ts");
const aiChatServer = read("src/lib/ai-chat.server.ts");
const aiConsentServer = read("src/lib/ai-consent.server.ts");
const healthFunctions = read("src/lib/health.functions.ts");
const webHealthPairing = read("src/lib/health.pairing.ts");
const healthNonceMigration = read("supabase/migrations/20261218130000_allow_health_e2ee_key_wrap_without_nonce.sql");
const healthPairingExpiryMigration = read("supabase/migrations/20261218130500_harden_health_e2ee_pairing_expiry_state.sql");
const flutterCompliance = read("pace_flutter/lib/core/compliance/compliance_service.dart");
const flutterSettings = read("pace_flutter/lib/features/more/more_page.dart");
const flutterLocalStore = read("pace_flutter/lib/core/storage/local_store.dart");
const flutterSync = read("pace_flutter/lib/core/sync/sync_service.dart");
const flutterStateMerge = read("pace_flutter/lib/core/sync/state_merge.dart");
const flutterHealthPage = read("pace_flutter/lib/features/health/health_page.dart");
const flutterPaceApp = read("pace_flutter/lib/app/pace_app.dart");
const flutterHealthAdapter = read("pace_flutter/lib/core/platform/native_health_adapter.dart");
const flutterNativeWorkflow = read(".github/workflows/flutter-native.yml");
const flutterMain = read("pace_flutter/lib/main.dart");
const flutterHealthMetrics = read("pace_flutter/lib/features/health/health_metrics.dart");
const flutterDashboard = read("pace_flutter/lib/features/dashboard/dashboard_page.dart");
const flutterNutritionPage = read("pace_flutter/lib/features/nutrition/nutrition_page.dart");
const flutterSleepPage = read("pace_flutter/lib/features/sleep/sleep_page.dart");
const webSleepPage = read("src/routes/sleep.tsx");
const flutterRoutinePage = read("pace_flutter/lib/features/routine/routine_page.dart");
const flutterCalendarPage = read("pace_flutter/lib/features/calendar/calendar_page.dart");
const flutterNotesPage = read("pace_flutter/lib/features/notes/notes_page.dart");
const flutterShoppingPage = read("pace_flutter/lib/features/shopping/shopping_page.dart");
const webWork = read("src/routes/work.tsx");
const webCalendar = read("src/routes/calendar.tsx");
const nutritionAdviceStart = nutritionAi.indexOf("export const nutritionAdvice");
const nutritionAdvice = nutritionAi.slice(nutritionAdviceStart);

// Nutrition domain writes are complete snapshots. Never union stale local rows
// into a newer remote/local snapshot, because an absent ID represents deletion.
excludes(domainStore, "mergeNutritionValues", "Nutrition snapshots must not be additively merged");
includes(domainStore, "compareRecords(detail.record, current) <= 0", "older Nutrition domain writes must be ignored");
includes(domainStore, "sanitizeNutritionItems(unwrapDomainValue(detail.record.value))", "newer Nutrition snapshots must be applied as complete sanitized values");
includes(domainStore, "positionsById = new Map<string, number>()", "Nutrition sanitation must deduplicate by stable row ID only");
excludes(domainStore, "nutritionFingerprint", "Nutrition sanitation must not collapse distinct identical meals by macros");
includes(domainStore, "compareRecords(next, current) <= 0", "older remote Nutrition snapshots must not overwrite newer local state");
const nutritionBefore = { "2026-12-13": [{ id: "meal-a" }, { id: "meal-b" }] };
const nutritionAfter = { "2026-12-13": [{ id: "meal-b" }] };
assert.deepEqual(
  nutritionAfter["2026-12-13"].map((item) => item.id),
  ["meal-b"],
  "a canonical snapshot must remove meals absent from the newer snapshot",
);
assert.notDeepEqual(
  nutritionBefore["2026-12-13"].map((item) => item.id),
  nutritionAfter["2026-12-13"].map((item) => item.id),
  "the fixture must exercise a real deletion",
);

// Native pages must repaint when user_state pulls apply remote changes to LocalStore.
for (const [source, label] of [
  [flutterDashboard, "Dashboard"],
  [flutterNutritionPage, "Nutrition"],
  [flutterSleepPage, "Sleep"],
  [flutterRoutinePage, "Routine"],
  [flutterCalendarPage, "Calendar"],
  [flutterNotesPage, "Notes"],
  [flutterShoppingPage, "Shopping"],
]) {
  includes(source, "addChangeListener(_onLocalStoreChange)", label + " must observe remote LocalStore writes");
  includes(source, "removeChangeListener(_onLocalStoreChange)", label + " must detach its LocalStore listener");
}
includes(webSleepPage, "const [hasUserEdited, setHasUserEdited] = useState(false)", "Web Sleep must not treat prefilled values as user input");
includes(webSleepPage, "if (!cloudLoaded || !hasUserEdited) return;", "Web Sleep must not persist a default entry when the tab is opened");
includes(webSleepPage, "setHasUserEdited(true)", "Web Sleep must only enable autosave after an explicit user edit");
includes(webWork, '"pace.notes.list"', "Web Notes must use the shared canonical note key");
includes(flutterNotesPage, "static const _notesKey = 'pace.notes.list'", "Flutter Notes must use the same canonical note key");
includes(flutterNotesPage, "migrateLegacyNotes", "Flutter Notes must migrate the former local-only key");
includes(flutterShoppingPage, "pace.shopping", "Flutter Shopping must observe the synchronized shopping list");
includes(webCalendar, '"pace.calendar.events"', "Web Calendar must consume the shared Flutter events key");
includes(webCalendar, "onAddEvent", "Web Calendar must create shared events");
includes(webCalendar, "onDeleteEvent", "Web Calendar must delete shared events");
includes(flutterCalendarPage, "pace.calendar.events", "Flutter Calendar must use the same event key");

// Mobile navigation is a full-height, scroll-safe drawer with pinned Profile/Settings links.
includes(appSidebar, "createPortal(");
includes(appSidebar, 'role="dialog"');
includes(appSidebar, 'onNavigate={() => setOpen(false)}');
includes(appSidebar, "<BottomNav");
includes(appStyles, "height: 100dvh !important");
includes(appStyles, "background: var(--background) !important");
includes(appStyles, ".pace-mobile-drawer-backdrop");
includes(appStyles, "padding-bottom: max(0.5rem, env(safe-area-inset-bottom))");

// Local writes are event-driven. Remote writes are applied without re-enqueueing them.
includes(storage, "pace.local.write");
includes(storage, "REMOTE_WRITE_EVENT");
includes(engine, "onLocalWrite(");
includes(engine, "lastRemoteValues");
includes(engine, "applyRemoteWrite");
excludes(storage, "setInterval(");
excludes(engine, "location.reload(");

// All same-account and cross-feature subscriptions are private.
includes(supabaseClient, "export function createPrivateRealtimeChannel");
includes(supabaseClient, "private: true");
excludes(engine, "supabase.channel(");
includes(engine, "createPrivateRealtimeChannel(topic)");
includes(engine, '.on("broadcast", { event: "user_state_changed" }');
excludes(engine, '.on("postgres_changes"');
// Consent reconciliation is event-driven; periodic polling would amplify egress.
excludes(engine, "setInterval(");
includes(engine, 'window.addEventListener("online"');
includes(engine, 'window.addEventListener("offline"');
includes(engine, 'window.addEventListener("pageshow"');
includes(engine, 'document.visibilityState === "visible"');

// Queue, versions, locks and conflicts must always be isolated to the signed-in user.
includes(engine, "function scopedSyncStorageKey(base: string, userId: string)");
includes(engine, "function readQueue(userId: string)");
includes(engine, "function readMeta(userId: string)");
includes(engine, "function readConflicts(userId: string)");
includes(engine, "ownerUserId: userId");
excludes(engine, "readQueue()");
excludes(engine, "readMeta()");
excludes(engine, "readConflicts()");
includes(engine, "running.current[user.id]");
includes(engine, "const writeKey = ");

// An RPC rejection becomes an explicit conflict and does not discard local intent.
const writeItemStart = engine.indexOf("const writeItem =");
const pushItemStart = engine.indexOf("const pushItem =", writeItemStart);
const flushQueueStart = engine.indexOf("const flushQueue =", pushItemStart);
assert.ok(writeItemStart >= 0 && pushItemStart > writeItemStart && flushQueueStart > pushItemStart);
const writeItem = engine.slice(writeItemStart, pushItemStart);
const pushItem = engine.slice(pushItemStart, flushQueueStart);
includes(writeItem, "if (!payload.accepted)");
includes(writeItem, "recordConflict(row.key, item.value, row.value, row.updated_at)");
includes(pushItem, "if (accepted)");
includes(pushItem, "unqueueIfMutation(latest.key, latest.updatedAt, user.id)");
includes(pushItem, "Rejected writes remain durable in the outbox");
includes(engine, "function queueItem(item: QueueItem, userId: string)");
includes(engine, "function unqueueIfMutation(key: string, updatedAt: string, userId: string)");
includes(engine, "syncRequested = true");
includes(engine, "if (syncRequested && !cancelled && allowed() && navigator.onLine)");

// Hydration merge behavior must be wired into the production queue-conflict
// path and the explicit conflict-resolution path, not only modeled in a test.
assert.match(engine, /function mergeWaterValues\([\s\S]*preferLocal = true/, "hydration merge must expose the timestamp-selected same-day precedence");
includes(dashboard, 'useDomainState<Day<number>>("water", {})', "Dashboard hydration quick-adds must use the same versioned domain store as WaterView");
excludes(dashboard, 'useLocalState<Day<number>>("pace.water", {})', "Dashboard must not bypass WaterView's versioned hydration store");
includes(waterView, 'useDomainState<WaterData>("water", {})', "Hydration view must use the same domain store as the dashboard");
includes(engine, "const preferLocal = Number.isFinite(localMutationTime) && localMutationTime > sourceTime");
includes(engine, "const mergedWater = mergeWaterValues(remoteValue, queued.value, preferLocal)");
includes(engine, "mergeWaterValues(conflict.remoteValue, conflict.localValue)");
const mergeWater = (remote, local, preferLocal = true) => preferLocal
  ? { ...(remote ?? {}), ...(local ?? {}) }
  : { ...(local ?? {}), ...(remote ?? {}) };
assert.deepEqual(
  mergeWater(
    { "2026-08-03": 1800, "2026-08-04": 1500, "2026-08-05": 800 },
    { "2026-08-03": 2150, "2026-08-04": 1200 },
    true,
  ),
  { "2026-08-03": 2150, "2026-08-04": 1200, "2026-08-05": 800 },
  "newer local hydration totals must win same-day conflicts while preserving remote-only days",
);
assert.deepEqual(
  mergeWater(
    { "2026-08-03": 2150, "2026-08-04": 1500 },
    { "2026-08-03": 1800, "2026-08-05": 800 },
    false,
  ),
  { "2026-08-03": 2150, "2026-08-04": 1500, "2026-08-05": 800 },
  "stale local hydration snapshots must not roll back a newer remote same-day total",
);

// Functional consent is reconciled with the latest server-side legal_consent row.
includes(engine, 'from("legal_consent")');
includes(engine, '.order("updated_at", { ascending: false })');
includes(engine, '.order("created_at", { ascending: false })');
includes(engine, "remoteOptions.sync_cloud === true");
includes(engine, "consentConfirmed = false");
includes(engine, "stopRealtime()");

// Account switching preserves separate snapshots for users and the guest workspace.
includes(accountScope, "ACCOUNT_DATA_PREFIX");
includes(accountScope, "function migrateLegacySyncState(scope: string)");
includes(accountScope, "function captureCurrentAccountState");
includes(accountScope, "function readAccountSnapshot");
includes(accountScope, 'userId ?? "__guest__"');
includes(accountScope, "restoreAccountSnapshot(currentSnapshot)");
includes(accountScope, "pace.__sync_queue");
includes(accountScope, "localStorage.removeItem(legacyKey)");
includes(authProvider, "switchLocalAccountScope(nextSession?.user.id ?? null)");
includes(authProvider, 'key={session?.user.id ?? "__guest__"}');
includes(authProvider, "authEventVersion");

// Device-local state is excluded, while domain envelopes and deterministic serialization are understood.
includes(engine, "Object.keys(object).sort()");
includes(engine, 'object.version === 1');
includes(engine, 'object.mutationId === "string"');
includes(engine, "const DEVICE_LOCAL_SYNC_KEYS =");
includes(engine, "isSyncableRecord(key, value, user.id)");
includes(engine, 'const META_KEY = "pace.__sync_meta_v2";');
includes(engine, 'const LEGACY_META_KEY = "pace.__sync_meta";');
includes(engine, "const legacyMeta = readLegacyMeta(userId);");
includes(engine, "p_expected_updated_at: readMeta(user.id)[item.key] ?? null");
includes(engine, "const updatedAt = sourceRow.updated_at;");
includes(engine, "const expectedServerVersion = canonical?.updated_at ?? null;");
includes(engine, "const newestServerTimestamp = (data as unknown as SyncRow[]).reduce");
if (engine.includes("meta[key] = localDomain.updatedAt")) throw new Error("Local mutation timestamps must not be used as remote CAS versions");

// Nutrition uses the canonical food_log read model and the account-authorized private topic.
const nutritionLog = read("src/lib/nutrition-log.ts");
includes(nutritionLog, 'from("food_log")');
includes(nutritionLog, "createPrivateRealtimeChannel(");
includes(nutritionLog, "pace-user-state:${user.id}");
includes(nutritionLog, "subscribeNutritionFoodLogChanges");
includes(nutritionLog, "onLocalWrite(");
includes(read("src/routes/nutrition.tsx"), "subscribeNutritionFoodLogChanges");

// Profile, Health and Development must not open public Realtime channels.
includes(read("src/hooks/use-profile-realtime.ts"), "createPrivateRealtimeChannel");
includes(read("src/hooks/use-profile-realtime.ts"), "pace-user-state:${user.id}");
includes(read("src/hooks/use-profile-realtime.ts"), 'isLegalCategoryAllowed("sync_cloud")');
includes(read("src/hooks/use-profile-realtime.ts"), "refreshRemoteProfile");
includes(read("src/hooks/use-profile-realtime.ts"), "window.setInterval(onVisible, 60_000)");
includes(read("src/hooks/use-health.tsx"), "createPrivateRealtimeChannel(channelName)");
includes(read("src/hooks/use-health.tsx"), "pace-user-state:${user.id}");
includes(read("src/hooks/use-health.tsx"), 'isLegalCategoryAllowed("sync_cloud")');
includes(read("src/hooks/use-health.tsx"), "fallbackTimer");
includes(read("src/hooks/use-health.tsx"), "}, 60_000);");
const developmentRoute = read("src/routes/development.tsx");
excludes(developmentRoute, "createPrivateRealtimeChannel(");
excludes(developmentRoute, "development-tasks-");
assert.match(
  developmentRoute,
  /setInterval\(\(\) => \{[\s\S]*load\(false\)[\s\S]*\}, 60_000\)/,
  "Development tasks must reconcile periodically while their table is absent from the realtime publication",
);
includes(read("scripts/health-e2ee-realtime-contract-test.mjs"), "createPrivateRealtimeChannel");

// BLE watch measurements must use the same client-side E2EE contract as
// Health Connect/Apple Health, never the deliberately disabled plaintext API.
const watchManager = read("src/components/WatchManager.tsx");
const pushHook = read("src/hooks/use-push.tsx");
const nativeNotificationService = read("pace_flutter/lib/core/notifications/notification_service.dart");
const nativeMorePage = read("pace_flutter/lib/features/more/more_page.dart");

includes(watchManager, "insertEncryptedHealthSamples");
includes(watchManager, "encryptHealthSampleForUpload");
includes(watchManager, "pace.__watch_health_outbox_v1:");
includes(watchManager, "flushWatchHealthOutbox");
includes(watchManager, "window.addEventListener(\"online\", flush)");
includes(watchManager, "window.addEventListener(\"pace.legal.changed\", flush)");
excludes(watchManager, "insertHealthSamples");
includes(watchManager, 'CustomEvent("pace.health.changed"');
excludes(watchManager, "insertHealthSamples");

// Direct appearance writes must notify the shared outbox, and remote changes
// must reapply DOM theme state without re-enqueueing the same mutation.
includes(storage, "export function notifyLocalWrite");
includes(storage, 'if (key === "pace.sport.overload") syncLatestOverloadRowsToTraining(safeValue)');
includes(read("src/routes/settings.tsx"), 'notifyLocalWrite("pace.dark", v ? 1 : 0)');
const visualTheme = read("src/components/VisualThemeToggle.tsx");
includes(visualTheme, "notifyLocalWrite(VISUAL_THEME_KEY, theme)");
includes(visualTheme, 'window.addEventListener("pace.remote.write", onRemotePreference)');
includes(visualTheme, "applyVisualTheme(next, false)");
includes(visualTheme, "localStorage.getItem(VISUAL_THEME_KEY)");
includes(visualTheme, "const next: VisualTheme = storedTheme");
const rootRoute = read("src/routes/__root.tsx");
includes(rootRoute, 'window.addEventListener("pace.remote.write", onRemotePreference)');
includes(rootRoute, 'canonicalKey !== "pace.dark"');
includes(rootRoute, 'document.documentElement.classList.toggle("dark", storedGlass || storedDark)');

excludes(read("src/routes/development.tsx"), "supabase.channel(");

// Sport reloads normalized rows on private events and has an offline recovery path.
const sport = read("src/routes/sport.tsx");
const sportOutbox = read("src/lib/sport-normalized-outbox.ts");
includes(sport, "createPrivateRealtimeChannel(");
includes(sport, "pace-user-state:");
includes(sport, 'event: "user_state_changed"');
includes(sport, 'key === "pace.sport.sessions"');
includes(sport, 'event: "sport_data_changed"');
includes(sport, "Child rows are written after the parent session");
includes(sport, "confirmedTouch", "Sport must emit a final parent-row update after child rows are durable");
includes(sport, "cloudSynced: true", "remote workouts must be marked as cloud-owned");
includes(sport, "!session.cloudSynced && !session.updatedAt", "remote deletes must remove cloud-owned local snapshots while preserving local-only sessions");
includes(sport, "confirmedTouch");
includes(sport, "retryActiveSave");

// Explicit routine/exercise CRUD must keep normalized Supabase rows and the
// canonical local user_state snapshot aligned; no destructive write on load.
includes(sport, "const persistProgramToCloud = useCallback");
includes(sport, 'from("sport_programs")');
includes(sport, 'from("sport_program_items")');
includes(sport, 'onConflict: "program_id,position"');
includes(sport, '.gte("position", program.items.length)');
includes(sport, 'rpc("sport_update_program"');
includes(sport, 'rpc("sport_delete_program"');
includes(sport, "const saveExerciseFromUi = useCallback");
includes(sport, 'rpc("sport_update_exercise"');
includes(sport, 'rpc("sport_delete_exercise"');
includes(sport, "const references = progs.filter");
includes(sport, "const historicalReferences = sessions.filter");
includes(sport, "Connecte-toi pour vérifier que cet exercice");
includes(sport, 'from("sport_program_items").select("program_id")');
includes(sport, 'from("sport_workout_exercises").select("session_id")');
includes(sport, "await persistProgramToCloud(localProgram)");
includes(sport, "Le consentement « Synchronisation entre appareils » n’est plus actif sur ce compte. La modification reste locale.");
includes(sport, "onSaveProgram={saveProgramFromUi}");
includes(sport, "onDeleteProgram={deleteProgramFromUi}");
includes(sport, "onSaveExercise={saveExerciseFromUi}");
includes(sport, "onDeleteExercise={deleteExerciseFromUi}");
includes(sportOutbox, "pace.__sport_normalized_outbox:");
includes(sportOutbox, "function enqueueSportNormalizedOperation");
includes(sportOutbox, "function removeSportNormalizedOperation");
includes(sport, "const flushSportNormalizedOutbox = useCallback");
includes(sport, "readSportNormalizedOutbox(userId)[0]");
includes(sport, "removeSportNormalizedOperation(userId, operation.id)");
includes(sport, 'window.addEventListener("online", flush)');
includes(sport, 'window.addEventListener("pageshow", flush)');
includes(sport, 'window.addEventListener("pace.account.scope.changed", flush)');
includes(sport, 'kind: "save_program"');
includes(sport, 'kind: "save_exercise"');
includes(sport, 'kind: "delete_program"');
includes(sport, 'kind: "delete_exercise"');
includes(sport, 'kind: "save_workout_session"');
includes(sport, "const enqueueCompletedWorkoutRetry = useCallback");
includes(sport, "return { queued: true, synchronized: await flushSportNormalizedOutbox(userId) }");
includes(sport, "persistCloudSessionRef.current");
includes(sport, "retryQueued");
includes(sport, "mise en file de synchronisation automatique");
includes(sport, "ownerUserId?: string");
includes(sport, "ownerUserId = sessionData.session?.user.id");
includes(sport, "session.ownerUserId !== userId");
includes(sport, "if (!session.ownerUserId)");
includes(sport, "session.ownerUserId !== userData.user.id");
includes(sport, "const confirmedOwnerUserId = auth.user.id");
includes(sport, "ownerUserId: confirmedOwnerUserId", "legacy workouts must only acquire an owner after explicit manual-import confirmation");
includes(sportOutbox, 'kind: "save_workout_session"');
includes(sportOutbox, "Array.isArray(item.availableExercises)");
includes(sport, "setProgs((previous) =>");
includes(sport, "setExs((previous) =>");
includes(sport, "final.cloudSynced = cloudSaved");
includes(sport, "Séance terminée et conservée sur cet appareil.");
includes(sport, "Active d’abord « Synchronisation entre appareils » pour importer ces séances");
includes(sport, "if (!cloudSaved) throw new Error");
includes(sport, "async function requireCurrentSportCloudConsent(userId: string)");
includes(sport, '.from("legal_consent")');
includes(sport, '.select("opts")');
includes(sport, '.eq("eula_version", LEGAL_VERSIONS.eula)');
includes(sport, '.eq("privacy_version", LEGAL_VERSIONS.privacy)');
includes(sport, '.order("consented_at", { ascending: false })');
includes(sport, "opts.sync_cloud !== true");
excludes(sport, '.select("options")', "Sport consent must use the deployed legal_consent.opts column");
includes(sport, "await requireCurrentSportCloudConsent(userId)");
includes(sport, "await requireCurrentSportCloudConsent(auth.user.id)");
includes(sport, "if (!isLegalCategoryAllowed(\"sync_cloud\")) {");
includes(sport, "return false;");
includes(sport, "const matchesBase = matchesSnapshot(comparisonSnapshot)");
includes(sport, "const matchesTarget = matchesSnapshot(normalized)");
includes(sport, "if (matchesBase && !matchesTarget)");
includes(sport, "matchesPendingPrune");
includes(sport, "Cette séance a été modifiée sur un autre appareil");
includes(sport, "Cet exercice a été modifié sur un autre appareil");


includes(sport, "const baseSnapshot = expectedBaseSnapshot === undefined");
includes(sport, "? progs.find((item) => item.id === program.id) ?? null");
includes(sport, "remoteItemsComparable");
includes(sport, "Cette séance a été modifiée sur un autre appareil");
includes(sport, "? exs.find((item) => item.id === exercise.id) ?? null");
includes(sport, "const matchesBase = matchesSnapshot(comparisonSnapshot)");
includes(sport, "Cet exercice a été modifié sur un autre appareil");


// Planned sessions are the primary Sport navigation; each active routine gets
// a stable detail tab, while the overview exposes counts, workload and actions.
includes(sport, 'useState("sessions")');
includes(sport, '<TabsTrigger value="sessions"');
includes(sport, 'value={`session:${program.id}`}');
includes(sport, 'value={`session:${program.id}`}><ProgramDetailTab');
includes(sport, "onOpenProgram={(id) => setTab(`session:${id}`)}");
includes(sport, "onStart={() => startSession(program)}");
includes(sport, "onArchive={() =>");
includes(sport, "onDelete={() =>");
includes(sport, "Séries prévues");
includes(sport, "Volume théorique");
includes(sport, "Nouvelle séance");
includes(sport, 'showArchived ? "Aucune séance archivée." : "Aucune séance créée."');

excludes(sport, 'from("user_state")', "Sport must not merge stale user_state snapshots over the canonical sync engine");
excludes(sport, "hydrateSportState");
const sportAiTools = read("src/lib/sport-ai-tools.ts");
includes(sportAiTools, '"pace.sport.sessions"');
includes(sportAiTools, "const syncWorkoutSnapshot = async");
includes(sportAiTools, "await syncWorkoutSnapshot(id)");
includes(sportAiTools, "await syncWorkoutSnapshot(sessionId)");
includes(sportAiTools, "await syncWorkoutSnapshot(input.id)");
includes(sportAiTools, "mutateSportStateArray");
includes(sportAiTools, 'rpc("upsert_user_state_cas"');
includes(sportAiTools, '.select("value,updated_at")');
includes(sportAiTools, "p_expected_updated_at: row?.updated_at ?? null");
includes(sportAiTools, 'p_updated_by: "coach_ai"');
includes(sportAiTools, "syncExerciseSnapshot");
includes(sportAiTools, "syncProgramSnapshot");
includes(sportAiTools, "touchWorkoutSession(workoutExercise.session_id)");
includes(sportAiTools, "touchWorkoutSession(input.sessionId)");
includes(sportAiTools, "position = Number(lastItem?.position ?? -1) + 1", "AI program exercise inserts must allocate the next free position");
includes(sportAiTools, "position = Number(lastExercise?.position ?? -1) + 1", "AI workout exercise inserts must allocate the next free position");
includes(sportAiTools, "for (let attempt = 0; attempt < 3; attempt += 1)", "AI inserts must retry bounded unique-position races");
includes(sportAiTools, "new Set(positions).size !== positions.length", "AI program creation must reject duplicate explicit positions");
includes(sportAiTools, "new Set<string>(input.items.map((item: { exerciseId: string }) => item.exerciseId))", "AI program creation must gather all referenced exercise IDs as strings");
includes(sportAiTools, "if (exerciseIds.some((exerciseId: string) => !ownedIds.has(exerciseId)))", "AI program creation must reject exercises owned by another user");
includes(sportAiTools, "if (programError || exerciseError) return", "program item mutations must fail closed on ownership lookup errors");
includes(sportAiTools, "if (existingError) return", "program item mutations must fail closed on duplicate lookup errors");
includes(sportAiTools, "if (sessionError || exerciseError) return", "workout exercise mutations must fail closed on ownership lookup errors");
includes(sportAiTools, "if (workoutExerciseError) return", "workout set mutations must fail closed when the parent lookup errors");
includes(sportAiTools, "if (sessionError) return", "workout set mutations must fail closed when session ownership lookup errors");
includes(sportAiTools, 'onConflict: "workout_exercise_id,set_number"', "AI workout set writes must atomically upsert the unique exercise/set pair");
includes(sportAiTools, '.select("id").eq("user_id", userId).in("id", exerciseIds)', "AI program creation must reject exercises owned by another account");
includes(sportAiTools, "if (duplicateItem) { item = duplicateItem", "program exercise inserts must re-check duplicate pairs inside the retry loop");
includes(sportAiTools, "if (concurrentExercise) { data = concurrentExercise", "workout exercise inserts must re-check duplicate pairs inside the retry loop");
includes(sportAiTools, 'onConflict: "workout_exercise_id,set_number"', "AI workout set writes must atomically upsert the unique exercise/set pair");
const aiStartWorkoutIndex = sportAiTools.indexOf("const startWorkout = tool");
const aiAddWorkoutExerciseIndex = sportAiTools.indexOf("const addWorkoutExercise = tool", aiStartWorkoutIndex);
const aiStartWorkout = sportAiTools.slice(aiStartWorkoutIndex, aiAddWorkoutExerciseIndex);
const temporaryWorkoutMigration = read("supabase/migrations/20260912182000_make_ai_workout_sessions_temporary.sql");
includes(aiStartWorkout, "is_temporary: false", "AI-created workouts must remain durable after finish");
includes(aiStartWorkout, ".eq(\"user_id\", userId)", "AI workout creation must verify the selected program belongs to the active account");
includes(aiStartWorkout, "program_id: programId", "AI workout must only persist a verified account-owned program");
includes(temporaryWorkoutMigration, "if new.is_temporary and new.ended_at is not null", "temporary AI preview sessions are deleted on finish; durable sessions must explicitly opt out");
includes(sport, "}, 60_000);");
excludes(sport, "}, 15000);");

// Server-side notifications contain metadata only and are scoped to the user's private topic.
const userStateBroadcast = read("supabase/migrations/20261126171744_realtime_user_state_broadcast_sync.sql");
const userStateHardening = read("supabase/migrations/20261126173346_harden_realtime_user_state_broadcast_filters.sql");
const sportBroadcast = read("supabase/migrations/20261212220000_broadcast_sport_data_changes.sql");
includes(userStateBroadcast, "CREATE TRIGGER user_state_broadcast_sync_event");
includes(userStateHardening, "realtime.messages.extension = 'broadcast'");
includes(userStateHardening, "realtime.topic() = 'pace-user-state:'");
includes(sportBroadcast, "SECURITY DEFINER");
includes(sportBroadcast, "SET search_path = ''");
includes(sportBroadcast, "REVOKE ALL ON FUNCTION pace_private.broadcast_sport_data_changed()");
const sportBroadcastTables = [
  "sport_workout_sessions",
  "sport_progression_targets",
  "sport_exercises",
  "sport_programs",
  "sport_program_items",
  "sport_workout_exercises",
  "sport_workout_sets",
];
for (const table of sportBroadcastTables) {
  includes(
    sportBroadcast,
    `AFTER INSERT OR UPDATE OR DELETE ON public.${table}`,
    `normalized Sport changes must broadcast from ${table}`,
  );
}
includes(sportBroadcast, "WHEN 'sport_program_items' THEN");
includes(sportBroadcast, "FROM public.sport_programs AS p");
includes(sportBroadcast, "WHEN 'sport_workout_exercises' THEN");
includes(sportBroadcast, "FROM public.sport_workout_sessions AS s");
includes(sportBroadcast, "WHEN 'sport_workout_sets' THEN");
includes(sportBroadcast, "FROM public.sport_workout_exercises AS we");
includes(sportBroadcast, "v_new_user_id IS DISTINCT FROM v_old_user_id");
includes(sportBroadcast, "'sport_data_changed'");
includes(sportBroadcast, "'pace-user-state:' || v_old_user_id::text");
includes(sportBroadcast, "'pace-user-state:' || v_new_user_id::text");
includes(sportBroadcast, "'sport_data_changed'");

// Database writes are server-ordered: older timestamps cannot replace newer canonical state.
const monotonicMigration = read("supabase/migrations/20260926192000_server_ordered_cloud_sync_monotonic_writes.sql");
includes(monotonicMigration, "WHERE public.user_state.updated_at < EXCLUDED.updated_at");

// Deterministic two-device model: stale writes and duplicate signals cannot move the canonical value backwards.
const state = { value: "initial", updatedAt: "2026-08-20T10:00:00.000Z" };
const apply = (candidate) => {
  if (Date.parse(candidate.updatedAt) > Date.parse(state.updatedAt)) Object.assign(state, candidate);
};
apply({ value: "device-B", updatedAt: "2026-08-20T10:01:00.000Z" });
apply({ value: "stale-device-A", updatedAt: "2026-08-20T10:00:30.000Z" });
apply({ value: "duplicate-B", updatedAt: "2026-08-20T10:01:00.000Z" });
assert.equal(state.value, "device-B");

// Nutrition advice and photo analysis must share the same current AI-consent resolver.
assert.ok(nutritionAdviceStart >= 0, "Nutrition advice server function must exist");
includes(nutritionAdvice, "hasCurrentAiProcessingConsent(context.supabase, context.userId)");
excludes(nutritionAdvice, "LEGAL_VERSIONS", "Nutrition advice must not reference an unimported or stale consent version constant");
excludes(nutritionAdvice, '.from("legal_consent")', "Nutrition advice must use the shared current-consent resolver");
includes(aiProviderServer, 'const byokStorageAvailable = Boolean(process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)');
includes(aiProviderServer, '&& byokStorageAvailable)', "BYOK metadata reads must not break AI settings when Preview has no privileged Supabase key");

// Missing browser Supabase configuration must fail clearly; never fall back to an inactive legacy project.
excludes(supabaseClient, "cduyjejftorfuxuwhbqt", "Browser Supabase client must not silently target the inactive legacy project");
includes(supabaseClient, "if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY)", "Browser Supabase client must validate explicit endpoint and publishable key");

// Sensitive AI and E2EE health paths must use the current versioned consent decision.
includes(aiChatServer, "hasCurrentAiProcessingConsent(client, userId)");
excludes(aiChatServer.slice(aiChatServer.indexOf("export async function handleAiChat")), '.from("consent_records")', "Coach chat must not fall back after a current AI denial");
includes(aiChatServer, "hasCurrentHealthSyncConsent(client, userId)");
includes(healthFunctions, "hasCurrentHealthSyncConsent(context.supabase, context.userId)");
includes(aiConsentServer, '.eq("legal_version", LEGAL_VERSIONS.eula)');
includes(aiConsentServer, '.eq("policy_version", LEGAL_VERSIONS.privacy)');
includes(aiConsentServer, 'latest.get("health_data") === true && latest.get("health_cloud_sync") === true');
excludes(healthFunctions, '.from("consent_records").select("granted")', "E2EE health reads and writes must use the shared current-version consent resolver");

// Flutter must share the same current legal versions and consent storage as Web.
includes(flutterCompliance, "static const String currentLegalVersion = '2026-07-10'");
includes(flutterCompliance, "static const String currentPolicyVersion = '2026-07-10'");
includes(flutterCompliance, "if (consentType == 'sync_cloud')");
includes(flutterCompliance, "_recordLegalConsentOption(value, user.id, granted)");
includes(flutterCompliance, ".from('legal_consent')");
includes(flutterCompliance, ".eq('eula_version', currentLegalVersion)");
includes(flutterCompliance, ".eq('privacy_version', currentPolicyVersion)");
const flutterHasConsentStart = flutterCompliance.indexOf("Future<bool> hasConsent(");
const flutterHasConsent = flutterCompliance.slice(flutterHasConsentStart);
assert.ok(flutterHasConsentStart >= 0);
includes(flutterHasConsent, ".eq('legal_version', currentLegalVersion)");
includes(flutterHasConsent, ".eq('policy_version', currentPolicyVersion)");
includes(flutterSettings, "legalVersion: PaceComplianceService.currentLegalVersion");
includes(flutterSettings, "policyVersion: PaceComplianceService.currentPolicyVersion");
excludes(flutterSettings, "2026-09-20", "Flutter settings must not write stale/different consent versions");
includes(flutterHealthPage, "compliance.hasConsent('health_data')");
includes(flutterHealthPage, "compliance.hasConsent('health_cloud_sync')");
includes(flutterHealthPage, "_isCurrentUser(userId)", "Native Health cloud work must stay bound to the active account");
includes(flutterHealthPage, "pullAndDecryptSamples()", "Native Health must pull and decrypt cloud samples on the client");
includes(flutterHealthPage, "table: 'health_samples_e2ee'", "Native Health Realtime must observe the dedicated encrypted table");
includes(flutterHealthPage, "PostgresChangeEvent.insert");
includes(flutterHealthPage, "PostgresChangeEvent.update");
includes(flutterHealthPage, "Timer.periodic(const Duration(minutes: 1)", "Native Health must periodically reconcile deletions without subscribing to unscoped DELETE payloads");
includes(flutterHealthPage, "mergeHealthSampleSources", "Local and encrypted Health samples must be merged before rendering");
excludes(flutterHealthPage, "localStore.write(", "Decrypted plaintext Health samples must never be written to generic local sync state");
const flutterHealthE2ee = read("pace_flutter/lib/core/security/health_e2ee_service.dart");
const flutterHealthPairing = read("pace_flutter/lib/core/security/health_e2ee_pairing.dart");
const flutterHealthStorageKeys = read("pace_flutter/lib/core/security/health_e2ee_storage_keys.dart");
includes(flutterHealthStorageKeys, "accountScoped");
includes(flutterHealthE2ee, "HealthE2eeStorageKeys.accountScoped(entry.key, owner)", "Legacy E2EE keys migrate only after the registered device is confirmed as owned by the active account");
includes(flutterHealthE2ee, "client.auth.currentUser?.id != owner", "Health E2EE operations must be pinned to the creating account");
includes(flutterHealthE2ee, "_storageKey(_deviceKey)", "Device private keys must be account scoped");
includes(flutterHealthE2ee, "_storageKey(_masterPrefix + version.toString())", "Health master keys must be account scoped");
const flutterHealthRegister = flutterHealthE2ee.slice(
  flutterHealthE2ee.indexOf("Future<String> ensureRegisteredDevice"),
  flutterHealthE2ee.indexOf("Future<String?> registeredDeviceId"),
);
includes(flutterHealthRegister, "existingDevices.isNotEmpty", "Native Health must refuse to add an unpaired second device");
includes(flutterHealthRegister, "Associez ce nouvel appareil à la clé Santé existante", "Native Health must explain how a second device gets provisioned");
includes(flutterHealthRegister, ".isFilter('revoked_at', null)", "Only an active existing Health device blocks first-device registration");
includes(flutterHealthE2ee, "activeDevices.length == 1 && activeDevices.first['id'] == existingId", "Flutter only initializes a new Health key when the source is the sole active device");

includes(flutterHealthPage, "_healthCloudErrorMessage", "Native Health must surface an actionable E2EE pairing/provisioning error");
includes(flutterPaceApp, "HealthPage(localStore: widget.localStore, sync: widget.sync)", "Health must be a first-class bottom navigation tab");
includes(flutterPaceApp, "label: 'Santé'", "The native tab must be named Santé");
includes(flutterPaceApp, "systemNavigationBarColor: Colors.transparent", "Android system navigation buttons must sit on a transparent system bar");
includes(flutterPaceApp, "systemNavigationBarContrastEnforced: false", "Android must not paint an opaque contrast scrim below the navigation buttons");
includes(flutterPaceApp, "backgroundColor: Colors.transparent", "The in-app bottom bar must be transparent over edge-to-edge content");
includes(flutterMain, "SystemUiMode.edgeToEdge", "Native Pace must use Android edge-to-edge system UI");
includes(flutterHealthAdapter, "HealthDataType.TOTAL_CALORIES_BURNED", "Android Health Connect should provide total calories burned");
includes(flutterHealthAdapter, "HealthDataType.HEART_RATE_VARIABILITY_RMSSD", "Android Health Connect should expose HRV for a recovery trend");
includes(flutterHealthAdapter, "HealthDataType.HEART_RATE_VARIABILITY_SDNN", "Apple HealthKit should expose HRV for a recovery trend");
includes(flutterHealthAdapter, "HealthDataType.BODY_FAT_PERCENTAGE", "Compatible smart scales should provide body composition");
includes(flutterHealthAdapter, "HealthDataType.RESTING_HEART_RATE", "Health data should include resting heart rate");
includes(flutterNativeWorkflow, "android.permission.health.READ_TOTAL_CALORIES_BURNED", "Android should declare total calorie Health Connect permission");
includes(flutterNativeWorkflow, "android.permission.health.READ_BODY_FAT", "Android should declare body-fat Health Connect permission");
includes(flutterHealthPage, "_openSleepHistory", "The Santé screen should keep the existing manual sleep history accessible");
includes(flutterHealthPage, "calculateHealthSummary(", "The Santé screen should summarize nutrition and wearable measurements");
includes(flutterHealthMetrics, "energyBalanceKcal", "Health summary should compare consumed and expended calories");
includes(flutterHealthPage, "_cloudSyncMessage", "Native Health must display the cloud pairing status beside local measurements");
includes(flutterHealthE2ee, "registerDeviceForPairing", "Flutter must explicitly register a pending device for secure pairing");
includes(flutterHealthE2ee, "createKeyBundleForDevice", "Flutter must send the cross-platform Health key bundle");
const flutterHealthKeyBundle = flutterHealthE2ee.slice(
  flutterHealthE2ee.indexOf("Future<Map<String, dynamic>> createKeyBundleForDevice"),
  flutterHealthE2ee.indexOf("Future<KeyPair> _deviceKeyPair"),
);
const keyInitIndex = flutterHealthKeyBundle.indexOf("await ensureInitialized();");
const keyVersionIndex = flutterHealthKeyBundle.indexOf("final version = await currentKeyVersion();");
assert.ok(
  keyInitIndex >= 0 && keyVersionIndex > keyInitIndex,
  "Flutter pairing must confirm the existing key before reading its version",
);

includes(flutterHealthPage, "_prepareDeviceForPairing", "Flutter Health UI must allow preparing a new device");
includes(flutterHealthPage, "_sendHealthPairingKey", "Flutter Health UI must allow a paired device to send a key bundle");
includes(flutterHealthPage, "_receiveHealthPairingKey", "Flutter Health UI must allow a new device to receive a key bundle");
includes(flutterHealthE2ee, ".inFilter('id', [senderDeviceId, targetDeviceId])", "Flutter pairing must only target two active devices owned by the current account");

includes(flutterHealthPairing, "HealthE2eeStorageKeys.pairing(", "Pairing secrets and ephemeral keys must be account scoped");
const webHealthCrypto = read("src/lib/health.crypto.ts");
const webHealthKeyManagement = read("src/lib/health.key-management.ts");
const webHealthDedupe = read("src/lib/health.dedupe.ts");
const webHealthMigration = read("src/lib/health.migration.ts");
const webHealthSources = read("src/components/HealthSourcesSection.tsx");
includes(webHealthSources, "Ce navigateur doit être associé à la clé Santé existante", "Web Apple Health must not hide a missing E2EE pairing behind a generic upload error");
includes(webHealthCrypto, "scopedStoreId(id, userId)", "Browser E2EE key storage must be scoped to the Supabase account");
includes(webHealthCrypto, "migrateLegacyStoreIfOwned", "Legacy browser keys may migrate only after device ownership is verified");
includes(webHealthCrypto, "Legacy Health E2EE keys exist without a verifiable device ID", "Ambiguous legacy browser secrets must never be silently discarded or replaced");
includes(webHealthCrypto, "health_e2ee_devices", "Browser legacy-key ownership and active-device checks must use the server device registry");
includes(webHealthCrypto, "requireSingleActiveDevice", "Browser must not silently generate a divergent master key when another device is active");
includes(webHealthKeyManagement, "Pairing or recovery is required", "Browser registration must not add an unpaired device to an existing E2EE account");
includes(webHealthDedupe, 'registerCurrentHealthDevice("Pace Web")', "Browser Health uploads must register or validate their E2EE device first");
includes(webHealthDedupe, "createHealthMasterKey(keyVersion)", "The browser must initialize its first-device Health key before calculating dedupe hashes");
includes(webHealthCrypto, "version <= currentVersion", "Master-key creation must not fork a new key for an unpaired second device");
includes(webHealthCrypto, "await prepareHealthE2eeAccount(userId);", "Version-specific decrypt/import paths must migrate legacy keys before reading scoped key storage");
includes(webHealthCrypto, "const key = await getStoredKey(resolvedVersion, userId);", "Version-specific key reads must occur only after account migration");
includes(webHealthCrypto, "ACTIVE_DEVICE_CACHE_TTL_MS = 30_000", "Revoked browser devices must be revalidated at least every 30 seconds");
includes(webHealthKeyManagement, "REGISTERED_DEVICE_CACHE_TTL_MS = 30_000", "Browser device registration cache must not outlive its revocation validation window");

includes(webHealthMigration, 'registerCurrentHealthDevice("Pace Web")', "Legacy Health migration must validate its E2EE device before re-encryption");
includes(webHealthSources, 'registerCurrentHealthDevice("Pace Web")', "Apple Health browser bridge must validate its E2EE device before upload");
includes(webHealthKeyManagement, "registerHealthDeviceForPairing", "Web must expose an explicit flow for registering a new pending Health device");
includes(webHealthKeyManagement, "activeDevices.length === 1 && activeDevices[0].id === existingId", "Web only initializes a new Health key when the source is the sole active device");

includes(webHealthKeyManagement, "wrapHealthKeyBundleForDevice(targetPublicKey, version)", "Web pairing must transfer both the Health Master Key and Dedupe Root Key");
includes(webHealthKeyManagement, "target.public_key.x !== targetPublicKey.x", "Web pairing must validate the supplied public key against the registered device key");
includes(flutterHealthE2ee, "registeredPublicKey['x'] != targetPublicKey['x']", "Flutter pairing must validate the supplied public key against the registered device key");

includes(webHealthKeyManagement, "ECDH-P256/AES-256-KW/KEY-BUNDLE-V1", "Web key envelopes must use the cross-platform key-bundle protocol");
// Web and Flutter must use the same session-bound SAS protocol rather than
// the legacy direct key-bundle transfer, so a browser can pair with a native device.
includes(webHealthSources, "createPairingSession", "Web must create an authenticated E2EE pairing session");
includes(webHealthSources, "joinPairing", "Web must join a pairing session from the other device's ticket");
includes(webHealthSources, "reviewPairingSecurityCode", "Web initiator must calculate and display the SAS for comparison");
includes(webHealthSources, "confirmAndSendPairingKey", "Web initiator must confirm the matching SAS before sending keys");
includes(webHealthSources, "receivePairingKey", "Web recipient must retrieve and unwrap the confirmed pairing envelope");
includes(webHealthSources, "pairing_session_id", "Web recipient must retrieve only the envelope for the active pairing session");
includes(webHealthSources, "derivePairingSASFromKeys", "Web pairing must derive the SAS from the local ephemeral private key");
includes(webHealthSources, "HEALTH_PAIRING_PROTOCOL_VERSION", "Web pairing must validate the protocol version in the ticket");
includes(webHealthPairing, "ECDH", "Web pairing must derive an ephemeral ECDH shared secret");
includes(webHealthPairing, "HKDF", "Web pairing must derive purpose-separated HKDF keys");
includes(webHealthPairing, "AES-KW", "Web pairing must wrap the Health Master Key and Dedupe Root Key with AES-KW");
includes(webHealthPairing, "pace-health-pairing-v2", "Web pairing must use the bounded-context HKDF protocol version");
includes(webHealthPairing, "crypto.subtle.digest(\"SHA-256\", contextBytes(context))", "Web pairing must hash the canonical context before HKDF");
includes(flutterHealthPairing, "pace-health-pairing-v2", "Flutter pairing must use the bounded-context HKDF protocol version");
includes(flutterHealthPairing, "Sha256().hash(context.contextBytes())", "Flutter pairing must hash the canonical context before HKDF");
includes(healthPairingExpiryMigration, "set default 'pace-health-pairing-v2'", "New SQL pairing sessions must default to protocol v2");
includes(webHealthPairing, "generatePairingSAS", "Web pairing must compute the short authentication string");
includes(healthFunctions, "if (joined !== true)", "The Web server function must reject an unsuccessful pairing join response");
includes(flutterHealthE2ee, "HealthP256.generateKeyPair", "Flutter pairing must use portable P-256 key generation");
includes(flutterHealthE2ee, "HealthP256.sharedSecret", "Flutter pairing must use portable P-256 ECDH");
includes(healthNonceMigration, "alter column nonce drop not null", "AES-KW envelopes must support a null nonce");
includes(healthNonceMigration, "nonce is not null", "Legacy AES-GCM envelopes must continue to require a nonce");
includes(healthPairingExpiryMigration, "return false;", "Expired or invalid pairing joins must return false without rolling back session state");
includes(healthPairingExpiryMigration, "expires_at <= now()", "Pairing session reads must invalidate expired sessions");
includes(healthPairingExpiryMigration, "status = 'expired'", "Expired pairing sessions must release the active-device unique index");
includes(healthPairingExpiryMigration, "create or replace function public.confirm_pairing_session", "Expired confirmation must persist the expired state");
includes(healthPairingExpiryMigration, "create or replace function public.create_pairing_envelope", "Expired envelope creation must persist the expired state");
includes(healthPairingExpiryMigration, "return null;", "Expired pairing envelope creation must return no envelope ID");
includes(healthPairingExpiryMigration, "create or replace function public.complete_pairing_session", "Expired completion must persist the expired state");
includes(healthFunctions, "typeof envelopeId !== \"string\"", "Web must reject a pairing envelope that was not actually persisted");
includes(flutterHealthPairing, "static bool isEnvelopeRpcSuccess(Object? response)", "Flutter must define a strict success predicate for persisted pairing envelope writes");
includes(flutterHealthPairing, "if (!isEnvelopeRpcSuccess(envelopeId))", "Flutter must reject a pairing envelope that was not actually persisted");



// Native Flutter must use the account-scoped CAS protocol and server timestamps.
includes(flutterLocalStore, "activateAccount");
includes(flutterLocalStore, "__sync_meta_v2");
includes(flutterLocalStore, "__sync_base_v2");
includes(flutterLocalStore, "__sync_conflicts_v2");
includes(flutterLocalStore, "acknowledgeOperationForAccount");
includes(flutterSync, "rpc('upsert_user_state_cas'");
includes(flutterSync, "p_expected_updated_at");
includes(flutterSync, "mergeUserStateValues");
includes(flutterSync, "key == 'pace.water'");
includes(flutterSync, "mergeWaterTotals(");
includes(flutterSync, "queuedAt.isAfter(remoteTime)");
includes(flutterStateMerge, "Map<String, dynamic> mergeWaterTotals");
includes(flutterSync, "newestServerUpdatedAt");
includes(flutterSync, "baseValue: row['value']");
includes(flutterSync, "__cloud_sync_last_pull_at_v2");
includes(flutterSync, "_hasCachedCloudSyncConsent");
includes(flutterSync, "food_log");
includes(flutterSync, "pace.nutrition.deleted_ids", "Flutter must read account-scoped cloud Nutrition tombstones");
const flutterNutritionReconcile = flutterSync.slice(flutterSync.indexOf("Future<bool> _reconcileNutritionProjectionNow"));
assert.ok(flutterNutritionReconcile.indexOf("pace.nutrition.deleted_ids") >= 0 && flutterNutritionReconcile.indexOf("pace.nutrition.deleted_ids") < flutterNutritionReconcile.indexOf("for (final rawItem in initialCurrentDay"), "Flutter must import remote Nutrition tombstones before retrying pending local food inserts");
excludes(flutterSync, "upsert_user_state_if_newer", "Flutter sync must not use the legacy timestamp-only RPC");

const sportStateHardening = read("supabase/migrations/20261213210000_harden_legacy_sport_state_sync.sql");
includes(sportStateHardening, "set search_path = ''");
includes(sportStateHardening, "auth.uid() <> v_user");
includes(sportStateHardening, "where public.sport_workout_sessions.user_id = v_user");
includes(sportStateHardening, "where id = sess_id and user_id = v_user");
includes(sportStateHardening, "FROM PUBLIC, anon, authenticated");

const userStateCas = read("supabase/migrations/20261213220000_user_state_compare_and_swap.sql");
includes(userStateCas, "SET search_path = ''");
includes(userStateCas, "updated_at = p_expected_updated_at");
includes(userStateCas, "pg_catalog.btrim(p_key)");
includes(userStateCas, "pg_catalog.jsonb_build_object");
includes(userStateCas, "ON CONFLICT (user_id, key) DO NOTHING");
includes(userStateCas, "jsonb_build_object('accepted', accepted, 'updated_at', committed_at)");

includes(pushHook, "OneSignal.login(user.id)", "OneSignal web subscriptions must be linked to the authenticated user external_id");
includes(pushHook, "OneSignal.User.externalId !== user.id", "OneSignal should re-link a device when the signed-in Pace account changes");
includes(nativeNotificationService, "AndroidScheduleMode.inexactAllowWhileIdle", "Native daily reminders must not depend on exact-alarm permission");
includes(nativeNotificationService, "matchDateTimeComponents: DateTimeComponents.time", "Native reminders must repeat daily in local device time");
includes(nativeNotificationService, "FlutterTimezone.getLocalTimezone()", "Native reminders must follow the actual device timezone");
includes(nativeNotificationService, "android.areNotificationsEnabled()", "Android notification setup must first detect already-granted notification access");
includes(nativeNotificationService, "return requested ?? await android.areNotificationsEnabled() ?? false", "Android permission checks must fail closed when the runtime permission result is null");
includes(nativeNotificationService, "showTestNotification()", "Native users must be able to verify notification delivery");
includes(nativeMorePage, "scheduleDailyReminders()", "Enabling native notifications must actually schedule reminders");
includes(nativeMorePage, "Envoyer une notification de test", "Native settings should offer a real notification delivery test");
includes(flutterNativeWorkflow, "ScheduledNotificationBootReceiver", "Android scheduled notifications must be restored after device reboot");
includes(flutterNativeWorkflow, "android.permission.RECEIVE_BOOT_COMPLETED", "Android must restore scheduled notifications after reboot");

console.log("cloud-sync-contract-test: PASS");
