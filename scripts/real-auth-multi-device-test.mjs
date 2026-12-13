import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const email = process.env.E2E_TEST_EMAIL;
const password = process.env.E2E_TEST_PASSWORD;

if (!url || !key || !email || !password) {
  throw new Error(
    "Missing SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, E2E_TEST_EMAIL or E2E_TEST_PASSWORD. " +
    "The target project must be selected explicitly; no legacy project fallback is allowed.",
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

const userA = await signIn(a, "device A");
const userB = await signIn(b, "device B");
assert.equal(userA, userB, "A and B must authenticate the same account");

const keyName = "pace.e2e.auth-sync." + crypto.randomUUID();
const topic = "pace-user-state:" + userA;
const channelOptions = { config: { private: true } };
const channelA = a.channel(topic, channelOptions);
const channelB = b.channel(topic, channelOptions);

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

function waitForKey(channel, expectedKey, label, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(label + " did not receive user_state_changed for " + expectedKey)),
      timeoutMs,
    );
    channel.on("broadcast", { event: "user_state_changed" }, (message) => {
      const payload = message?.payload ?? message;
      if (payload?.key === expectedKey) {
        clearTimeout(timer);
        resolve(payload);
      }
    });
  });
}

async function write(client, marker) {
  const { data, error } = await client.rpc("upsert_user_state_if_newer", {
    p_user_id: userA,
    p_key: keyName,
    p_value: { marker, source: "real-auth-multi-device-test" },
    p_updated_at: new Date().toISOString(),
    p_updated_by: marker,
  });
  if (error) throw error;
  assert.equal(data?.accepted, true, "write " + marker + " was rejected");
}

async function readCanonical(client, expectedMarker) {
  const { data, error } = await client.from("user_state")
    .select("key,value,updated_by")
    .eq("user_id", userA)
    .eq("key", keyName)
    .maybeSingle();
  if (error) throw error;
  assert.equal(data?.value?.marker, expectedMarker);
  assert.equal(data?.updated_by, expectedMarker);
}

try {
  // Register listeners before joining, and join the exact same private topic
  // used by the production client and the database trigger.
  const seenByB = waitForKey(channelB, keyName, "device B");
  const seenByA = waitForKey(channelA, keyName, "device A");
  await Promise.all([subscribed(channelA, "A"), subscribed(channelB, "B")]);

  await write(a, "device-a");
  await seenByB;
  await readCanonical(b, "device-a");

  const secondEventByA = waitForKey(channelA, keyName, "device A second write");
  await write(b, "device-b");
  await secondEventByA;
  await readCanonical(a, "device-b");

  console.log("real-auth-multi-device-test: PASS (two Auth sessions, private Broadcast, canonical readback)");
} finally {
  await Promise.allSettled([
    a.from("user_state").delete().eq("user_id", userA).eq("key", keyName),
    a.removeChannel(channelA),
    b.removeChannel(channelB),
    a.auth.signOut(),
    b.auth.signOut(),
  ]);
}
