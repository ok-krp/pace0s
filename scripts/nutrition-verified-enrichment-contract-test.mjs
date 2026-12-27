import assert from "node:assert/strict";
import fs from "node:fs";

const read = (file) => fs.readFileSync(file, "utf8");
const off = read("src/lib/openfoodfacts.ts");
const enrichment = read("src/lib/nutrition-enrichment.ts");
const manual = read("src/routes/nutrition.tsx");
const recipes = read("src/components/RecipesView.tsx");
const photo = read("src/lib/nutrition-ai.functions.ts");
const photoSchema = read("src/lib/nutrition-ai.shared.ts");
const coach = read("src/lib/ai-chat.server.ts");

assert.match(off, /entry\.score >= 0\.8/,
  "Name-based Open Food Facts lookup must reject weak product matches");
assert.match(off, /AbortController/,
  "Public product lookups must have a bounded network timeout");
assert.match(off, /missing_core_nutrients/,
  "Product references must distinguish absent core macros from measured zero");
assert.match(off, /energy-kj_100g[\s\S]*\/ 4\.184/,
  "Energy in kJ must be converted to kcal when kcal is not supplied");
assert.match(off, /has\("sodium_100g"\) \? num\("sodium_100g"\) \* 2\.5/,
  "Salt may be derived from known sodium using the standard conversion factor");
assert.match(off, /scoreFoodName\(clean, \(name \+ " " \+ brand\)\.trim\(\)\)/,
  "Brand-aware lookup must compare the brand together with the product name");

assert.match(enrichment, /export async function lookupIngredientNutrition/,
  "Unrecognized named ingredients must be resolvable from verified product data");
assert.match(enrichment, /match\.match_score < 0\.8/,
  "Ingredient lookup must refuse low-confidence product matches");
assert.match(enrichment, /const factor = grams \/ 100/,
  "Per-100g reference values must be scaled to the exact ingredient portion");
assert.match(enrichment, /missing_nutrients: \[\.\.\.match\.missing_nutrients, \.\.\.match\.missing_core_nutrients\]/,
  "Every unavailable nutrient must remain explicitly marked as missing");
assert.match(enrichment, /return \{ \.\.\.component, missing_nutrients: \[\.\.\.missing\] \}/,
  "An unavailable lookup must not fabricate a numeric nutrient value");

assert.match(manual, /lookupIngredientNutrition\(portion\.name, portion\.grams\)/,
  "Manual dish ingredients must use product references when Pace has no match");
assert.match(manual, /ai_components: components/,
  "Manual dishes must retain a single parent row with structured ingredients");
assert.match(manual, /missing_nutrients: \[\.\.\.missingNutrients\]/,
  "Manual dish metadata must retain unknown nutrients");
assert.match(recipes, /lookupIngredientNutrition\(portion\.name, portion\.grams\)/,
  "Recipe ingredients must use the same verified enrichment path");
assert.match(recipes, /ai_components: components/,
  "Recipe ingredient details must be retained for expansion in Nutrition");

assert.match(photo, /lookupIngredientNutrition\(visionItem\.name, visionItem\.grams\)/,
  "Photo analysis must resolve missing core ingredient macros when possible");
assert.match(photo, /enrichMissingNutrients\(/,
  "Photo analysis must enrich optional nutrients after reference lookup");
assert.match(photoSchema, /missing_nutrients/,
  "The photo vision response schema must carry missing nutrient flags");
assert.match(photo, /parsed\.items\.length === 1/,
  "Dish-level shortcuts must not collapse visible multi-ingredient photo compositions");

assert.match(coach, /lookupIngredientNutrition\(component\.name, component\.grams\)/,
  "Coach AI must resolve unknown ingredient core macros when a verified product exists");
assert.match(coach, /enrichMissingNutrients\(/,
  "Coach AI must use the shared optional nutrient enrichment service");
assert.match(coach, /aggregateNutritionComponents\(/,
  "Repeated ingredients within one dish must be grouped while summing known quantities");
assert.match(coach, /missing_nutrients: \[\.\.\.missing\]/,
  "Coach AI must persist unresolved nutrients as unknown, not zero");

console.log("nutrition-verified-enrichment-contract-test: PASS");
