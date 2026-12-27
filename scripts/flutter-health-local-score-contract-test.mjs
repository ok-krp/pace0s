import assert from "node:assert/strict";
import fs from "node:fs";

const health = fs.readFileSync("pace_flutter/lib/features/health/health_page.dart", "utf8");
const dashboard = fs.readFileSync("pace_flutter/lib/features/dashboard/dashboard_page.dart", "utf8");
const model = fs.readFileSync("pace_flutter/lib/features/dashboard/dashboard_model.dart", "utf8");
const localStore = fs.readFileSync("pace_flutter/lib/core/storage/local_store.dart", "utf8");

assert.match(health, /healthConsent = await compliance\.hasConsent\('health_data'\)/,
  "Native active-energy data must only be read with health-data consent");
assert.match(health, /sample\.type == 'active_energy_burned'/,
  "Native aggregation must use actual active-energy samples");
assert.match(health, /sample\.value \/ 4\.184/,
  "Active energy expressed in kJ must be converted to kcal");
assert.match(health, /pace\.__health\.kcal_active_by_day/,
  "Daily active energy must be saved under a device-local key");
assert.match(health, /enqueueSync:\s*false/,
  "Health energy samples must not be copied to generic cloud user_state");
assert.match(dashboard, /pace\.__health\.kcal_active_by_day/,
  "The native dashboard must consume the local active-energy aggregates");
assert.match(dashboard, /addChangeListener\(_onLocalStoreChange\)/,
  "The native dashboard must refresh after the Health page updates local energy data");
assert.match(model, /kcalActiveByDay\[day\]/,
  "Native daily scoring must include active energy only for the current day");
assert.match(model, /burned > 250 \? \(burned \* 0\.6\)\.roundToDouble\(\) : 0/,
  "Native score must use the same 60% activity-energy adjustment threshold as web");
assert.match(localStore, /if \(enqueueSync\) \{/,
  "LocalStore must allow device-local writes to bypass the cloud sync outbox");

const kcalFromUnit = (value, unit) => unit.toLowerCase().includes("kj") ? value / 4.184 : value;
assert.equal(Math.round(kcalFromUnit(418.4, "kJ")), 100);
assert.equal(kcalFromUnit(123, "kcal"), 123);

console.log("flutter-health-local-score-contract-test: PASS");
