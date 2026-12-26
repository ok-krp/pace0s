import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/routes/nutrition.tsx", "utf8");
const ai = fs.readFileSync("src/lib/ai-chat.server.ts", "utf8");
const editor = fs.readFileSync("src/components/FoodAnalysisEditor.tsx", "utf8");

assert.match(source, /<details className="mt-2 text-xs">/,
  "Dish cards must expose an expandable ingredient section");
assert.match(source, /readNutritionComponents\(item\)/,
  "The UI must read the stored structured dish components");
assert.match(source, /component\.grams/,
  "Each ingredient must expose its recorded gram quantity");
assert.match(source, /COMPONENT_FIELD\[key\]/,
  "Ingredient details must follow the configured nutrient columns");
assert.match(source, /setDetailMetric\("kcal"\)[\s\S]*setDetailMetric\("protein"\)[\s\S]*setDetailMetric\("carbs"\)[\s\S]*setDetailMetric\("fat"\)/,
  "Calories, protein, carbs and fat cards must open the nutrient breakdown");
assert.match(source, /activeCols\.map\(\(key\) => <th key=\{key\}/,
  "The detail dialog must show all user-selected nutrient columns");
assert.match(source, /missing_nutrients/,
  "Unavailable nutrient values must be distinguished from measured zero values");
assert.match(source, /nutrient_enrichment|Référence nutritionnelle|findNutritionReference/,
  "Product data must be enriched from a trusted nutrition reference when possible");
assert.match(ai, /calculateReferenceBasedNutrition\(portions, client\)/,
  "Coach AI must resolve missing ingredient nutrients through the reference engine");
assert.match(ai, /missing_nutrients: missing/,
  "Unresolved nutrient values must be explicitly marked as missing");
assert.ok(source.includes("calculateReferenceBasedNutrition(") && source.includes("analyzedItems.map((item) => ({ name: item.name, grams: item.grams }))"),
  "Photo ingredient nutrients must be enriched from the Pace reference database when marked missing");
  "Photo ingredient nutrients must be enriched from the Pace reference database when marked missing");
assert.ok(source.includes("const missingNutrients = [...new Set(components.flatMap((item) => item.missing_nutrients))]"),
  "Unresolved photo nutrients must remain marked as missing on the dish");
  "Unresolved photo nutrients must remain marked as missing on the dish");
assert.match(source, /component\.missing_nutrients[\\s\\S]*formatNutrient/,
  "Ingredient tables must show missing nutrients as unavailable rather than zero");
assert.ok(editor.includes('item.missing_nutrients?.includes("fiber")'),
  "The photo review editor must not present unknown fiber as a known zero");
  "The photo review editor must not present unknown fiber as a known zero");
assert.match(ai, /hasCurrentCloudSyncConsent\(client, userId\)/,
  "Historical food-log access must be gated by cloud-sync consent");

console.log("nutrition-ingredient-detail-contract-test: PASS");
