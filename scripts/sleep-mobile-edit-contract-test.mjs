import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/routes/sleep.tsx", "utf8");
assert.match(source, /useRef, useState from "react"/,
  "Sleep form must keep a synchronous edit guard");
assert.match(source, /const userEditedRef = useRef\(false\)/,
  "Sleep form must track user edits before React state settles");
assert.match(source, /if \(userEditedRef\.current\) return;[\s\S]*const stored = entries\[today\]/,
  "Hydration and sync updates must not overwrite an active user draft");
for (const field of ["start", "end", "quality"]) {
  assert.match(source, new RegExp(`userEditedRef\\.current = true;[\\s\\S]{0,100}set${field[0].toUpperCase()+field.slice(1)}\\(`),
    `Editing ${field} must set the synchronous guard before updating state`);
}
assert.match(source, /setInterval\(refreshDay, 60_000\)[\s\S]*visibilitychange/,
  "The mobile form must notice a local-day rollover while it remains open");
assert.ok(source.includes("if (lastDayRef.current !== today)") && source.includes("userEditedRef.current = false;") && source.includes("setHasUserEdited(false);"),
  "A new local day must reset the edit guard and hydrate the new date");
assert.match(source, /if \(!cloudLoaded \|\| !hasUserEdited\) return;/,
  "Autosave must wait for cloud hydration and an explicit edit");
assert.match(source, /const timer = window\.setTimeout\(\(\) => \{[\s\S]*setEntries\(\(previous\) => \{/,
  "Sleep changes must continue to autosave through the domain store");

assert.match(source, /setEntries\\(\\(previous\\) => \\{[\\s\\S]*userEditedRef\\.current = false;[\\s\\S]*setHasUserEdited\\(false\\);/,\n  "After autosave commits, the guard must be released so later remote updates can hydrate.");\n\nconsole.log("sleep-mobile-edit-contract-test: PASS");
