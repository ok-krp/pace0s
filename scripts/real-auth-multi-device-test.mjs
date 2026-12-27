import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const email = process.env.E2E_TEST_EMAIL;
const password = process.env.E2E_TEST_PASSWORD;
const allowedProjectRef = process.env.E2E_ALLOWED_SUPABASE_PROJECT_REF;
const protectedProjectRefs = new Set([
  "tqvuosujpkwmypkbyikq", // Preview Clean is shared with Production.
  "ohkmiqkhzqekavypiugf", // Legacy PaceOS project; never use for disposable E2E writes.
]);

if (!url || !key || !email || !password || !allowedProjectRef) {
  throw new Error(
    "Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, E2E_TEST_EMAIL, E2E_TEST_PASSWORD " +
    "or E2E_ALLOWED_SUPABASE_PROJECT_REF. A dedicated E2E project must be selected explicitly.",
  );
}

const parsedUrl = new URL(url);
const suffix = ".supabase.co";
if (parsedUrl.protocol !== "https:" || !parsedUrl.hostname.endsWith(suffix)) {
  throw new Error("The Auth + Realtime test only accepts a canonical <project-ref>.supabase.co URL.");
}
const projectRef = parsedUrl.hostname.slice(0, -suffix.length);
if (!/^[a-z0-9]{20}$/.test(allowedProjectRef)) {
  throw new Error("E2E_ALLOWED_SUPABASE_PROJECT_REF must be a 20-character Supabase project ref.");
}
if (projectRef !== allowedProjectRef) {
  throw new Error(
    "Supabase target mismatch: URL project ref does not equal E2E_ALLOWED_SUPABASE_PROJECT_REF.",
  );
}
if (protectedProjectRefs.has(projectRef)) {
  throw new Error(
    "Refusing to mutate a protected PaceOS application database. " +
    "Use a separate, dedicated Supabase E2E project.",
  );
}

const makeClient = () => createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const a = makeClient();
const b = makeClient();

async function signIn(client, label) {
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(label + " sign-in failed: " + error.message);
  assert.ok(data.session?.access_token, label + " did not receive a real Auth session");
  return data.user.id;
}

function subscribed(channel, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + " Realtime subscribe timeout")), 15000);
    channel.subscribe((status, error) => {
      if (status === "SUBSCRIBED") {
        clearTimeout(timer);
        resolve();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        clearTimeout(timer);
        reject(new Error(label + " private Realtime subscription failed: " + (error?.message ?? status)));
      }
    });
  });
}

function createBroadcastInbox(channel, eventName, label) {
  const backlog = [];
  const waiters = [];
  const handler = (message) => {
    const payload = message?.payload ?? message;
    const index = waiters.findIndex((waiter) => waiter.predicate(payload));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(payload);
      return;
    }
    backlog.push(payload);
    if (backlog.length > 200) backlog.shift();
  };

  channel.on("broadcast", { event: eventName }, handler);

  return {
    waitFor(predicate, description, timeoutMs = 15000) {
      const index = backlog.findIndex(predicate);
      if (index >= 0) return Promise.resolve(backlog.splice(index, 1)[0]);

      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            const pendingIndex = waiters.indexOf(waiter);
            if (pendingIndex >= 0) waiters.splice(pendingIndex, 1);
            reject(new Error(label + " did not receive " + eventName + ": " + description));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    },
    close() {
      channel.off("broadcast", { event: eventName }, handler);
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(label + " listener closed before receiving " + eventName));
      }
    },
  };
}

async function expectOnBoth(inboxA, inboxB, table, id, operation, mutate) {
  const predicate = (payload) =>
    payload?.table === table && payload?.id === id && payload?.operation === operation;

  const result = await mutate();
  if (result?.error) throw result.error;

  const description = table + "/" + id + "/" + operation;
  const [payloadA, payloadB] = await Promise.all([
    inboxA.waitFor(predicate, description + " on device A"),
    inboxB.waitFor(predicate, description + " on device B"),
  ]);

  for (const payload of [payloadA, payloadB]) {
    assert.deepEqual(
      Object.keys(payload).sort(),
      ["id", "operation", "table"],
      "Sport Broadcast payload must contain metadata only",
    );
  }
  return result?.data;
}

async function assertReadable(client, table, id) {
  const { data, error } = await client.from(table).select("id").eq("id", id).maybeSingle();
  if (error) throw error;
  assert.equal(data?.id, id, "The second Auth session could not read " + table + "/" + id);
}

