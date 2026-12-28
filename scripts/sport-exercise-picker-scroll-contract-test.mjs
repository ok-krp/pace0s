import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const picker = readFileSync(new URL("../src/components/SportExercisePicker.tsx", import.meta.url), "utf8");
const sport = readFileSync(new URL("../src/routes/sport.tsx", import.meta.url), "utf8");

assert.match(picker, /max-h-\[min\(22rem,55dvh\)\]/, "exercise list must have a viewport-bounded height");
assert.match(picker, /overflow-y-auto/, "exercise list must scroll vertically");
assert.match(picker, /overscroll-contain/, "scroll gestures must not chain into the parent dialog");
assert.match(picker, /touch-pan-y/, "touch scrolling must be explicitly enabled");
assert.match(picker, /onTouchMove=\{\(event\) => event\.stopPropagation\(\)\}/, "touch gestures must stay inside the exercise list");
assert.match(sport, /DialogContent className="max-w-lg overflow-hidden"/, "program editor must not compete with the exercise list for scroll");
assert.match(sport, /max-h-\[min\(70dvh,calc\(85vh-6rem\)\)\].*overflow-y-auto/s, "program editor body must remain independently scrollable");


const root = readFileSync(new URL("../src/routes/__root.tsx", import.meta.url), "utf8");

assert.match(root, /pace-main-content[^"]*flex-none/, "main route content must not shrink inside the scrollable flex column");
assert.match(root, /pace-main-content[^"]*pb-\[calc\(6\.75rem\+max\(0\.5rem,env\(safe-area-inset-bottom\)\)\)\]/, "all route tabs must reserve the bottom tab bar and device safe area");
const mainClass = root.match(/<main className="([^"]+)">/)?.[1] ?? "";
assert.ok(mainClass.length > 0 && !mainClass.includes("pb-["), "bottom clearance must be attached to the content flow, not only the viewport shell");

console.log("Mobile exercise picker and bottom navigation scroll contracts: 10 assertions passed.");
