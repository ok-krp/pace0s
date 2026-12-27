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
};

function mapOffProduct(barcode: string, p: Record<string, any>): OFFProduct {
  const n = p.nutriments ?? {};
  const num = (key: string) => Number(n[key]) || 0;
  return {
    barcode,
    name: p.product_name || p.product_name_fr || "Produit inconnu",
    brand: Array.isArray(p.brands) ? p.brands.map((value: string) => value.replace(/^[a-z]{2,3}:/i, "")).join(", ") : String(p.brands ?? ""),
    image_url: p.image_url ?? null,
    kcal: num("energy-kcal_100g"),
    protein_g: num("proteins_100g"),
    carbs_g: num("carbohydrates_100g"),
    fat_g: num("fat_100g"),
    sat_fat_g: num("saturated-fat_100g"),
    fiber_g: num("fiber_100g"),
    sugar_g: num("sugars_100g"),
    salt_g: num("salt_100g"),
    sodium_mg: num("sodium_100g") * 1000,
    iron_mg: num("iron_100g") * 1000,
    calcium_mg: num("calcium_100g") * 1000,
    vit_c_mg: num("vitamin-c_100g") * 1000,
    nutri_score: p.nutriscore_grade ? String(p.nutriscore_grade).toUpperCase() : null,
    nova_group: p.nova_group ?? null,
    ingredients: p.ingredients_text || "",
    additives: Array.isArray(p.additives_tags) ? p.additives_tags.map((x: string) => x.replace("en:", "")) : [],
    allergens: Array.isArray(p.allergens_tags) ? p.allergens_tags.map((x: string) => x.replace("en:", "")) : [],
  };
}

const OFF_FIELDS = "code,product_name,product_name_fr,brands,image_url,nutriments,nutriscore_grade,nova_group,ingredients_text,additives_tags,allergens_tags";

export async function fetchProductByBarcode(barcode: string): Promise<OFFProduct | null> {
  const response = await fetch(`https://world.openfoodfacts.org/api/v3.6/product/${encodeURIComponent(barcode)}.json?fields=${OFF_FIELDS}`);
  if (!response.ok) return null;
  const data = await response.json() as { status?: number; product?: Record<string, any> };
  if (!data.product) return null;
  return mapOffProduct(barcode, data.product);
}

export async function searchProductsByName(
  query: string,
  pageSize = 24,
  page = 1,
): Promise<{ products: OFFProduct[]; count: number; countExact: boolean; pageCount: number }> {
  const term = query.trim();
  if (term.length < 2) throw new Error("Saisis au moins deux caractères pour rechercher un produit.");

  const requestedSize = Math.max(1, Math.min(48, Math.trunc(pageSize)));
  const requestedPage = Math.max(1, Math.trunc(page));
  const fields = [
    "code",
    "product_name",
    "product_name_fr",
    "brands",
    "image_url",
    "nutriments",
    "nutriscore_grade",
    "nova_group",
    "ingredients_text",
    "additives_tags",
    "allergens_tags",
  ];

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch("https://search.openfoodfacts.org/search", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        q: term,
        page: requestedPage,
        page_size: requestedSize,
        langs: ["fr", "en"],
        fields,
        boost_phrase: true,
      }),
      cache: "no-store",
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 180);
      throw new Error(
        response.status === 503
          ? "Le catalogue Open Food Facts est momentanément surchargé. Réessaie dans quelques instants."
          : "Recherche Open Food Facts indisponible (HTTP " + response.status + "). " + detail,
      );
    }
    const data = await response.json() as {
      hits?: Array<Record<string, unknown>>;
      count?: number;
      is_count_exact?: boolean;
      page_count?: number;
      errors?: Array<{ description?: string }>;
    };
    if (data.errors?.length) {
      throw new Error(data.errors.map((entry) => entry.description).filter(Boolean).join(" · ") || "Recherche Open Food Facts invalide.");
    }

    const products = (data.hits ?? [])
      .filter((product) => typeof product.code === "string" && product.code.length > 0)
      .map((product) => mapOffProduct(String(product.code), product as Record<string, any>))
      .filter((product) => product.name !== "Produit inconnu");

    return {
      products,
      count: Math.max(0, Number(data.count) || 0),
      countExact: data.is_count_exact === true,
      pageCount: Math.max(0, Number(data.page_count) || 0),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("La recherche Open Food Facts a expiré. Réessaie.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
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
