import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const source = fs.readFileSync(path.join(root, "src/hooks/use-health.tsx"), "utf8");

const channelSetup = source.indexOf("const nextChannel = createPrivateRealtimeChannel(channelName);");
const callbackRegistration = source.indexOf('nextChannel.on(\n          "postgres_changes"');
const subscribe = source.indexOf("void nextChannel.subscribe();");

assert.ok(channelSetup >= 0, "health E2EE realtime channel must be private when public channels are disabled");
assert.ok(source.includes("const channelName = `pace-user-state:${user.id}`;"), "health must join the account topic authorized by realtime.messages RLS");
assert.match(source, /isLegalCategoryAllowed\("sync_cloud"\)/, "health realtime must respect cloud-sync consent");
assert.ok(callbackRegistration > channelSetup, "health E2EE postgres_changes callback must be registered after channel creation");
assert.ok(subscribe > callbackRegistration, "health E2EE channel must subscribe only after postgres_changes callbacks are registered");
assert.match(source, /window\.setInterval\(\(\) => \{[\s\S]*refresh\(\)[\s\S]*\}, 60_000\)/, "Health must reconcile periodically if Realtime is unavailable");


assert.match(source, /supabase\.removeChannel\(current\)/);

console.log("health E2EE realtime contract: PASS");

assert.equal(source.includes("supabase.channel("), false, "Health E2EE must not create a public Realtime channel");
