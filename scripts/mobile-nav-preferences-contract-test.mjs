import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/hooks/use-nav-prefs.tsx", "utf8");
const sidebar = fs.readFileSync("src/components/AppSidebar.tsx", "utf8");
assert.match(source, /const normalizeBottom = \(arr: unknown\): NavItemKey\[\] => clean\(arr\)/,
  "The horizontal bar must preserve the exact selected shortcuts");
assert.doesNotMatch(source, /slice\(-5\)|slice\(0,\s*5\)|BOTTOM_DEFAULT\.filter/,
  "The horizontal bar must not enforce five shortcuts or refill defaults");
assert.match(source, /return src\.includes\(key\) \? src\.filter\(\(x\) => x !== key\) : \[\.\.\.src, key\]/,
  "Every navigation item, including Home, must be independently toggleable");
assert.match(sidebar, /grid-flow-col auto-cols-\[minmax\(3\.5rem,1fr\)\]/,
  "The mobile tab bar must adapt to the selected count and scroll beyond five shortcuts");
assert.doesNotMatch(sidebar, /grid-cols-5/, "The mobile tab bar must not remain locked to five columns");
assert.match(source, /\[\.\.\.new Set\(arr\.filter/,
  "Stored shortcut selections must be deduplicated without changing their order");

const clean = (arr, allowed) => [...new Set(arr.filter((item) => allowed.has(item)))];
const toggle = (arr, key, allowed) => {
  const src = clean(arr, allowed);
  return src.includes(key) ? src.filter((item) => item !== key) : [...src, key];
};
const allowed = new Set(["/", "/nutrition", "/sport", "/work", "/assistant", "/settings"]);
assert.deepEqual(toggle(["/", "/nutrition", "/sport"], "/nutrition", allowed), ["/", "/sport"]);
assert.deepEqual(toggle(["/", "/sport"], "/assistant", allowed), ["/", "/sport", "/assistant"]);
assert.deepEqual(toggle(["/"], "/", allowed), []);
assert.deepEqual(toggle([], "/work", allowed), ["/work"]);
assert.deepEqual(clean(["/sport", "/sport", "/nutrition"], allowed), ["/sport", "/nutrition"]);

console.log("mobile-nav-preferences-contract-test: PASS");
