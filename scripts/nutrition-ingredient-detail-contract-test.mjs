import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/routes/nutrition.tsx", "utf8");
const ai = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const editor = fs.readFileSync("src/components/FoodAnalysisEditor.tsx", "utf8");

assert.ok(source.includes('<details className="mt-2 text-xs">'),
  "Dish cards must expose an expandable ingredient section");
assert.ok(source.includes("readNutritionComponents(item)"),
  "The UI must read the stored structured dish components");
assert.ok(source.includes("formatNutrient(component.grams)"),
  "Each ingredient must expose its recorded gram quantity");
assert.ok(source.includes('component[COMPONENT_FIELD[key]]'),
  "Ingredient details must follow the configured nutrient columns");
for (const metric of ["kcal", "protein", "carbs", "fat"]) {
  assert.ok(source.includes('onClick={() => setDetailMetric("' + metric + '")}'),
    "The " + metric + " metric card must open the nutrient breakdown");
}
assert.ok(source.includes("activeCols.map((key) => <th key={key}"),
  "The detail dialog must show all user-selected nutrient columns");
assert.ok(source.includes("component.missing_nutrients?.includes(missingKey)"),
  "Unavailable ingredient nutrients must not be shown as numeric zero");
assert.ok(source.includes("calculateReferenceBasedNutrition(") &&
  source.includes("analyzedItems.map((item) => ({ name: item.name, grams: item.grams }))"),
  "Photo ingredient nutrients must be enriched from Pace reference data when marked missing");
assert.ok(source.includes("const missingNutrients = [...new Set(components.flatMap((item) => item.missing_nutrients))]"),
  "Unresolved photo nutrients must remain marked as missing on the dish");
assert.ok(ai.includes("calculateReferenceBasedNutrition(portions, client)"),
  "Coach AI must resolve missing ingredient nutrients through the reference engine");
assert.ok(ai.includes("missing_nutrients: missing"),
  "Unresolved AI nutrient values must be explicitly marked as missing");
assert.ok(editor.includes('item.missing_nutrients?.includes("fiber")'),
  "The photo review editor must not present unknown fiber as a known zero");
assert.ok(ai.includes("hasCurrentCloudSyncConsent(client, userId)"),
  "Historical food-log access must be gated by cloud-sync consent");

console.log("nutrition-ingredient-detail-contract-test: PASS");
