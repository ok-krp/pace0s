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

console.log("Sport exercise picker scroll contract: 7 assertions passed.");
