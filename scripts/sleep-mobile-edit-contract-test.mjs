import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/routes/sleep.tsx", "utf8");

assert.ok(source.includes("const userEditedRef = useRef(false)"),
  "The sleep form must track edits synchronously before React state settles");
assert.ok(source.includes("if (userEditedRef.current) return;"),
  "Cloud or domain hydration must not overwrite an active user draft");
for (const [field, value] of [["start", "e.target.value"], ["end", "e.target.value"], ["quality", "v"]]) {
  const pattern = new RegExp("userEditedRef\\\\.current = true;[\\\\s\\\\S]{0,100}set" +
    field[0].toUpperCase() + field.slice(1) + "\\\\(");
  assert.match(source, pattern,
    "Editing " + field + " must set the synchronous guard before updating state");
}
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
  autosaveBlock.includes("userEditedRef.current = false;") &&
  autosaveBlock.includes("setHasUserEdited(false);"),
  "After a successful local commit, the edit guard must be released for later remote hydration");

console.log("sleep-mobile-edit-contract-test: PASS");
