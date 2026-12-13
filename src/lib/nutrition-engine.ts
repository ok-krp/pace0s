import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

type NutritionClient = SupabaseClient<Database>;

export type NutritionReference = { id: string; name: string; kcal_per_100g: number; protein_g_per_100g: number; carbs_g_per_100g: number; fat_g_per_100g: number; fiber_g_per_100g: number; sugar_g_per_100g: number; sodium_mg_per_100g: number; confidence: number; source: string; version: string };
export type NutritionPortion = { name: string; grams: number; reference_id?: string };
export type NutritionValues = { kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g: number; sugar_g: number; sodium_mg: number };
export type NutritionResult = { items: Array<NutritionPortion & NutritionValues & { confidence: number }>; totals: NutritionValues & { grams: number }; confidence: number; calorie_check: { macro_kcal: number; reported_kcal: number; delta_percent: number; consistent: boolean } };
export type DishReference = { id: string; canonical_name: string; aliases: string[]; portion_g: number; kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g: number; sugar_g: number; sodium_mg: number; confidence: number; source: string; version: string };
const n = (v: number, digits = 1) => Number(v.toFixed(digits));
const escapeIlike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
const nutritionTable = (client: NutritionClient) => client.from("nutrition_reference_foods" as never);
const dishTable = (client: NutritionClient) => client.from("nutrition_reference_dishes" as never);
export function calculateNutrition(reference: NutritionReference, grams: number): NutritionValues { const f = Math.max(0, grams) / 100; return { kcal: Math.round(reference.kcal_per_100g * f), protein_g: n(reference.protein_g_per_100g * f), carbs_g: n(reference.carbs_g_per_100g * f), fat_g: n(reference.fat_g_per_100g * f), fiber_g: n(reference.fiber_g_per_100g * f), sugar_g: n(reference.sugar_g_per_100g * f), sodium_mg: n(reference.sodium_mg_per_100g * f) }; }
export async function findNutritionReference(name: string, client: NutritionClient): Promise<NutritionReference | null> { const normalized = name.trim(); if (!normalized) return null; const pattern = `%${escapeIlike(normalized)}%`; const { data, error } = await nutritionTable(client).select("id,name,kcal_per_100g,protein_g_per_100g,carbs_g_per_100g,fat_g_per_100g,fiber_g_per_100g,sugar_g_per_100g,sodium_mg_per_100g,confidence,source,version").ilike("name", pattern).order("confidence", { ascending: false }).limit(1).maybeSingle(); if (error) throw new Error(`Nutrition reference lookup failed: ${error.message}`); return (data as NutritionReference | null) ?? null; }
export async function findDishReference(name: string, client: NutritionClient): Promise<DishReference | null> {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return null;
  const columns = "id,canonical_name,aliases,portion_g,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,confidence,source,version";
  const pattern = `%${escapeIlike(normalized)}%`;
  const canonical = await dishTable(client).select(columns).ilike("canonical_name", pattern).order("confidence", { ascending: false }).limit(1).maybeSingle();
  if (canonical.error) throw new Error(`Dish reference lookup failed: ${canonical.error.message}`);
  if (canonical.data) return canonical.data as DishReference;
  const alias = await dishTable(client).select(columns).contains("aliases", [normalized]).order("confidence", { ascending: false }).limit(1).maybeSingle();
  if (alias.error) throw new Error(`Dish reference alias lookup failed: ${alias.error.message}`);
  return (alias.data as DishReference | null) ?? null;
}
export function scaleDishReference(reference: DishReference, grams: number): NutritionValues { const f = Math.max(0, grams) / Number(reference.portion_g); return { kcal: Math.round(Number(reference.kcal) * f), protein_g: n(Number(reference.protein_g) * f), carbs_g: n(Number(reference.carbs_g) * f), fat_g: n(Number(reference.fat_g) * f), fiber_g: n(Number(reference.fiber_g) * f), sugar_g: n(Number(reference.sugar_g) * f), sodium_mg: n(Number(reference.sodium_mg) * f) }; }
const REFERENCE_LOOKUP_BATCH_SIZE = 8;

export async function calculateReferenceBasedNutrition(portions: NutritionPortion[], client: NutritionClient): Promise<NutritionResult> {
  const items: NutritionResult["items"] = [];

  // Keep the number of concurrent requests bounded, while resolving each batch in parallel.
  for (let offset = 0; offset < portions.length; offset += REFERENCE_LOOKUP_BATCH_SIZE) {
    const batch = portions.slice(offset, offset + REFERENCE_LOOKUP_BATCH_SIZE);
    const resolved = await Promise.all(batch.map(async (portion) => {
      const query = nutritionTable(client).select("id,name,kcal_per_100g,protein_g_per_100g,carbs_g_per_100g,fat_g_per_100g,fiber_g_per_100g,sugar_g_per_100g,sodium_mg_per_100g,confidence,source,version");
      const { data, error } = await (portion.reference_id
        ? query.eq("id", portion.reference_id).maybeSingle()
        : query.ilike("name", `%${escapeIlike(portion.name.trim())}%`).order("confidence", { ascending: false }).limit(1).maybeSingle());
      if (error) throw new Error(`Nutrition reference lookup failed: ${error.message}`);
      const reference = data as NutritionReference | null;
      return reference
        ? { ...portion, ...calculateNutrition(reference, portion.grams), confidence: Number(reference.confidence) }
        : null;
    }));
    for (const item of resolved) {
      if (item) items.push(item);
    }
  }

  const totals = items.reduce((a, x) => ({
    grams: a.grams + x.grams,
    kcal: a.kcal + x.kcal,
    protein_g: a.protein_g + x.protein_g,
    carbs_g: a.carbs_g + x.carbs_g,
    fat_g: a.fat_g + x.fat_g,
    fiber_g: a.fiber_g + x.fiber_g,
    sugar_g: a.sugar_g + x.sugar_g,
    sodium_mg: a.sodium_mg + x.sodium_mg,
  }), { grams: 0, kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, sugar_g: 0, sodium_mg: 0 });
  const macroKcal = 4 * totals.protein_g + 4 * totals.carbs_g + 9 * totals.fat_g;
  const delta = totals.kcal ? Math.abs(macroKcal - totals.kcal) / totals.kcal * 100 : 0;
  return {
    items,
    totals,
    confidence: items.length ? n(items.reduce((sum, item) => sum + item.confidence, 0) / items.length, 2) : 0,
    calorie_check: {
      macro_kcal: Math.round(macroKcal),
      reported_kcal: totals.kcal,
      delta_percent: n(delta, 1),
      consistent: delta <= 10,
    },
  };
}
