import assert from "node:assert/strict";
import { sanitizeNutritionItems } from "../src/lib/domain-store.ts";

const identicalMeals = Array.from({ length: 5 }, (_, index) => ({
  id: "00000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
  name: "Riz blanc",
  meal: "Déjeuner",
  kcal: 200,
  p: 4,
  c: 45,
  f: 1,
  qty: 1,
}));

const sanitized = sanitizeNutritionItems({
  "2026-12-17": identicalMeals,
});

assert.equal(
  sanitized["2026-12-17"].length,
  5,
  "Five separately identified identical meals must all be preserved",
);
assert.deepEqual(
  sanitized["2026-12-17"].map((item) => item.id),
  identicalMeals.map((item) => item.id),
  "Distinct meal IDs must remain distinct after sanitation",
);

const duplicateId = sanitizeNutritionItems({
  "2026-12-17": [
    { id: "same-id", name: "Old value", kcal: 100 },
    { id: "same-id", name: "Latest value", kcal: 150 },
    { id: "another-id", name: "Separate meal", kcal: 100 },
  ],
});
assert.deepEqual(
  duplicateId["2026-12-17"],
  [
    { id: "same-id", name: "Latest value", kcal: 150 },
    { id: "another-id", name: "Separate meal", kcal: 100 },
  ],
  "Only duplicate copies of the same stable ID may be collapsed; keep the latest value",
);

const overDailyCap = Array.from({ length: 501 }, (_, index) => ({
  id: "cap-" + index,
}));
const capped = sanitizeNutritionItems({ "2026-12-17": overDailyCap });
assert.equal(capped["2026-12-17"].length, 500);
assert.equal(capped["2026-12-17"][0].id, "cap-1");
assert.equal(capped["2026-12-17"][499].id, "cap-500");

console.log("nutrition-sanitize-test: PASS");
