import { findProductNutritionByName, type OFFNameMatch } from "./openfoodfacts";

export type NutritionLookupComponent = {
  name: string;
  grams: number;
  fiber_g?: number;
  sugar_g?: number;
  sodium_mg?: number;
  sat_fat_g?: number;
  salt_g?: number;
  iron_mg?: number;
  calcium_mg?: number;
  vit_c_mg?: number;
  missing_nutrients?: string[];
  nutrient_source?: string;
  nutrient_match_score?: number;
};

type NutrientField = {
  key: string;
  componentKey: keyof NutritionLookupComponent;
  sourceKey: keyof OFFNameMatch;
};

const OPTIONAL_NUTRIENTS: NutrientField[] = [
  { key: "fiber", componentKey: "fiber_g", sourceKey: "fiber_g" },
  { key: "sugar", componentKey: "sugar_g", sourceKey: "sugar_g" },
  { key: "sodium", componentKey: "sodium_mg", sourceKey: "sodium_mg" },
  { key: "sat_fat", componentKey: "sat_fat_g", sourceKey: "sat_fat_g" },
  { key: "salt", componentKey: "salt_g", sourceKey: "salt_g" },
  { key: "iron", componentKey: "iron_mg", sourceKey: "iron_mg" },
  { key: "calcium", componentKey: "calcium_mg", sourceKey: "calcium_mg" },
  { key: "vit_c", componentKey: "vit_c_mg", sourceKey: "vit_c_mg" },
];

export type ResolvedIngredientNutrition = NutritionLookupComponent & {
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  missing_nutrients: string[];
  nutrient_source?: string;
  nutrient_match_score?: number;
};

/** Resolve a named ingredient from a high-confidence product reference. */
export async function lookupIngredientNutrition(name: string, grams: number): Promise<ResolvedIngredientNutrition | null> {
  if (!name.trim() || !Number.isFinite(grams) || grams <= 0) return null;
  const match = await findProductNutritionByName(name);
  if (!match || match.match_score < 0.8) return null;
  const factor = grams / 100;
  const scale = (value: number) => Math.round(value * factor * 10) / 10;
  return {
    name: match.name,
    grams,
    kcal: scale(match.kcal),
    protein_g: scale(match.protein_g),
    carbs_g: scale(match.carbs_g),
    fat_g: scale(match.fat_g),
    fiber_g: scale(match.fiber_g),
    sugar_g: scale(match.sugar_g),
    sodium_mg: scale(match.sodium_mg),
    sat_fat_g: scale(match.sat_fat_g),
    salt_g: scale(match.salt_g),
    iron_mg: scale(match.iron_mg),
    calcium_mg: scale(match.calcium_mg),
    vit_c_mg: scale(match.vit_c_mg),
    missing_nutrients: [...match.missing_nutrients, ...match.missing_core_nutrients],
    nutrient_source: "openfoodfacts",
    nutrient_match_score: match.match_score,
  };
}

/**
 * Fill optional nutrient fields only from a strong Open Food Facts name match.
 * A missing value stays explicitly missing; it is never fabricated as zero.
 * Existing positive/reference values are preserved.
 */
export async function enrichMissingNutrients<T extends NutritionLookupComponent>(
  component: T,
  options: { treatZeroAsMissing?: boolean; lookupName?: string } = {},
): Promise<T & { missing_nutrients: string[]; nutrient_source?: string; nutrient_match_score?: number }> {
  const treatZeroAsMissing = options.treatZeroAsMissing ?? true;
  const missing = new Set(component.missing_nutrients ?? []);
  const fieldsToLookup = OPTIONAL_NUTRIENTS.filter(({ key, componentKey }) => {
    const value = component[componentKey];
    return missing.has(key) || value === undefined || value === null || (treatZeroAsMissing && Number(value) === 0);
  });
  if (fieldsToLookup.length === 0) {
    return { ...component, missing_nutrients: [...missing] };
  }

  const match = await findProductNutritionByName(options.lookupName?.trim() || component.name);
  if (!match) {
    for (const field of fieldsToLookup) missing.add(field.key);
    return { ...component, missing_nutrients: [...missing] };
  }

  const factor = Math.max(0, component.grams) / 100;
  const result: NutritionLookupComponent & Record<string, unknown> = {
    ...component,
    missing_nutrients: [...missing],
    nutrient_source: component.nutrient_source,
  };
  for (const field of fieldsToLookup) {
    if (match.missing_nutrients.includes(field.key)) {
      missing.add(field.key);
      continue;
    }
    const value = Number(match[field.sourceKey]);
    if (!Number.isFinite(value)) {
      missing.add(field.key);
      continue;
    }
    (result as Record<string, unknown>)[field.componentKey] = Math.round(value * factor * 10) / 10;
    missing.delete(field.key);
  }

  result.missing_nutrients = [...missing];
  if (fieldsToLookup.some(({ key }) => !missing.has(key))) {
    result.nutrient_source = "openfoodfacts";
    result.nutrient_match_score = match.match_score;
  }
  return result as T & { missing_nutrients: string[]; nutrient_source?: string; nutrient_match_score?: number };
}
