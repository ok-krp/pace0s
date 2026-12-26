export type RecipeNutritionInput = {
  name: string;
  emoji?: string;
  kcal: number;
  p: number;
  c: number;
  f: number;
  ingredients?: string[];
};

export type RecipeLogItem = {
  name: string;
  meal: string;
  kcal: number;
  p: number;
  c: number;
  f: number;
  qty: 1;
  meta: Record<string, unknown>;
};

/**
 * Convert a saved recipe into one canonical Nutrition journal item.
 * A recipe becomes one row with its recipe-level macro totals, not one row per ingredient.
 */
export function recipeToNutritionItem(recipe: RecipeNutritionInput, meal: string): RecipeLogItem {
  const name = recipe.name.trim();
  const destination = meal.trim();
  const emoji = recipe.emoji?.trim() ?? "";
  const macros = [recipe.kcal, recipe.p, recipe.c, recipe.f];

  if (!name) throw new Error("Cette recette n’a pas de nom.");
  if (!destination) throw new Error("Choisis un repas de destination.");
  if (macros.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error("Les valeurs nutritionnelles de cette recette sont invalides.");
  }

  return {
    name: emoji ? emoji + " " + name : name,
    meal: destination,
    kcal: recipe.kcal,
    p: recipe.p,
    c: recipe.c,
    f: recipe.f,
    qty: 1,
    meta: { ingredient_names: recipe.ingredients ?? [], component_source: "recipe" },
  };
}