async function writeUserState(client, userId, keyName, marker) {
  const { data, error } = await client.rpc("upsert_user_state_if_newer", {
    p_user_id: userId,
    p_key: keyName,
    p_value: { marker, source: "real-auth-multi-device-test" },
    p_updated_at: new Date().toISOString(),
    p_updated_by: marker,
  });
  if (error) throw error;
  assert.equal(data?.accepted, true, "user_state write " + marker + " was rejected");
}

async function readCanonical(client, userId, keyName, expectedMarker) {
  const { data, error } = await client.from("user_state")
    .select("key,value,updated_by")
    .eq("user_id", userId)
    .eq("key", keyName)
    .maybeSingle();
  if (error) throw error;
  assert.equal(data?.value?.marker, expectedMarker);
  assert.equal(data?.updated_by, expectedMarker);
}

const ids = {
  exercise: crypto.randomUUID(),
  program: crypto.randomUUID(),
  session: crypto.randomUUID(),
  programItem: crypto.randomUUID(),
  workoutExercise: crypto.randomUUID(),
  workoutSet: crypto.randomUUID(),
  progressionTarget: crypto.randomUUID(),
};
const runId = crypto.randomUUID();
const keyName = "pace.e2e.auth-sync." + runId;
const namePrefix = "Pace E2E " + runId;
let userId = null;
let channelA = null;
let channelB = null;
let stateInboxA = null;
let stateInboxB = null;
let sportInboxA = null;
let sportInboxB = null;

