import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/routes/sleep.tsx", "utf8");

assert.ok(source.includes("const userEditedRef = useRef(false)"),
  "The sleep form must track edits synchronously before React state settles");
assert.ok(source.includes("if (userEditedRef.current) return;"),
  "Cloud or domain hydration must not overwrite an active user draft");
assert.ok(source.includes("onChange={(e) => { userEditedRef.current = true; setStart(e.target.value);"),
  "The start-time input must set the synchronous guard before changing state");
assert.ok(source.includes("onChange={(e) => { userEditedRef.current = true; setEnd(e.target.value);"),
  "The end-time input must set the synchronous guard before changing state");
assert.ok(source.includes("onChange={(v) => { if (v != null) { userEditedRef.current = true; setQuality(v);"),
  "The quality input must set the synchronous guard before changing state");
assert.ok(source.includes("setInterval(refreshDay, 60_000)") &&
  source.includes('window.addEventListener("visibilitychange", refreshDay)'),
  "The form must detect local-day rollover while it remains mounted");
assert.ok(source.includes("if (lastDayRef.current !== today)") &&
  source.includes("userEditedRef.current = false;") &&
  source.includes("setHasUserEdited(false);"),
  "A new local day must reset the edit guard and hydrate the new date");
assert.ok(source.includes("if (!cloudLoaded || !hasUserEdited) return;"),
  "Autosave must wait for cloud hydration and an explicit user edit");

const autosaveStart = source.indexOf("const timer = window.setTimeout(() => {");
const autosaveEnd = source.indexOf("}, 350);", autosaveStart);
assert.ok(autosaveStart >= 0 && autosaveEnd > autosaveStart,
  "Sleep entries must continue to autosave after the debounce");
const autosaveBlock = source.slice(autosaveStart, autosaveEnd);
assert.ok(autosaveBlock.includes("setEntries((previous) => {") &&
  !autosaveBlock.includes("userEditedRef.current = false;") &&
  autosaveBlock.includes("setHasUserEdited(false);"),
  "After local autosave, keep the synchronous edit guard for the rest of the day so stale Realtime values cannot overwrite the user's saved times");

console.log("sleep-mobile-edit-contract-test: PASS");
