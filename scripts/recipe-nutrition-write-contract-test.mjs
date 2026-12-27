import assert from "node:assert/strict";
import fs from "node:fs";
import { recipeToNutritionItem } from "../src/lib/recipe-nutrition.ts";

const recipeView = fs.readFileSync("src/components/RecipesView.tsx", "utf8");
const nutritionLog = fs.readFileSync("src/lib/nutrition-log.ts", "utf8");

const recipe = {
  id: "seed-1",
  name: "  Poulet riz brocolis  ",
  emoji: "🍗",
  kcal: 580,
  p: 45,
  c: 60,
  f: 14,
};
assert.deepEqual(recipeToNutritionItem(recipe, "Déjeuner"), {
  name: "🍗 Poulet riz brocolis",
  meal: "Déjeuner",
  kcal: 580,
  p: 45,
  c: 60,
  f: 14,
  qty: 1,
  meta: { ingredient_names: [], component_source: "recipe" },
});
assert.deepEqual(recipeToNutritionItem({ ...recipe, emoji: "" }, " Goûter "), {
  name: "Poulet riz brocolis",
  meal: "Goûter",
  kcal: 580,
  p: 45,
  c: 60,
  f: 14,
  qty: 1,
  meta: { ingredient_names: [], component_source: "recipe" },
});
assert.throws(() => recipeToNutritionItem({ ...recipe, name: "  " }, "Déjeuner"), /nom/);
assert.throws(() => recipeToNutritionItem(recipe, "  "), /destination/);
assert.throws(() => recipeToNutritionItem({ ...recipe, kcal: Number.NaN }, "Déjeuner"), /invalides/);
assert.throws(() => recipeToNutritionItem({ ...recipe, p: -1 }, "Déjeuner"), /invalides/);

assert.match(recipeView, /const addToLog = async \(r: Recipe, meal: string\): Promise<void>/);
assert.ok(recipeView.includes("missing.length === 0 && unquantifiedIngredients.length === 0"), "ingredient-derived macros must not replace recipe totals while any ingredient lacks a measured quantity");
assert.match(recipeView, /await addNutritionItem\(enrichedItem, undefined, "recipe"\)/, "recipe insertion must await the canonical journal writer and retain its source");
assert.match(recipeView, /addingRecipeIdsRef\.current\.has\(r\.id\)/, "rapid repeated recipe selections must be synchronously locked");
assert.match(recipeView, /disabled=\{addingRecipeIds\.includes\(r\.id\)\}/, "the selected recipe control must stay disabled while the write is pending");
assert.match(recipeView, /<Select value="" disabled=\{addingRecipeIds\.includes\(r\.id\)\}/, "the meal picker must reset after selection so the same recipe can be added to the same meal again");
assert.match(recipeView, /const MEAL_DESTINATIONS = \[\.\.\.DEFAULT_CATS, "Collation"\]/, "recipe additions must offer every Nutrition meal destination");
assert.match(recipeView, /Ajout en cours/, "the selected recipe must show a pending state");
assert.match(recipeView, /toast\.error\(error instanceof Error \? error\.message/, "recipe persistence errors must be visible to the user");
assert.match(nutritionLog, /type PersistedNutritionSource = "manual" \| "barcode" \| "photo_ai" \| "recipe"/);
assert.match(nutritionLog, /pendingFoodLogSource\?: "manual" \| "barcode" \| "photo_ai" \| "recipe"/, "offline recipe additions must retain their origin");

console.log("recipe-nutrition-write-contract-test: PASS");