async function cleanupSportRows() {
  const cleanup = [
    ["sport_progression_targets", ids.progressionTarget],
    ["sport_workout_sets", ids.workoutSet],
    ["sport_workout_exercises", ids.workoutExercise],
    ["sport_program_items", ids.programItem],
    ["sport_workout_sessions", ids.session],
    ["sport_programs", ids.program],
    ["sport_exercises", ids.exercise],
  ];
  const errors = [];
  for (const [table, id] of cleanup) {
    try {
      const { error } = await a.from(table).delete().eq("id", id);
      if (error) errors.push(table + ": " + error.message);
    } catch (error) {
      errors.push(table + ": " + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (errors.length) console.error("E2E cleanup warnings:", errors.join(" | "));
}

try {
  const userA = await signIn(a, "device A");
  userId = userA;
  const userB = await signIn(b, "device B");
  assert.equal(userA, userB, "A and B must authenticate the same account");

  const topic = "pace-user-state:" + userId;
  const channelOptions = { config: { private: true } };
  channelA = a.channel(topic, channelOptions);
  channelB = b.channel(topic, channelOptions);

  stateInboxA = createBroadcastInbox(channelA, "user_state_changed", "device A");
  stateInboxB = createBroadcastInbox(channelB, "user_state_changed", "device B");
  sportInboxA = createBroadcastInbox(channelA, "sport_data_changed", "device A");
  sportInboxB = createBroadcastInbox(channelB, "sport_data_changed", "device B");

  // Both independent Auth sessions join the account-scoped private topic used by the app and DB triggers.
  await Promise.all([subscribed(channelA, "A"), subscribed(channelB, "B")]);

  await writeUserState(a, userId, keyName, "device-a");
  await Promise.all([
    stateInboxB.waitFor((payload) => payload?.key === keyName, "user_state_changed on device B"),
  ]);
  await readCanonical(b, userId, keyName, "device-a");

  await writeUserState(b, userId, keyName, "device-b");
  await stateInboxA.waitFor((payload) => payload?.key === keyName, "user_state_changed on device A second write");
  await readCanonical(a, userId, keyName, "device-b");

  // INSERT: exercise, program, session, program item, workout exercise, set and progression target.
  await expectOnBoth(sportInboxA, sportInboxB, "sport_exercises", ids.exercise, "INSERT", () =>
    a.from("sport_exercises").insert({
      id: ids.exercise, user_id: userId, name: namePrefix + " Exercise", muscle: "test",
    }).select("id").single(),
  );
  await assertReadable(b, "sport_exercises", ids.exercise);

  await expectOnBoth(sportInboxA, sportInboxB, "sport_programs", ids.program, "INSERT", () =>
    a.from("sport_programs").insert({
      id: ids.program, user_id: userId, name: namePrefix + " Program", emoji: "🧪", days: [1],
    }).select("id").single(),
  );
  await assertReadable(b, "sport_programs", ids.program);

  await expectOnBoth(sportInboxA, sportInboxB, "sport_workout_sessions", ids.session, "INSERT", () =>
    a.from("sport_workout_sessions").insert({
      id: ids.session, user_id: userId, program_id: ids.program,
      name: namePrefix + " Session", is_temporary: false,
    }).select("id").single(),
  );
  await assertReadable(b, "sport_workout_sessions", ids.session);

  await expectOnBoth(sportInboxA, sportInboxB, "sport_program_items", ids.programItem, "INSERT", () =>
    a.from("sport_program_items").insert({
      id: ids.programItem, program_id: ids.program, exercise_id: ids.exercise,
      position: 0, sets: 3, reps: 10, weight: 20, rest_sec: 90,
    }).select("id").single(),
  );
  await assertReadable(b, "sport_program_items", ids.programItem);

  await expectOnBoth(sportInboxA, sportInboxB, "sport_workout_exercises", ids.workoutExercise, "INSERT", () =>
    a.from("sport_workout_exercises").insert({
      id: ids.workoutExercise, session_id: ids.session, exercise_id: ids.exercise,
      position: 0, note: "E2E insert",
    }).select("id").single(),
  );
  await assertReadable(b, "sport_workout_exercises", ids.workoutExercise);

  await expectOnBoth(sportInboxA, sportInboxB, "sport_workout_sets", ids.workoutSet, "INSERT", () =>
    a.from("sport_workout_sets").insert({
      id: ids.workoutSet, workout_exercise_id: ids.workoutExercise,
      set_number: 1, reps: 10, weight: 20, done: true,
    }).select("id").single(),
  );
  await assertReadable(b, "sport_workout_sets", ids.workoutSet);

  await expectOnBoth(sportInboxA, sportInboxB, "sport_progression_targets", ids.progressionTarget, "INSERT", () =>
    a.from("sport_progression_targets").insert({
      id: ids.progressionTarget, user_id: userId, exercise_id: ids.exercise,
      based_on_session_id: ids.session, target_sets: 3, target_reps: 10,
      target_weight: 22.5, strategy: "double_progression",
    }).select("id").single(),
  );
  await assertReadable(b, "sport_progression_targets", ids.progressionTarget);

  // UPDATE: every normalized table must notify both live sessions.
  const updates = [
    ["sport_exercises", ids.exercise, { notes: "E2E updated" }],
    ["sport_programs", ids.program, { name: namePrefix + " Program Updated" }],
    ["sport_workout_sessions", ids.session, { notes: "E2E updated" }],
    ["sport_program_items", ids.programItem, { reps: 11 }],
    ["sport_workout_exercises", ids.workoutExercise, { note: "E2E updated" }],
    ["sport_workout_sets", ids.workoutSet, { reps: 11 }],
    ["sport_progression_targets", ids.progressionTarget, { target_reps: 11 }],
  ];
  for (const [table, id, patch] of updates) {
    await expectOnBoth(sportInboxA, sportInboxB, table, id, "UPDATE", () =>
      a.from(table).update(patch).eq("id", id).select("id").single(),
    );
    await assertReadable(b, table, id);
  }

  // DELETE: remove children before parents so every trigger can resolve its OLD owner chain.
  const deletes = [
    ["sport_progression_targets", ids.progressionTarget],
    ["sport_workout_sets", ids.workoutSet],
    ["sport_workout_exercises", ids.workoutExercise],
    ["sport_program_items", ids.programItem],
    ["sport_workout_sessions", ids.session],
    ["sport_programs", ids.program],
    ["sport_exercises", ids.exercise],
  ];
  for (const [table, id] of deletes) {
    await expectOnBoth(sportInboxA, sportInboxB, table, id, "DELETE", () =>
      a.from(table).delete().eq("id", id).select("id").single(),
    );
  }

  console.log(
    "real-auth-multi-device-test: PASS (" +
    "two Auth sessions; user_state Broadcast; INSERT/UPDATE/DELETE on all seven Sport tables; " +
    "private event delivery to both sessions; cross-session row readback; cleanup; project " + projectRef + ")",
  );
} finally {
  if (userId) {
    await cleanupSportRows();
    const { error } = await a.from("user_state").delete().eq("user_id", userId).eq("key", keyName);
    if (error) console.error("E2E user_state cleanup warning:", error.message);
  }

  for (const inbox of [stateInboxA, stateInboxB, sportInboxA, sportInboxB]) inbox?.close();
  await Promise.allSettled([
    channelA ? a.removeChannel(channelA) : Promise.resolve(),
    channelB ? b.removeChannel(channelB) : Promise.resolve(),
    a.auth.signOut(),
    b.auth.signOut(),
  ]);
}
