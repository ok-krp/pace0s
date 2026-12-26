import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync("src/styles.css", "utf8");
assert.match(css, /\.pace-app-shell::before,[\s\S]*\.pace-app-shell::after/,
  "Top and bottom edge fades must belong to the app shell");
assert.match(css, /pointer-events:\s*none/,
  "Decorative fades must not block taps");
assert.match(css, /filter:\s*blur\(18px\)/,
  "Edge shading must be softly blurred");
assert.match(css, /linear-gradient\(\s*to bottom/,
  "Top edge must fade gradually toward the center");
assert.match(css, /linear-gradient\(\s*to top/,
  "Bottom edge must fade gradually toward the center");
assert.match(css, /\.dark \.pace-app-shell::before[\s\S]*\.dark \.pace-app-shell::after/,
  "Dark mode must have appropriately stronger edge shading");

console.log("screen-edge-fade-contract-test: PASS");
