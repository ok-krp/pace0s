// Open Food Facts public API — no key required
export type OFFProduct = {
  barcode: string;
  name: string;
  brand: string;
  image_url: string | null;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  sat_fat_g: number;
  fiber_g: number;
  sugar_g: number;
  salt_g: number;
  sodium_mg: number;
  iron_mg: number;
  calcium_mg: number;
  vit_c_mg: number;
  nutri_score: string | null;
  nova_group: number | null;
  ingredients: string;
  additives: string[];
  allergens: string[];
  missing_nutrients: string[];
  missing_core_nutrients: string[];
};

export async function fetchProductByBarcode(barcode: string): Promise<OFFProduct | null> {
  const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${barcode}.json?fields=product_name,brands,image_url,nutriments,nutriscore_grade,nova_group,ingredients_text,additives_tags,allergens_tags`);
  if (!res.ok) return null;
  const data = await res.json();
  if (!data.product) return null;
  const p = data.product;
  const n = p.nutriments ?? {};
  const num = (k: string) => Number(n[k]) || 0;
  const has = (k: string) => n[k] !== undefined && n[k] !== null && Number.isFinite(Number(n[k]));
  const hasSalt = has("salt_100g");
  const hasSodium = has("sodium_100g");
  const missing_core_nutrients = [
    ...(!has("energy-kcal_100g") && !has("energy-kj_100g") ? ["kcal"] : []),
    ...(!has("proteins_100g") ? ["protein"] : []),
    ...(!has("carbohydrates_100g") ? ["carbs"] : []),
    ...(!has("fat_100g") ? ["fat"] : []),
  ];
  const missing_nutrients = [
    ...(!has("fiber_100g") ? ["fiber"] : []),
    ...(!has("sugars_100g") ? ["sugar"] : []),
    ...(!has("sodium_100g") && !has("salt_100g") ? ["sodium"] : []),
    ...(!has("saturated-fat_100g") ? ["sat_fat"] : []),
    ...(!hasSalt && !hasSodium ? ["salt"] : []),
    ...(!has("iron_100g") ? ["iron"] : []),
    ...(!has("calcium_100g") ? ["calcium"] : []),
    ...(!has("vitamin-c_100g") ? ["vit_c"] : []),
  ];
  return {
    barcode,
    name: p.product_name || "Produit inconnu",
    brand: p.brands || "",
    image_url: p.image_url ?? null,
    kcal: has("energy-kcal_100g") ? num("energy-kcal_100g") : has("energy-kj_100g") ? num("energy-kj_100g") / 4.184 : 0,
    protein_g: num("proteins_100g"),
    carbs_g: num("carbohydrates_100g"),
    fat_g: num("fat_100g"),
    sat_fat_g: num("saturated-fat_100g"),
    fiber_g: num("fiber_100g"),
    sugar_g: num("sugars_100g"),
    salt_g: has("salt_100g") ? num("salt_100g") : has("sodium_100g") ? num("sodium_100g") * 2.5 : 0,
    sodium_mg: has("sodium_100g") ? num("sodium_100g") * 1000 : has("salt_100g") ? num("salt_100g") * 400 : 0,
    iron_mg: num("iron_100g") * 1000,
    calcium_mg: num("calcium_100g") * 1000,
    vit_c_mg: num("vitamin-c_100g") * 1000,
    nutri_score: p.nutriscore_grade ? String(p.nutriscore_grade).toUpperCase() : null,
    nova_group: p.nova_group ?? null,
    ingredients: p.ingredients_text || "",
    additives: (p.additives_tags ?? []).map((x: string) => x.replace("en:", "")),
    allergens: (p.allergens_tags ?? []).map((x: string) => x.replace("en:", "")),
    missing_nutrients,
    missing_core_nutrients,
  };
}

export function computeHealthScore(p: OFFProduct): { score: "green" | "orange" | "red"; warnings: string[] } {
  const warnings: string[] = [];
  let s = 0;
  if (p.nutri_score === "A") s += 2;
  else if (p.nutri_score === "B") s += 1;
  else if (p.nutri_score === "D") s -= 1;
  else if (p.nutri_score === "E") s -= 2;

  if (p.nova_group && p.nova_group >= 4) { s -= 2; warnings.push("Ultra transformé (NOVA 4)"); }
  if (p.sugar_g > 15) { s -= 1; warnings.push("Trop sucré"); }
  if (p.salt_g > 1.5) { s -= 1; warnings.push("Trop salé"); }
  if (p.fiber_g >= 6) s += 1;
  if (p.protein_g >= 10) s += 1;
  if (p.additives.length >= 4) { s -= 1; warnings.push(`${p.additives.length} additifs`); }

  const score = s >= 1 ? "green" : s >= -1 ? "orange" : "red";
  return { score, warnings };
}

// 0-100 score: combines Nutri-Score, NOVA, sugar/salt/fiber/protein/additives
export function computeScore100(p: OFFProduct): number {
  let s = 60;
  const nutri: Record<string, number> = { A: 25, B: 12, C: 0, D: -12, E: -25 };
  if (p.nutri_score && nutri[p.nutri_score] !== undefined) s += nutri[p.nutri_score];
  if (p.nova_group) {
    if (p.nova_group === 1) s += 10;
    else if (p.nova_group === 2) s += 4;
    else if (p.nova_group === 3) s -= 6;
    else if (p.nova_group === 4) s -= 18;
  }
  if (p.sugar_g > 22.5) s -= 10;
  else if (p.sugar_g > 12) s -= 5;
  if (p.salt_g > 1.5) s -= 8;
  else if (p.salt_g > 0.9) s -= 4;
  if (p.fiber_g >= 6) s += 6;
  else if (p.fiber_g >= 3) s += 3;
  if (p.protein_g >= 12) s += 4;
  if (p.additives.length >= 6) s -= 10;
  else if (p.additives.length >= 3) s -= 5;
  else if (p.additives.length === 0) s += 4;
  return Math.max(0, Math.min(100, Math.round(s)));
}


export type OFFNameMatch = {
  name: string;
  brand: string;
  grams: 100;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  sat_fat_g: number;
  fiber_g: number;
  sugar_g: number;
  salt_g: number;
  sodium_mg: number;
  iron_mg: number;
  calcium_mg: number;
  vit_c_mg: number;
  ingredients: string;
  missing_nutrients: string[];
  missing_core_nutrients: string[];
  source: "openfoodfacts";
  match_score: number;
};

const nameLookupCache = new Map<string, { expiresAt: number; value: Promise<OFFNameMatch | null> }>();

function normalizeFoodLookup(value: string) {
  return value.toLocaleLowerCase("fr-FR").normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

function scoreFoodName(query: string, candidate: string) {
  const q = normalizeFoodLookup(query);
  const c = normalizeFoodLookup(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.startsWith(q + " ") || q.startsWith(c + " ")) return 0.94;
  const tokens = q.split(" ").filter((token) => token.length > 1);
  if (!tokens.length) return 0;
  const candidateTokens = new Set(c.split(" "));
  const overlap = tokens.filter((token) => candidateTokens.has(token)).length;
  return overlap / tokens.length;
}

/**
 * Search Open Food Facts only for an explicitly supplied ingredient/product
 * name. A fuzzy match is rejected instead of silently assigning another
 * product's nutrient values to the user's food.
 */
export async function findProductNutritionByName(query: string): Promise<OFFNameMatch | null> {
  const clean = query.trim().slice(0, 120);
  if (clean.length < 2) return null;
  const key = normalizeFoodLookup(clean);
  const cached = nameLookupCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const request = (async (): Promise<OFFNameMatch | null> => {
    const params = new URLSearchParams({
      search_terms: clean,
      search_simple: "1",
      action: "process",
      json: "1",
      page_size: "10",
      fields: "product_name,brands,nutriments,ingredients_text",
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4_000);
    try {
      const response = await fetch("https://world.openfoodfacts.org/cgi/search.pl?" + params.toString(), {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const data = await response.json() as { products?: Array<Record<string, unknown>> };
      const candidates = (data.products ?? [])
        .map((product) => {
          const name = typeof product.product_name === "string" ? product.product_name.trim() : "";
          const brand = typeof product.brands === "string" ? product.brands.trim() : "";
          return { product, name, brand, score: Math.max(scoreFoodName(clean, name), scoreFoodName(clean, (name + " " + brand).trim())) };
        })
        .filter((entry) => entry.name && entry.score >= 0.8)
        .sort((a, b) => b.score - a.score);
      const best = candidates[0];
      if (!best) return null;
      const nutrients = best.product.nutriments && typeof best.product.nutriments === "object"
        ? best.product.nutriments as Record<string, unknown>
        : {};
      const has = (field: string) => nutrients[field] !== undefined && nutrients[field] !== null && Number.isFinite(Number(nutrients[field]));
      const value = (field: string) => has(field) ? Number(nutrients[field]) : 0;
      const hasSodium = has("sodium_100g");
      const hasSalt = has("salt_100g");
      const missingCore = [
        ...(!has("energy-kcal_100g") && !has("energy-kj_100g") ? ["kcal"] : []),
        ...(!has("proteins_100g") ? ["protein"] : []),
        ...(!has("carbohydrates_100g") ? ["carbs"] : []),
        ...(!has("fat_100g") ? ["fat"] : []),
      ];
      const missing = [
        ...(!has("fiber_100g") ? ["fiber"] : []),
        ...(!has("sugars_100g") ? ["sugar"] : []),
        ...(!hasSodium && !hasSalt ? ["sodium"] : []),
        ...(!has("saturated-fat_100g") ? ["sat_fat"] : []),
        ...(!hasSalt && !hasSodium ? ["salt"] : []),
        ...(!has("iron_100g") ? ["iron"] : []),
        ...(!has("calcium_100g") ? ["calcium"] : []),
        ...(!has("vitamin-c_100g") ? ["vit_c"] : []),
      ];
      return {
        name: best.name,
        brand: best.brand,
        grams: 100,
        kcal: has("energy-kcal_100g") ? value("energy-kcal_100g") : has("energy-kj_100g") ? value("energy-kj_100g") / 4.184 : 0,
        protein_g: value("proteins_100g"),
        carbs_g: value("carbohydrates_100g"),
        fat_g: value("fat_100g"),
        sat_fat_g: value("saturated-fat_100g"),
        fiber_g: value("fiber_100g"),
        sugar_g: value("sugars_100g"),
        salt_g: hasSalt ? value("salt_100g") : hasSodium ? value("sodium_100g") * 2.5 : 0,
        sodium_mg: hasSodium ? value("sodium_100g") * 1000 : hasSalt ? value("salt_100g") * 400 : 0,
        iron_mg: value("iron_100g") * 1000,
        calcium_mg: value("calcium_100g") * 1000,
        vit_c_mg: value("vitamin-c_100g") * 1000,
        ingredients: typeof best.product.ingredients_text === "string" ? best.product.ingredients_text : "",
        missing_nutrients: missing,
        missing_core_nutrients: missingCore,
        source: "openfoodfacts",
        match_score: best.score,
      };
    } catch (error) {
      // Lookup is optional. Do not make food logging fail when the public
      // reference service is temporarily unavailable.
      console.warn("[nutrition] Open Food Facts name lookup unavailable", error instanceof Error ? error.name : "unknown");
      return null;
    } finally {
      clearTimeout(timeout);
    }
  })();
  nameLookupCache.set(key, { expiresAt: Date.now() + 10 * 60_000, value: request });
  return request;
}
