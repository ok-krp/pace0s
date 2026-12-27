import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { consumeStream, convertToModelMessages, stepCountIs, streamText, tool, type ToolSet, type UIMessage, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import type { Database, Json } from "@/integrations/supabase/types";
import { hasCurrentAiProcessingConsent, hasCurrentCloudSyncConsent } from "./ai-consent.server";
import { getPreferencesServer } from "./ai-history.server";
import type { AgentType, AiPermissions } from "./ai-history.types";
import { getAiRuntimeConfig, type AiGateway, PROVIDER_LABELS } from "./ai-provider.server";
import { canonicalSportTools } from "./sport-ai-tools";
import { coachDomainTools } from "./coach-domain-tools.server";
import { calculateReferenceBasedNutrition } from "./nutrition-engine";
import { enrichMissingNutrients, lookupIngredientNutrition } from "./nutrition-enrichment";

type Client = SupabaseClient<Database>;
type ChatBody = { messages?: unknown; conversationId?: unknown; agentType?: unknown; ephemeral?: unknown; draft?: unknown; contextArea?: unknown; nutritionLogMode?: unknown; localDate?: unknown };
const RECENT_WINDOW = 30;
const MAX_TEXT_CHARS = 400_000;

function normalizeChatLocalDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
    ? value
    : null;
}
type NutritionComponent = { name: string; grams: number; kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g?: number; sugar_g?: number; sodium_mg?: number; salt_g?: number; sat_fat_g?: number; iron_mg?: number; calcium_mg?: number; vit_c_mg?: number; missing_nutrients?: string[]; nutrient_source?: string; nutrient_match_score?: number; nutrient_confidence?: number };

type SportExercise = { id: string; name: string; muscle: string; equipment?: string; notes?: string; defaultSets?: number; defaultReps?: number; defaultWeight?: number; restSec?: number };
type SportProgramItem = { exerciseId: string; sets: number; reps: number; weight?: number; restSec?: number };
type SportProgram = { id: string; name: string; emoji: string; days: number[]; items: SportProgramItem[] };
type SportSessionSet = { reps: number; weight: number; done: boolean };
type SportSessionExercise = { exerciseId: string; sets: SportSessionSet[]; note?: string };
type SportSession = { id: string; date: string; programId?: string; name: string; startedAt: number; endedAt?: number; durationMin?: number; exercises: SportSessionExercise[]; notes?: string };

class ChatError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
function fail(status: number, code: string, message: string): never { throw new ChatError(status, code, message); }
function errorResponse(error: unknown, startedAt: number) {
  if (error instanceof ChatError) { const { status, code, message } = error; console.error("[ai-chat] échec", { code, status, ms: Date.now() - startedAt, message }); return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Pace-Error-Code": code, "X-Pace-Duration-Ms": String(Date.now() - startedAt) } }); }
  const message = "Erreur serveur inattendue."; console.error("[ai-chat] échec", { code: "internal_error", status: 500, ms: Date.now() - startedAt, error: error instanceof Error ? error.message : "unknown" }); return new Response(message, { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Pace-Error-Code": "internal_error", "X-Pace-Duration-Ms": String(Date.now() - startedAt) } });
}
async function authenticatedClient(request: Request) { const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, ""); const url = process.env.SUPABASE_URL; const key = process.env.SUPABASE_PUBLISHABLE_KEY; if (!url || !key) fail(503, "cloud_not_configured", "Le Cloud n’est pas configuré côté serveur."); if (!token) fail(401, "no_session", "Session expirée : reconnectez-vous pour continuer la conversation."); const client = createClient<Database>(url, key, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } }); const { data, error } = await client.auth.getUser(token); if (error || !data.user) fail(401, "auth_expired", "Authentification expirée : reconnectez-vous puis renvoyez votre message."); return { client, userId: data.user.id }; }
function textOf(message: UIMessage) { return message.parts.filter((part) => part.type === "text").map((part) => ("text" in part ? part.text : "")).join("\n"); }
function modelMessageText(message: unknown) { const candidate = message as { content?: unknown } | null; if (!candidate || !("content" in candidate)) return ""; if (typeof candidate.content === "string") return candidate.content; if (!Array.isArray(candidate.content)) return ""; return candidate.content.map((part) => { const item = part as { type?: unknown; text?: unknown }; return item?.type === "text" && typeof item.text === "string" ? item.text : ""; }).join("\n"); }
function latestUserIntent(messages: readonly unknown[]) {
  const lastUser = [...messages].reverse().find((message) => (message as { role?: unknown } | null)?.role === "user");
  if (!lastUser) return "";
  const parts = (lastUser as { parts?: unknown }).parts;
  if (Array.isArray(parts)) {
    return parts.map((part) => {
      const item = part as { type?: unknown; text?: unknown } | null;
      return item?.type === "text" && typeof item.text === "string" ? item.text : "";
    }).filter(Boolean).join("\n");
  }
  return modelMessageText(lastUser);
}
function latestUserMessageId(messages: readonly unknown[]) {
  const lastUser = [...messages].reverse().find((message) => (message as { role?: unknown } | null)?.role === "user");
  const id = (lastUser as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.trim().length > 0 && id.length <= 180
    ? `nutrition-message:${id.trim()}`
    : null;
}
function normalizeNutritionIntent(messages: readonly unknown[]) {
  return latestUserIntent(messages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();
}
function requestsNutritionAdd(messages: readonly unknown[]) {
  const intent = normalizeNutritionIntent(messages);
  if (!intent) return false;
  const logVerbs = /\b(?:ajoute|ajouter|enregistre|enregistrer|note|noter|log(?:ue|uer)?|consigne|consigner)\b/i;
  if (/\b(?:n[' ](?:ajoute|ajouter|enregistre|enregistrer|note|noter|consigne|consigner)\s+pas|ne\s+(?:(?:me|te|lui|nous|vous|le|la|les)\s+|l')*(?:ajoute|ajouter|enregistre|enregistrer|note|noter|consigne|consigner)\s+pas)\b/i.test(intent)
    || /\b(?:ne\s+(?:veux|souhaite|voudrais)\s+pas|n'ai\s+pas\s+envie)\b.*\b(?:ajoute|ajouter|enregistre|enregistrer|note|noter|consigne|consigner)\b/i.test(intent)) return false;
  return logVerbs.test(intent)
    || /\b(?:j'ai mange|je viens de manger|j'ai pris|je viens de prendre|j'ai consomme|je viens de consommer|j'ai bu|je viens de boire|j'ai dejeune|j'ai dine)\b/i.test(intent);
}
function describesNutritionMeal(messages: readonly unknown[]) {
  const intent = normalizeNutritionIntent(messages);
  if (!intent || intent.includes("?")) return false;
  if (/\b(?:conseil|conseille|comment|combien|pourquoi|calories?|macros?|proteines?|analyse|explique|recette|plan|objectif|peux-tu|peut-on|est-ce|j'aime|j'adore|je prefere|je deteste)\b/i.test(intent)) return false;
  const foodPattern = /\b(?:pates?|spaghetti|riz|quinoa|avoine|brocoli|courgettes?|creme|poulet|dinde|boeuf|steak|poisson|saumon|thon|oeufs?|œufs?|pain|tartines?|yaourt|fromage|salade|legumes|pommes?|bananes?|fruits?|sandwich|pizza|gateau|cereales|compote|lait|sauce|patates?|frites|haricots?|lentilles?|carottes?|tomates?|concombre|avocat|beurre|huile|jambon|pancakes?|crepes?|muesli|noix|amandes?|chocolat|biscuit|cookie|burger|wrap|soupe|croissant|cafe|the|jus|eau)\b/gi;
  const foods = intent.match(foodPattern) ?? [];
  if (foods.length === 0) return false;
  const hasMealContext = /\b(?:ce matin|ce midi|a midi|ce soir|au petit dejeuner|au dejeuner|au diner|en collation|mon repas|repas du jour|j'ai mange|je viens de manger|j'ai pris|j'ai bu|je mange|je prends|je bois)\b/i.test(intent);
  const hasQuantity = /\b\d+(?:[.,]\d+)?\s*(?:g|grammes?|kg|ml|cl|l)\b/i.test(intent);
  const shortFoodEntry = intent.split(/\s+/).length <= 3;
  return hasMealContext || hasQuantity || foods.length >= 2 || shortFoodEntry;
}
function explicitlyDeletesNutritionDay(messages: readonly unknown[]) {
  const text = normalizeNutritionIntent(messages);
  if (!text || /\bne\b[^.!?]{0,48}\b(?:pas|jamais|plus|rien|aucun|aucune)\b/i.test(text) || /\bn['’][^.!?]{0,48}\b(?:pas|jamais|plus|rien|aucun|aucune)\b/i.test(text)) return false;
  // A singular meal/item request must never be expanded into a whole-day delete.
  const singleItem = /\b(?:un|une|ce|cet|cette|mon|ma|le|la)\s+(?:repas|plat|aliment|entree)\b/i.test(text)
    || /\bl['’](?:repas|plat|aliment|entree)\b/i.test(text);
  if (singleItem) return false;
  const removes = /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enleve|enlever|vide|vider|nettoie|nettoyer)\b/i.test(text);
  const wholeDay = /\b(?:tout|tous|toutes|l'ensemble|la totalite)\b/i.test(text);
  const allEntries = /\b(?:les|mes|tous les|toutes les)\s+(?:repas|aliments?|entrees?)\b/i.test(text);
  const nutritionJournal = /\b(?:journal|nutrition)\b/i.test(text);
  const today = /\b(?:aujourd[' ]?hui|ajourd[' ]?hui|ce jour|du jour|de la journee|pour la journee|journee entiere)\b/i.test(text);
  return removes && today && (wholeDay || allEntries || nutritionJournal);
}
function explicitlyDeletesWholeMeal(messages: readonly unknown[]) { const text = latestUserIntent(messages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").replace(/\s+/g, " ").trim(); if (!text || /\bne\s+(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(text)) return false; return /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\s+(?:ce|cet|cette|le|la|les|mon|ma|mes)\s+(?:repas|plat)\b/i.test(text); }
type NutritionBatchItem = {
  name: string;
  meal: string;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g?: number;
  sugar_g?: number;
  sodium_mg?: number;
  salt_g?: number;
  sat_fat_g?: number;
  iron_mg?: number;
  calcium_mg?: number;
  vit_c_mg?: number;
  missing_nutrients?: string[];
  grams: number;
  components?: NutritionComponent[];
};
function normalizeFoodName(name: string) { return name.replace(/^\s*[\p{Extended_Pictographic}\p{Emoji_Presentation}\s]+/u, "").replace(/\s*\(\s*\d+(?:[.,]\d+)?\s*g\s*\)\s*$/i, "").trim().normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("fr-FR"); }
async function stableNutritionItemKey(baseKey: string, item: Pick<NutritionBatchItem, "name" | "meal">) {
  // A retry can alter its estimates. The same dish in the same meal of
  // the same user message must still resolve to the same key.
  const canonical = JSON.stringify({
    name: normalizeFoodName(item.name),
    meal: normalizeFoodName(item.meal),
  });
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${baseKey}:item:${fingerprint}`;
}
function aggregateNutritionComponents(components: NutritionComponent[]) {
  const grouped = new Map<string, NutritionComponent>();
  const numericFields = ["kcal", "protein_g", "carbs_g", "fat_g", "fiber_g", "sugar_g", "sodium_mg", "salt_g", "sat_fat_g", "iron_mg", "calcium_mg", "vit_c_mg"] as const;
  for (const component of components) {
    const key = normalizeFoodName(component.name);
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, { ...component, missing_nutrients: [...new Set(component.missing_nutrients ?? [])] });
      continue;
    }
    current.grams += component.grams;
    for (const field of numericFields) {
      const currentValue = current[field];
      const incomingValue = component[field];
      (current as Record<string, unknown>)[field] = currentValue === undefined || incomingValue === undefined
        ? undefined
        : Number(currentValue) + Number(incomingValue);
    }
    current.missing_nutrients = [...new Set([...(current.missing_nutrients ?? []), ...(component.missing_nutrients ?? [])])];
  }
  return [...grouped.values()];
}

function aggregateNutritionItems(items: NutritionBatchItem[]) {
  const grouped = new Map<string, NutritionBatchItem>();
  const optionalFields = ["fiber_g", "sugar_g", "sodium_mg", "salt_g", "sat_fat_g", "iron_mg", "calcium_mg", "vit_c_mg"] as const;
  for (const item of items) {
    const key = `${normalizeFoodName(item.name)}::${normalizeFoodName(item.meal)}`;
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, { ...item, components: item.components ? [...item.components] : undefined, missing_nutrients: [...new Set(item.missing_nutrients ?? [])] });
      continue;
    }
    current.grams += item.grams;
    current.kcal += item.kcal;
    current.protein_g += item.protein_g;
    current.carbs_g += item.carbs_g;
    current.fat_g += item.fat_g;
    for (const field of optionalFields) {
      const a = current[field];
      const b = item[field];
      current[field] = a === undefined || b === undefined ? undefined : a + b;
    }
    current.missing_nutrients = [...new Set([...(current.missing_nutrients ?? []), ...(item.missing_nutrients ?? [])])];
    current.components = aggregateNutritionComponents([...(current.components ?? []), ...(item.components ?? [])]);
  }
  return [...grouped.values()];
}
async function enrichNutritionEntry(
  client: Client,
  input: {
    name: string;
    grams: number;
    kcal: number;
    protein_g: number;
    carbs_g: number;
    fat_g: number;
    fiber_g?: number;
    sugar_g?: number;
    sodium_mg?: number;
    salt_g?: number;
    sat_fat_g?: number;
    iron_mg?: number;
    calcium_mg?: number;
    vit_c_mg?: number;
    missing_nutrients?: string[];
    components?: NutritionComponent[];
  },
) {
  const components = input.components ?? [];
  const needsLookup = input.fiber_g === undefined || input.sugar_g === undefined || input.sodium_mg === undefined ||
    input.salt_g === undefined || input.sat_fat_g === undefined || input.iron_mg === undefined ||
    input.calcium_mg === undefined || input.vit_c_mg === undefined ||
    input.missing_nutrients?.length ||
    components.some((component) =>
      component.fiber_g === undefined || component.sugar_g === undefined ||
      component.sodium_mg === undefined || component.salt_g === undefined ||
      component.sat_fat_g === undefined || component.iron_mg === undefined ||
      component.calcium_mg === undefined || component.vit_c_mg === undefined ||
      (component.missing_nutrients?.length ?? 0) > 0,
    );
  let referenceResult: Awaited<ReturnType<typeof calculateReferenceBasedNutrition>> | null = null;
  if (needsLookup) {
    const portions = components.length
      ? components.map((component) => ({ name: component.name, grams: component.grams }))
      : [{ name: input.name, grams: input.grams }];
    try { referenceResult = await calculateReferenceBasedNutrition(portions, client); }
    catch (error) { console.warn("[nutrition] nutrient reference lookup failed", error instanceof Error ? error.message : "unknown"); }
  }

  const normalize = (value: string) => normalizeFoodName(value);
  const referenceFor = (name: string) => referenceResult?.items.find((item) => {
    const left = normalize(item.name);
    const right = normalize(name);
    return left === right || left.includes(right) || right.includes(left);
  });
  const enrichedComponents = await Promise.all(components.map(async (component) => {
    const reference = referenceFor(component.name);
    const missing = new Set(component.missing_nutrients ?? []);
    const core: Record<string, number> = {
      kcal: component.kcal,
      protein: component.protein_g,
      carbs: component.carbs_g,
      fat: component.fat_g,
    };
    const referenceCore: Record<string, number | undefined> = {
      kcal: reference?.kcal,
      protein: reference?.protein_g,
      carbs: reference?.carbs_g,
      fat: reference?.fat_g,
    };
    for (const key of ["kcal", "protein", "carbs", "fat"]) {
      if (missing.has(key) && referenceCore[key] !== undefined) {
        core[key] = Number(referenceCore[key]);
        missing.delete(key);
      }
    }
    let offReference: Awaited<ReturnType<typeof lookupIngredientNutrition>> = null;
    if (["kcal", "protein", "carbs", "fat"].some((key) => missing.has(key))) {
      try {
        offReference = await lookupIngredientNutrition(component.name, component.grams);
        if (offReference) {
          const values: Record<string, number> = {
            kcal: offReference.kcal,
            protein: offReference.protein_g,
            carbs: offReference.carbs_g,
            fat: offReference.fat_g,
          };
          for (const key of ["kcal", "protein", "carbs", "fat"]) {
            if (missing.has(key) && !offReference.missing_nutrients.includes(key)) {
              core[key] = values[key];
              missing.delete(key);
            }
          }
        }
      } catch (error) {
        console.warn("[nutrition] AI ingredient core lookup unavailable", {
          ingredient: component.name,
          reason: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    const internalOptional: Record<string, number | undefined> = {
      fiber: reference?.fiber_g,
      sugar: reference?.sugar_g,
      sodium: reference?.sodium_mg,
    };
    const offOptional: Record<string, number | undefined> = {
      fiber: offReference?.fiber_g,
      sugar: offReference?.sugar_g,
      sodium: offReference?.sodium_mg,
      salt: offReference?.salt_g,
      sat_fat: offReference?.sat_fat_g,
      iron: offReference?.iron_mg,
      calcium: offReference?.calcium_mg,
      vit_c: offReference?.vit_c_mg,
    };
    for (const key of ["fiber", "sugar", "sodium", "salt", "sat_fat", "iron", "calcium", "vit_c"]) {
      const current = key === "fiber" ? component.fiber_g
        : key === "sugar" ? component.sugar_g
        : key === "sodium" ? component.sodium_mg
        : key === "salt" ? component.salt_g
        : key === "sat_fat" ? component.sat_fat_g
        : key === "iron" ? component.iron_mg
        : key === "calcium" ? component.calcium_mg
        : component.vit_c_mg;
      if (current !== undefined) {
        missing.delete(key);
        continue;
      }
      if (internalOptional[key] !== undefined) {
        missing.delete(key);
        continue;
      }
      if (offOptional[key] !== undefined && !offReference?.missing_nutrients.includes(key)) {
        missing.delete(key);
      }
    }
    const resolvedSodium = component.sodium_mg ?? reference?.sodium_mg ?? offReference?.sodium_mg;
    const base = {
      ...component,
      kcal: core.kcal,
      protein_g: core.protein,
      carbs_g: core.carbs,
      fat_g: core.fat,
      fiber_g: component.fiber_g ?? reference?.fiber_g ?? offReference?.fiber_g,
      sugar_g: component.sugar_g ?? reference?.sugar_g ?? offReference?.sugar_g,
      sodium_mg: resolvedSodium,
      salt_g: component.salt_g ?? offReference?.salt_g ??
        (resolvedSodium === undefined ? undefined : round1(resolvedSodium * 0.0025)),
      sat_fat_g: component.sat_fat_g ?? offReference?.sat_fat_g,
      iron_mg: component.iron_mg ?? offReference?.iron_mg,
      calcium_mg: component.calcium_mg ?? offReference?.calcium_mg,
      vit_c_mg: component.vit_c_mg ?? offReference?.vit_c_mg,
      missing_nutrients: [...missing],
      nutrient_source: offReference ? "openfoodfacts" : reference ? "nutrition_reference" : component.nutrient_source,
      nutrient_match_score: offReference?.nutrient_match_score ?? component.nutrient_match_score,
    };
    const enriched = await enrichMissingNutrients(base, {
      treatZeroAsMissing: false,
      lookupName: component.name,
    });
    return {
      ...enriched,
      salt_g: enriched.salt_g ?? (enriched.sodium_mg === undefined ? undefined : round1(enriched.sodium_mg * 0.0025)),
      ...(reference ? { nutrient_confidence: referenceResult?.confidence } : {}),
    };
  }));

  const componentMissing = new Set(enrichedComponents.flatMap((component) => component.missing_nutrients ?? []));
  const componentTotalsValue = enrichedComponents.length ? componentTotals(enrichedComponents) : null;
  const dishReference = !components.length ? referenceFor(input.name) : undefined;
  const singleMissing = new Set(input.missing_nutrients ?? []);
  const singleCore: Record<string, number> = {
    kcal: input.kcal,
    protein: input.protein_g,
    carbs: input.carbs_g,
    fat: input.fat_g,
  };
  const dishCore: Record<string, number | undefined> = {
    kcal: dishReference?.kcal,
    protein: dishReference?.protein_g,
    carbs: dishReference?.carbs_g,
    fat: dishReference?.fat_g,
  };
  for (const key of ["kcal", "protein", "carbs", "fat"]) {
    if (singleMissing.has(key) && dishCore[key] !== undefined) {
      singleCore[key] = Number(dishCore[key]);
      singleMissing.delete(key);
    }
  }
  let singleProduct: Awaited<ReturnType<typeof lookupIngredientNutrition>> = null;
  if (["kcal", "protein", "carbs", "fat"].some((key) => singleMissing.has(key))) {
    try {
      singleProduct = await lookupIngredientNutrition(input.name, input.grams);
      if (singleProduct) {
        const productCore: Record<string, number> = {
          kcal: singleProduct.kcal,
          protein: singleProduct.protein_g,
          carbs: singleProduct.carbs_g,
          fat: singleProduct.fat_g,
        };
        for (const key of ["kcal", "protein", "carbs", "fat"]) {
          if (singleMissing.has(key) && !singleProduct.missing_nutrients.includes(key)) {
            singleCore[key] = productCore[key];
            singleMissing.delete(key);
          }
        }
      }
    } catch (error) {
      console.warn("[nutrition] AI dish core lookup unavailable", error instanceof Error ? error.name : "unknown");
    }
  }
  const singleBase = {
    name: input.name,
    grams: input.grams,
    kcal: singleCore.kcal,
    protein_g: singleCore.protein,
    carbs_g: singleCore.carbs,
    fat_g: singleCore.fat,
    fiber_g: input.fiber_g ?? dishReference?.fiber_g ?? singleProduct?.fiber_g,
    sugar_g: input.sugar_g ?? dishReference?.sugar_g ?? singleProduct?.sugar_g,
    sodium_mg: input.sodium_mg ?? dishReference?.sodium_mg ?? singleProduct?.sodium_mg,
    salt_g: input.salt_g ?? singleProduct?.salt_g ??
      ((input.sodium_mg ?? dishReference?.sodium_mg ?? singleProduct?.sodium_mg) === undefined
        ? undefined
        : round1(Number(input.sodium_mg ?? dishReference?.sodium_mg ?? singleProduct?.sodium_mg) * 0.0025)),
    sat_fat_g: input.sat_fat_g ?? singleProduct?.sat_fat_g,
    iron_mg: input.iron_mg ?? singleProduct?.iron_mg,
    calcium_mg: input.calcium_mg ?? singleProduct?.calcium_mg,
    vit_c_mg: input.vit_c_mg ?? singleProduct?.vit_c_mg,
    missing_nutrients: [...singleMissing, ...(singleProduct?.missing_nutrients ?? [])],
  };
  const singleEnriched = components.length ? null : await enrichMissingNutrients(singleBase, {
    treatZeroAsMissing: false,
    lookupName: input.name,
  });  const sourceComponents = enrichedComponents.length > 0 ? enrichedComponents : [];
  const allMissing = new Set<string>(
    components.length ? [...componentMissing] : [...(singleEnriched?.missing_nutrients ?? input.missing_nutrients ?? [])],
  );
  const optionalValue = (key: string, value: number | undefined, componentValue: number | undefined, singleValue: number | undefined) => {
    if (components.length) return componentMissing.has(key) ? undefined : componentValue;
    if (singleEnriched?.missing_nutrients.includes(key)) return undefined;
    return singleValue ?? value;
  };
  const fiber = optionalValue("fiber", input.fiber_g, componentTotalsValue?.fiber_g, singleEnriched?.fiber_g);
  const sugar = optionalValue("sugar", input.sugar_g, componentTotalsValue?.sugar_g, singleEnriched?.sugar_g);
  const sodium = optionalValue("sodium", input.sodium_mg, componentTotalsValue?.sodium_mg, singleEnriched?.sodium_mg);
  const salt = optionalValue("salt", input.salt_g, sourceComponents.length ? sourceComponents.reduce((sum, item) => sum + Number(item.salt_g ?? 0), 0) : undefined, singleEnriched?.salt_g);
  const satFat = optionalValue("sat_fat", input.sat_fat_g, sourceComponents.length ? sourceComponents.reduce((sum, item) => sum + Number(item.sat_fat_g ?? 0), 0) : undefined, singleEnriched?.sat_fat_g);
  const iron = optionalValue("iron", input.iron_mg, sourceComponents.length ? sourceComponents.reduce((sum, item) => sum + Number(item.iron_mg ?? 0), 0) : undefined, singleEnriched?.iron_mg);
  const calcium = optionalValue("calcium", input.calcium_mg, sourceComponents.length ? sourceComponents.reduce((sum, item) => sum + Number(item.calcium_mg ?? 0), 0) : undefined, singleEnriched?.calcium_mg);
  const vitC = optionalValue("vit_c", input.vit_c_mg, sourceComponents.length ? sourceComponents.reduce((sum, item) => sum + Number(item.vit_c_mg ?? 0), 0) : undefined, singleEnriched?.vit_c_mg);

  const meta: Record<string, unknown> = {
    ...(enrichedComponents.length ? {
      ai_components: enrichedComponents,
      ai_aggregated: true,
      component_source: enrichedComponents.some((component) => component.nutrient_source === "openfoodfacts")
        ? "ai_with_openfoodfacts_enrichment"
        : referenceResult?.items.length ? "ai_with_reference_enrichment" : "ai_estimated",
      component_confidence: referenceResult?.confidence,
    } : {}),
    ...(allMissing.size ? { missing_nutrients: [...allMissing] } : {}),
    client_nutrients: {
      ...(salt === undefined ? {} : { salt, salt_source: enrichedComponents.some((component) => component.nutrient_source === "openfoodfacts") ? "openfoodfacts" : "derived_from_sodium" }),
      ...(satFat === undefined ? {} : { sat_fat: satFat }),
      ...(iron === undefined ? {} : { iron }),
      ...(calcium === undefined ? {} : { calcium }),
      ...(vitC === undefined ? {} : { vit_c: vitC }),
    },
    ...(singleEnriched?.nutrient_source ? { nutrient_enrichment: { source: singleEnriched.nutrient_source, matchScore: singleEnriched.nutrient_match_score } } : {}),
  };
  return {
    fiber_g: fiber ?? 0,
    sugar_g: sugar ?? 0,
    sodium_mg: sodium ?? 0,
    salt_g: salt,
    sat_fat_g: satFat,
    iron_mg: iron,
    calcium_mg: calcium,
    vit_c_mg: vitC,
    meta,
  };
}
function componentList(meta: Json | null | undefined): NutritionComponent[] { if (!meta || typeof meta !== "object" || Array.isArray(meta)) return []; const raw = (meta as Record<string, unknown>).ai_components; return Array.isArray(raw) ? raw.filter((x): x is NutritionComponent => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).name === "string" && typeof (x as Record<string, unknown>).grams === "number" && typeof (x as Record<string, unknown>).kcal === "number" && typeof (x as Record<string, unknown>).protein_g === "number" && typeof (x as Record<string, unknown>).carbs_g === "number" && typeof (x as Record<string, unknown>).fat_g === "number") : []; }
function round1(n: number) { return Math.round(n * 10) / 10; }
function componentTotals(list: NutritionComponent[]) {
  const fieldByKey: Record<string, keyof NutritionComponent> = {
    fiber: "fiber_g", sugar: "sugar_g", sodium: "sodium_mg", salt: "salt_g",
    sat_fat: "sat_fat_g", iron: "iron_mg", calcium: "calcium_mg", vit_c: "vit_c_mg",
  };
  const hasMissing = (key: string, field: keyof NutritionComponent) =>
    list.some((item) => item.missing_nutrients?.includes(key) || item[field] === undefined);
  const sum = (field: keyof NutritionComponent) => list.reduce((total, item) => total + Number(item[field] ?? 0), 0);
  const missing = Object.entries(fieldByKey).filter(([key, field]) => hasMissing(key, field)).map(([key]) => key);
  return {
    grams: sum("grams"), kcal: sum("kcal"), protein_g: sum("protein_g"), carbs_g: sum("carbs_g"), fat_g: sum("fat_g"),
    fiber_g: missing.includes("fiber") ? undefined : sum("fiber_g"),
    sugar_g: missing.includes("sugar") ? undefined : sum("sugar_g"),
    sodium_mg: missing.includes("sodium") ? undefined : sum("sodium_mg"),
    salt_g: missing.includes("salt") ? undefined : sum("salt_g"),
    sat_fat_g: missing.includes("sat_fat") ? undefined : sum("sat_fat_g"),
    iron_mg: missing.includes("iron") ? undefined : sum("iron_mg"),
    calcium_mg: missing.includes("calcium") ? undefined : sum("calcium_mg"),
    vit_c_mg: missing.includes("vit_c") ? undefined : sum("vit_c_mg"),
    missing_nutrients: missing,
  };
}
async function contextForCoach(client: Client, userId: string, permissions: AiPermissions, localDate: string) { const context: Record<string, unknown> = {}; const jobs: Promise<void>[] = []; if (permissions.profile) jobs.push((async () => { const { data } = await client.from("profiles").select("display_name,age,sex,height_cm,weight_kg,weight_goal_kg,daily_calorie_goal,daily_protein_goal,daily_water_ml_goal,training_goal,activity_level").eq("user_id", userId).maybeSingle(); context.profile = data; })()); let nutritionCloudSyncAllowed = false;
  if (permissions.nutrition) {
    try {
      nutritionCloudSyncAllowed = await hasCurrentCloudSyncConsent(client, userId);
    } catch (error) {
      // Fail closed for Nutrition only; unrelated Coach tools must remain usable.
      console.error("[ai-chat] cloud-sync consent lookup failed; skipping Nutrition context", error instanceof Error ? error.message : "unknown");
    }
  }
  if (nutritionCloudSyncAllowed) jobs.push((async () => { const today = localDate; const { data } = await client.from("food_log").select("id,log_date,meal,name,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,meta,created_at").eq("user_id", userId).eq("log_date", today).order("created_at"); const state = await readUserState(client, userId, "pace.nutrition.items"); const stateByDay = state?.value && typeof state.value === "object" && !Array.isArray(state.value) ? state.value as Record<string, Array<Record<string, unknown>>> : {}; const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i; const canonicalIds = new Set((data ?? []).map((row) => row.id)); const legacyMeals = (stateByDay[today] ?? []).filter((item) => typeof item?.id === "string" && (!uuidPattern.test(item.id) || (item.pendingFoodLog === true && !canonicalIds.has(item.id)))).map((item) => ({ id: item.id, log_date: today, name: item.name, meal: item.meal, kcal: Number(item.kcal ?? 0), protein_g: Number(item.p ?? 0), carbs_g: Number(item.c ?? 0), fat_g: Number(item.f ?? 0), fiber_g: Number(item.fiber ?? 0), sugar_g: Number(item.sugar ?? 0), sodium_mg: Number(item.sodium ?? 0), source: "manual" })); context.todayNutrition = [...(data ?? []), ...legacyMeals]; })()); if (permissions.sport) jobs.push((async () => {
    const [{ data: stateRows }, { data: exercises }, { data: programs }] = await Promise.all([
      client.from("user_state").select("key,value").eq("user_id", userId).in("key", ["pace.sport.exercises", "pace.sport.programs", "pace.sport.sessions"]),
      client.from("sport_exercises").select("id,name,muscle,equipment,notes,default_sets,default_reps,default_weight,rest_sec").eq("user_id", userId),
      client.from("sport_programs").select("id,name,emoji,days,is_archived").eq("user_id", userId),
    ]);
    const programIds = (programs ?? []).map((program) => program.id);
    const { data: items } = programIds.length
      ? await client.from("sport_program_items").select("program_id,exercise_id,position,sets,reps,weight,rest_sec").in("program_id", programIds).order("position")
      : { data: [] };
    context.sport = {
      userState: Object.fromEntries((stateRows ?? []).map((row) => [row.key, row.value])),
      exercises: exercises ?? [],
      programs: (programs ?? []).map((program) => ({ ...program, items: (items ?? []).filter((item) => item.program_id === program.id) })),
    };
  })());if (permissions.habits) jobs.push((async () => {
    const [habits, done] = await Promise.all([readUserState(client, userId, "pace.routine.list"), readUserState(client, userId, "pace.routine.done")]);
    context.habits = { list: Array.isArray(habits?.value) ? habits?.value : [{ id: "h1", name: "Sport", emoji: "🏋️" }, { id: "h2", name: "Lecture", emoji: "📖" }, { id: "h3", name: "Méditation", emoji: "🧘" }, { id: "h4", name: "Douche froide", emoji: "❄️" }], done: done?.value ?? {} };
  })());
  if (permissions.water) jobs.push((async () => { const state = await readUserState(client, userId, "pace.water"); context.water = state?.value ?? {}; })());
  if (permissions.sleep) jobs.push((async () => { const state = await readUserState(client, userId, "pace.sleep"); const value = state?.value; context.sleep = value && typeof value === "object" && !Array.isArray(value) && "version" in value ? (value as Record<string, unknown>).value : value ?? {}; })());
  if (permissions.finance) jobs.push((async () => { const [transactions, assets] = await Promise.all([readUserState(client, userId, "pace.tx"), readUserState(client, userId, "pace.assets")]); context.finance = { transactions: transactions?.value ?? [], assets: assets?.value ?? [] }; })());
  if (permissions.profile) jobs.push((async () => { const state = await readUserState(client, userId, "pace.weight"); context.bodyMetrics = state?.value ?? {}; })());
  if (permissions.work) jobs.push((async () => {
    const [minutes, sessions, notes] = await Promise.all([readUserState(client, userId, "pace.work.minutes"), readUserState(client, userId, "pace.work.sessions"), readUserState(client, userId, "pace.notes.list")]);
    context.work = { minutes: minutes?.value ?? {}, sessions: sessions?.value ?? [], notes: notes?.value ?? [] };
  })());
  await Promise.all(jobs); return context; }
async function logAction(client: Client, userId: string, conversationId: string, agentType: AgentType, actionType: string, label: string, payload: unknown, status: "executed" | "failed") { try { await client.from("ai_action_log").insert({ user_id: userId, conversation_id: conversationId, agent_type: agentType, action_type: actionType, label, payload: payload as Json, status, executed_at: status === "executed" ? new Date().toISOString() : null }); } catch (error) { console.error("[ai-chat] logAction impossible", { actionType, error: error instanceof Error ? error.message : "unknown" }); } }
function withToolLogging<Input, Output extends { ok: boolean; message: string }>(name: string, execute: (input: Input, options: ToolExecutionOptions<unknown>) => Promise<Output>) { return async (input: Input, options: ToolExecutionOptions<unknown>) => { const startedAt = Date.now(); console.info("[ai-tool] appelé", { name, toolCallId: options.toolCallId }); try { const output = await execute(input, options); console.info("[ai-tool] terminé", { name, toolCallId: options.toolCallId, ms: Date.now() - startedAt, ok: output.ok }); return output; } catch (error) { const message = error instanceof Error ? error.message : "Erreur inattendue"; console.error("[ai-tool] échec inattendu", { name, toolCallId: options.toolCallId, ms: Date.now() - startedAt, error: message }); return { ok: false, message: `Action interrompue par une erreur inattendue : ${message}` } as Output; } }; }
async function readUserState(client: Client, userId: string, key: string): Promise<{ id?: string; value: unknown } | null> { const { data, error } = await client.from("user_state").select("id,value").eq("user_id", userId).eq("key", key).maybeSingle(); if (error) throw error; return data ? { id: data.id, value: data.value } : null; }
async function writeUserState(client: Client, userId: string, key: string, value: unknown) { const updatedAt = new Date().toISOString(); const current = await readUserState(client, userId, key); if (current) { const { error } = await client.from("user_state").update({ value: value as Json, updated_at: updatedAt, updated_by: "coach_ai" }).eq("user_id", userId).eq("key", key); if (error) throw error; } else { const { error } = await client.from("user_state").insert({ user_id: userId, key, value: value as Json, updated_at: updatedAt, updated_by: "coach_ai" }); if (error) throw error; } }
function recomputeNutritionTotals(itemsByDay: Record<string, Array<Record<string, unknown>>>) { const totals: Record<string, { kcal: number; p: number; c: number; f: number }> = {}; for (const [day, list] of Object.entries(itemsByDay)) { const total = { kcal: 0, p: 0, c: 0, f: 0 }; for (const item of list) { total.kcal += Number(item.kcal ?? 0); total.p += Number(item.p ?? 0); total.c += Number(item.c ?? 0); total.f += Number(item.f ?? 0); } totals[day] = total; } return totals; }
async function writeNutritionStateSnapshot(client: Client, userId: string, key: string, value: unknown): Promise<boolean> {
  const { data, error } = await client.rpc("upsert_user_state_if_newer", {
    p_user_id: userId,
    p_key: key,
    p_value: value as Json,
    p_updated_at: new Date().toISOString(),
    p_updated_by: "coach_ai",
  });
  if (error) throw error;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Réponse de synchronisation Nutrition invalide.");
  }
  const payload = data as { accepted?: unknown; updated_at?: unknown };
  if (typeof payload.accepted !== "boolean" || typeof payload.updated_at !== "string") {
    throw new Error("Réponse de synchronisation Nutrition invalide.");
  }
  return payload.accepted;
}

async function syncNutritionStateFromDb(client: Client, userId: string, day: string) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  // Retry the canonical projection if another device commits a newer
  // user_state snapshot while the AI operation is running. Each retry reads
  // that newer snapshot first, preserving its legacy native manual meals.
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readUserState(client, userId, "pace.nutrition.items");
    const raw = current?.value;
    const { data, error } = await client.from("food_log")
      .select("id,name,meal,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,created_at")
      .eq("user_id", userId).eq("log_date", day).order("created_at");
    if (error) throw error;
    const canonicalRows = (data ?? []).map((row) => ({
      id: row.id, name: row.name, meal: row.meal,
      kcal: Number(row.kcal ?? 0), p: Number(row.protein_g ?? 0),
      c: Number(row.carbs_g ?? 0), f: Number(row.fat_g ?? 0),
      fiber: Number(row.fiber_g ?? 0), sugar: Number(row.sugar_g ?? 0),
      sodium: Number(row.sodium_mg ?? 0), qty: 1,
    }));
    const canonicalIds = new Set(canonicalRows.map((row) => row.id));
    const itemsByDay: Record<string, Array<Record<string, unknown>>> =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? { ...(raw as Record<string, Array<Record<string, unknown>>>) }
        : {};
    const existingDay = Array.isArray(itemsByDay[day]) ? itemsByDay[day] : [];
    const legacyRows = existingDay.filter((item) =>
      item && typeof item === "object" && typeof item.id === "string" &&
      !uuidPattern.test(item.id) && !canonicalIds.has(String(item.id))
    );
    const pendingRows = existingDay.filter((item) =>
      item && typeof item === "object" && typeof item.id === "string" &&
      uuidPattern.test(item.id) && item.pendingFoodLog === true &&
      !canonicalIds.has(String(item.id))
    );
    itemsByDay[day] = [...canonicalRows, ...legacyRows, ...pendingRows];

    const itemsAccepted = await writeNutritionStateSnapshot(
      client, userId, "pace.nutrition.items", itemsByDay,
    );
    if (!itemsAccepted) continue;

    const totalsAccepted = await writeNutritionStateSnapshot(
      client, userId, "pace.nutrition.totals", recomputeNutritionTotals(itemsByDay),
    );
    if (totalsAccepted) return;
  }

  throw new Error("La synchronisation Nutrition a détecté des modifications concurrentes ; les données existantes ont été conservées.");
}
async function mirrorAiFoodToNutritionState(client: Client, userId: string, input: { id: string; log_date: string; name: string; meal: string; kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g: number; sugar_g: number; sodium_mg: number; grams: number }) { await syncNutritionStateFromDb(client, userId, input.log_date); }
async function createSportExercise(client: Client, userId: string, input: SportExercise) { const current = await readUserState(client, userId, "pace.sport.exercises"); const list = Array.isArray(current?.value) ? current!.value as SportExercise[] : []; if (list.some((x) => x.id === input.id || x.name.trim().toLowerCase() === input.name.trim().toLowerCase())) return { created: false, id: list.find((x) => x.name.trim().toLowerCase() === input.name.trim().toLowerCase())?.id ?? input.id }; await writeUserState(client, userId, "pace.sport.exercises", [...list, input]); return { created: true, id: input.id }; }
function coachTools(client: Client, userId: string, conversationId: string, permissions: AiPermissions, requestMessages: readonly unknown[], localDate: string) {
  // One Nutrition mutation per user message, including parallel tool calls in a single model step.
  let nutritionMutationClaimed = false;
  return {
    update_profile: tool({ description: "Mettre à jour le poids, les objectifs ou les informations du profil Pace.", inputSchema: z.object({ weight_kg: z.number().nullable(), weight_goal_kg: z.number().nullable(), daily_calorie_goal: z.number().nullable(), daily_protein_goal: z.number().nullable(), daily_water_ml_goal: z.number().nullable(), training_goal: z.string().nullable() }), execute: withToolLogging("update_profile", async (input) => { if (!permissions.profile) return { ok: false, message: "Permission Profil désactivée." }; const patch: Database["public"]["Tables"]["profiles"]["Update"] = { ...(input.weight_kg === null ? {} : { weight_kg: input.weight_kg }), ...(input.weight_goal_kg === null ? {} : { weight_goal_kg: input.weight_goal_kg }), ...(input.daily_calorie_goal === null ? {} : { daily_calorie_goal: input.daily_calorie_goal }), ...(input.daily_protein_goal === null ? {} : { daily_protein_goal: input.daily_protein_goal }), ...(input.daily_water_ml_goal === null ? {} : { daily_water_ml_goal: input.daily_water_ml_goal }), ...(input.training_goal === null ? {} : { training_goal: input.training_goal }) }; const { error } = await client.from("profiles").update(patch).eq("user_id", userId); if (error) { await logAction(client, userId, conversationId, "coach", "update_profile", "Mise à jour du profil", input, "failed"); return { ok: false, message: "Erreur base de données lors de la mise à jour du profil." }; } await logAction(client, userId, conversationId, "coach", "update_profile", "Profil mis à jour", input, "executed"); return { ok: true, message: "Profil mis à jour" }; }) }),
    get_nutrition_history: tool({
      description: "Consulter l’archive interne des conversations Nutrition IA et les repas enregistrés sur une période. Outil en lecture seule, invisible dans l’historique général. Utiliser lorsqu’on demande l’historique Nutrition IA, des repas anciens ou une période précise.",
      inputSchema: z.object({
        from_date: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).optional(),
        to_date: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).optional(),
        days: z.number().int().min(1).max(90).default(30),
      }),
      execute: async ({ from_date, to_date, days }) => {
        if (!permissions.nutrition) return { ok: false, message: "Permission Nutrition désactivée." };
        const addDays = (date: string, offset: number) => new Date(Date.parse(date + "T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10);
        const validDate = (date: string) => {
          if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return false;
          const [year, month, day] = date.split("-").map(Number);
          const parsed = new Date(Date.UTC(year, month - 1, day));
          return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
        };
        const nutritionTitleDate = (title: string) => {
          const raw = title.split("—").pop()?.trim() ?? "";
          const frenchDate = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw);
          return frenchDate ? `${frenchDate[3]}-${frenchDate[2]}-${frenchDate[1]}` : raw;
        };
        const endDate = to_date ?? localDate;
        const startDate = from_date ?? addDays(endDate, -(days - 1));
        if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) return { ok: false, message: "Période invalide : utilise des dates au format AAAA-MM-JJ." };
        if ((Date.parse(endDate + "T00:00:00Z") - Date.parse(startDate + "T00:00:00Z")) / 86400000 > 89) return { ok: false, message: "La période maximale par consultation est de 90 jours. Consulte plusieurs périodes successives pour un historique plus long." };
        const endExclusive = addDays(endDate, 1);
        const { data: allConversations, error: conversationError } = await client.from("ai_conversations")
          .select("id,title,updated_at").eq("user_id", userId).eq("agent_type", "coach")
          .eq("is_ephemeral", false).like("title", "Nutrition du jour —%")
          .order("updated_at", { ascending: false }).limit(1000);
        if (conversationError) return { ok: false, message: "Impossible de consulter l’archive Nutrition IA." };
        const conversations = (allConversations ?? []).filter((conversation) => {
          const date = nutritionTitleDate(String(conversation.title ?? ""));
          return validDate(date) && date >= startDate && date <= endDate;
        }).sort((a, b) => nutritionTitleDate(String(a.title)).localeCompare(nutritionTitleDate(String(b.title))));
        const ids = conversations.map((conversation) => conversation.id);
        const { data: messages, error: messageError } = ids.length
          ? await client.from("ai_messages").select("conversation_id,role,plain_text,created_at")
              .eq("user_id", userId).in("conversation_id", ids).in("role", ["user", "assistant"])
              .order("created_at", { ascending: true }).limit(1000)
          : { data: [], error: null };
        if (messageError) return { ok: false, message: "Impossible de lire les messages de l’archive Nutrition IA." };
        const messagesByConversation = new Map<string, Array<{ role: string; text: string; created_at: string }>>();
        for (const row of messages ?? []) {
          const list = messagesByConversation.get(row.conversation_id) ?? [];
          list.push({ role: row.role, text: String(row.plain_text ?? "").slice(0, 1200), created_at: row.created_at });
          messagesByConversation.set(row.conversation_id, list);
        }
        let meals: unknown[] = [];
        try {
          if (await hasCurrentCloudSyncConsent(client, userId)) {
            const { data, error } = await client.from("food_log")
              .select("log_date,meal,name,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,meta")
              .eq("user_id", userId).gte("log_date", startDate).lt("log_date", endExclusive)
              .order("log_date", { ascending: true }).order("created_at", { ascending: true }).limit(500);
            if (error) console.warn("[ai-chat] hidden Nutrition food history unavailable", error.message);
            else meals = (data ?? []).map((row) => {
              const meta = row.meta && typeof row.meta === "object" && !Array.isArray(row.meta)
                ? row.meta as Record<string, unknown>
                : {};
              return {
                ...row,
                grams: typeof meta.grams === "number" ? meta.grams : null,
                ai_components: Array.isArray(meta.ai_components) ? meta.ai_components : [],
                missing_nutrients: Array.isArray(meta.missing_nutrients) ? meta.missing_nutrients : [],
              };
            });
          }
        } catch (error) {
          console.warn("[ai-chat] hidden Nutrition sync consent unavailable", error instanceof Error ? error.message : "unknown");
        }
        return {
          ok: true,
          message: "Archive Nutrition IA récupérée. Présente un résumé chronologique et distingue les échanges IA des repas réellement enregistrés.",
          from_date: startDate,
          to_date: endDate,
          conversations: conversations.map((conversation) => ({
            date: nutritionTitleDate(String(conversation.title)),
            messages: messagesByConversation.get(conversation.id) ?? [],
          })),
          meals,
        };
      },
    }),
    add_food: tool({ description: "Ajouter un ou plusieurs plats distincts au journal Nutrition sans toucher aux entrées existantes. Utiliser items pour plusieurs plats ou repas distincts dans le même message, avec un seul appel add_food. Un plat composé reste UNE seule entrée avec les macros totales et components. Ne modifier ou supprimer une entrée existante que si l’utilisateur le demande explicitement et si son target_id exact a été identifié.", inputSchema: z.object({ operation: z.enum(["add", "move", "replace", "remove_ingredients", "delete", "delete_day"]).default(explicitlyDeletesNutritionDay(requestMessages) ? "delete_day" : "add"), target_id: z.string().uuid().optional(), name: z.string().default(""), meal: z.string().default("Déjeuner"), kcal: z.number().default(0), protein_g: z.number().default(0), carbs_g: z.number().default(0), fat_g: z.number().default(0), fiber_g: z.number().nonnegative().optional(), sugar_g: z.number().nonnegative().optional(), sodium_mg: z.number().nonnegative().optional(), salt_g: z.number().nonnegative().optional(), sat_fat_g: z.number().nonnegative().optional(), iron_mg: z.number().nonnegative().optional(), calcium_mg: z.number().nonnegative().optional(), vit_c_mg: z.number().nonnegative().optional(), missing_nutrients: z.array(z.enum(["kcal", "protein", "carbs", "fat", "fiber", "sugar", "sodium", "salt", "sat_fat", "iron", "calcium", "vit_c"])).default([]), grams: z.number().default(0), components: z.array(z.object({ name: z.string(), grams: z.number().nonnegative(), kcal: z.number().nonnegative(), protein_g: z.number().nonnegative(), carbs_g: z.number().nonnegative(), fat_g: z.number().nonnegative(), fiber_g: z.number().nonnegative().optional(), sugar_g: z.number().nonnegative().optional(), sodium_mg: z.number().nonnegative().optional(), salt_g: z.number().nonnegative().optional(), sat_fat_g: z.number().nonnegative().optional(), iron_mg: z.number().nonnegative().optional(), calcium_mg: z.number().nonnegative().optional(), vit_c_mg: z.number().nonnegative().optional(), missing_nutrients: z.array(z.enum(["kcal", "protein", "carbs", "fat", "fiber", "sugar", "sodium", "salt", "sat_fat", "iron", "calcium", "vit_c"])).default([]) })).optional(), items: z.array(z.object({ name: z.string().trim().min(1), meal: z.string().trim().min(1), kcal: z.number().nonnegative(), protein_g: z.number().nonnegative(), carbs_g: z.number().nonnegative(), fat_g: z.number().nonnegative(), fiber_g: z.number().nonnegative().optional(), sugar_g: z.number().nonnegative().optional(), sodium_mg: z.number().nonnegative().optional(), salt_g: z.number().nonnegative().optional(), sat_fat_g: z.number().nonnegative().optional(), iron_mg: z.number().nonnegative().optional(), calcium_mg: z.number().nonnegative().optional(), vit_c_mg: z.number().nonnegative().optional(), missing_nutrients: z.array(z.enum(["kcal", "protein", "carbs", "fat", "fiber", "sugar", "sodium", "salt", "sat_fat", "iron", "calcium", "vit_c"])).default([]), grams: z.number().positive(), components: z.array(z.object({ name: z.string(), grams: z.number().nonnegative(), kcal: z.number().nonnegative(), protein_g: z.number().nonnegative(), carbs_g: z.number().nonnegative(), fat_g: z.number().nonnegative(), fiber_g: z.number().nonnegative().optional(), sugar_g: z.number().nonnegative().optional(), sodium_mg: z.number().nonnegative().optional(), salt_g: z.number().nonnegative().optional(), sat_fat_g: z.number().nonnegative().optional(), iron_mg: z.number().nonnegative().optional(), calcium_mg: z.number().nonnegative().optional(), vit_c_mg: z.number().nonnegative().optional(), missing_nutrients: z.array(z.enum(["kcal", "protein", "carbs", "fat", "fiber", "sugar", "sodium", "salt", "sat_fat", "iron", "calcium", "vit_c"])).default([]) })).optional() })).min(1).max(12).optional(), remove_components: z.array(z.string()).optional() }).superRefine((input, ctx) => {
      if (input.operation !== "add" || input.items?.length) return;
      if (!input.name.trim()) ctx.addIssue({ code: "custom", path: ["name"], message: "Le nom du plat est obligatoire." });
      if (!input.meal.trim()) ctx.addIssue({ code: "custom", path: ["meal"], message: "Le repas est obligatoire." });
      if (!Number.isFinite(input.grams) || input.grams <= 0) ctx.addIssue({ code: "custom", path: ["grams"], message: "Le grammage doit être strictement positif." });
      for (const [field, value] of [["kcal", input.kcal], ["protein_g", input.protein_g], ["carbs_g", input.carbs_g], ["fat_g", input.fat_g], ["fiber_g", input.fiber_g], ["sugar_g", input.sugar_g], ["sodium_mg", input.sodium_mg]] as const) {
        if (value !== undefined && (!Number.isFinite(value) || value < 0)) ctx.addIssue({ code: "custom", path: [field], message: "Les macros doivent être positives ou nulles." });
      }
    }), execute: withToolLogging("add_food", async (input, options) => {
      if (nutritionMutationClaimed) {
        console.warn("[ai-tool] duplicate add_food call blocked", { conversationId, toolCallId: options.toolCallId });
        return { ok: false, message: "Une action Nutrition a déjà été tentée pour ce message. Aucun deuxième ajout ou changement n’a été exécuté." };
      }
      // Set synchronously before the first await so parallel calls cannot both write.
      nutritionMutationClaimed = true;
      const requestedDayDelete = explicitlyDeletesNutritionDay(requestMessages);
      if (requestedDayDelete && input.operation !== "delete_day") {
        return { ok: false, terminal: true, message: "Suppression non exécutée : une demande de suppression de toute la journée ne peut jamais être convertie en ajout ou en modification. Aucune entrée n’a été modifiée." };
      }
      const operation = input.operation ?? "add";
      const intent = latestUserIntent(requestMessages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").replace(/\s+/g, " ").trim();
      // A mistaken tool classification must not turn an add request into an
      // update/move. Non-add operations require a matching explicit verb in
      // the user's latest message, in addition to an exact target_id below.
      if (operation === "move" && !/\b(?:déplace|déplacer|transfère|transférer)\b/i.test(intent)) {
        return { ok: false, message: "Déplacement refusé : demande explicite de déplacement absente. Aucun repas existant n’a été modifié." };
      }
      if (operation === "replace" && !/\b(?:remplace|remplacer|corrige|corriger|modifie|modifier|change|changer)\b/i.test(intent)) {
        return { ok: false, message: "Remplacement refusé : demande explicite de modification absente. Aucun repas existant n’a été modifié." };
      }
      const destructive = operation === "delete" || operation === "remove_ingredients";
      if (destructive) {
        const explicitRemoval = /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(intent) && !/\bne\s+(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(intent);
        if (!explicitRemoval) return { ok: false, message: "Modification refusée : demande explicite de suppression ou de retrait absente. Aucun repas existant n’a été modifié." };
      }
      if (!permissions.nutrition) return { ok: false, message: "Permission Nutrition désactivée." };
      if (!(await hasCurrentCloudSyncConsent(client, userId))) return { ok: false, message: "Consentement de synchronisation cloud désactivé. Activez-le dans Paramètres pour enregistrer ou modifier les repas dans le cloud." };
      if (operation === "delete_day") {
        if (!requestedDayDelete) {
          return { ok: false, terminal: true, message: "Suppression refusée : la demande ne demande pas explicitement de vider la journée Nutrition d’aujourd’hui. Aucun aliment n’a été supprimé." };
        }
        const { data, error } = await (client as any).rpc("clear_coach_ai_nutrition_day_v1", {
          p_user_id: userId,
          p_log_date: localDate,
        });
        const cleared = Array.isArray(data) ? data[0] : data;
        const deletedCount = Number(cleared?.deleted_count);
        if (error || cleared?.log_date !== localDate || !Number.isInteger(deletedCount) || deletedCount < 0) {
          await logAction(client, userId, conversationId, "coach", "delete_nutrition_day", "Suppression de la journée Nutrition", { log_date: localDate }, "failed");
          console.error("[ai-tool] clear Nutrition day failed", error?.message ?? "invalid RPC result");
          return { ok: false, terminal: true, message: "La suppression de la journée Nutrition a échoué. La base n’a pas confirmé le résultat." };
        }
        await logAction(client, userId, conversationId, "coach", "delete_nutrition_day", `Journée Nutrition du ${localDate} vidée`, { log_date: localDate, deleted_count: deletedCount }, "executed");
        return {
          ok: true,
          terminal: true,
          message: deletedCount > 0
            ? `Journée Nutrition du ${localDate} vidée : ${deletedCount} entrée(s) cloud supprimée(s) et copie synchronisée réinitialisée.`
            : `Journée Nutrition du ${localDate} vidée : aucune ligne cloud ne restait, la copie synchronisée a été réinitialisée.`,
        };
      }
      if (input.items?.length && operation !== "add") {
        return { ok: false, message: "Les ajouts multiples ne peuvent utiliser que l’opération add. Aucune entrée n’a été modifiée." };
      }
      if (operation === "add" && input.items?.length) {
        const baseKey = latestUserMessageId(requestMessages);
        if (!baseKey) return { ok: false, message: "Identifiant stable du message IA manquant : les ajouts multiples sont refusés pour éviter les doublons." };
        const insertedItems: Array<{ name: string; id: string; log_date: string; inserted: boolean }> = [];
        const failures: string[] = [];
        for (const [index, item] of aggregateNutritionItems(input.items).entries()) {
          const enriched = await enrichNutritionEntry(client, item);
          const itemKey = await stableNutritionItemKey(baseKey, item);
          const itemMeta = Object.keys(enriched.meta).length ? enriched.meta as Json : null;
          const { data, error } = await (client as any).rpc("insert_coach_ai_food_idempotent_v2", {
            p_user_id: userId,
            p_conversation_id: conversationId,
            p_tool_call_id: itemKey,
            p_name: item.name,
            p_meal: item.meal,
            p_kcal: item.kcal,
            p_protein_g: item.protein_g,
            p_carbs_g: item.carbs_g,
            p_fat_g: item.fat_g,
            p_fiber_g: enriched.fiber_g ?? 0,
            p_sugar_g: enriched.sugar_g ?? 0,
            p_sodium_mg: enriched.sodium_mg ?? 0,
            p_grams: item.grams,
            p_meta: itemMeta,
          });
          const saved = Array.isArray(data) ? data[0] : data;
          if (error || !saved?.id) {
            failures.push(item.name);
            await logAction(client, userId, conversationId, "coach", "add_food", "Ajout Nutrition multiple échoué", { ...item, toolCallId: itemKey }, "failed");
            console.error("[ai-tool] batch add_food failed", { index, error: error?.message ?? "missing row" });
            continue;
          }
          insertedItems.push({
            name: item.name,
            id: saved.id,
            log_date: String(saved.log_date ?? localDate),
            inserted: saved.inserted !== false,
          });
          await logAction(client, userId, conversationId, "coach", "add_food", `${item.name} ${saved.inserted === false ? "déjà ajouté" : "ajouté"}`, { ...item, food_log_id: saved.id, toolCallId: itemKey, idempotent: saved.inserted === false }, "executed");
        }
        const syncDates = [...new Set(insertedItems.map((item) => item.log_date))];
        let syncFailed = false;
        for (const date of syncDates) {
          try {
            await syncNutritionStateFromDb(client, userId, date);
          } catch (syncError) {
            syncFailed = true;
            console.error("[ai-tool] batch Nutrition sync failed", { date, error: syncError instanceof Error ? syncError.message : "unknown" });
          }
        }
        const addedCount = insertedItems.filter((item) => item.inserted).length;
        const replayCount = insertedItems.length - addedCount;
        const summary = `${addedCount} nouveau(x) plat(s), ${replayCount} déjà enregistré(s)`;
        const details = failures.length ? `; échec pour : ${failures.join(", ")}` : "";
        const syncDetails = syncFailed ? " La copie synchronisée n’a pas pu être actualisée." : "";
        return {
          ok: failures.length === 0 && !syncFailed,
          message: `Nutrition : ${summary} sur ${input.items.length} demandé(s)${details}.${syncDetails}`,
        };
      }
      if (operation === "move" || operation === "replace" || operation === "remove_ingredients" || operation === "delete") {
        if (!input.target_id) return { ok: false, message: "Entrée Nutrition cible introuvable : l'action est refusée pour éviter une mauvaise modification." };
        const { data: row, error: lookupError } = await client.from("food_log").select("id,log_date,name,meal,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,meta").eq("id", input.target_id).eq("user_id", userId).maybeSingle();
        if (lookupError || !row) return { ok: false, message: "Le plat à modifier n’existe plus dans Nutrition." };
        if (operation === "delete") {
          if (!explicitlyDeletesWholeMeal(options.messages)) return { ok: false, message: "Suppression du plat refusée : une suppression globale de repas doit être demandée explicitement (« supprime ce repas » ou « efface ce plat »)." };
          const { error } = await client.rpc("delete_coach_ai_nutrition_items_v1", { p_user_id: userId, p_food_log_ids: [row.id], p_fallback_date: row.log_date }); if (error) return { ok: false, message: "Suppression du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "delete_food", `Supprimé : ${row.name}`, { target_id: row.id }, "executed"); return { ok: true, message: `Supprimé de Nutrition : ${row.name}.` };
        }
        if (operation === "move") {
          const nextMeal = input.meal.trim(); if (!nextMeal) return { ok: false, message: "Repas cible manquant." }; const { error } = await client.from("food_log").update({ meal: nextMeal }).eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Déplacement du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "move_food", `${row.name} → ${nextMeal}`, { target_id: row.id, from: row.meal, to: nextMeal }, "executed"); return { ok: true, message: `Déplacé : ${row.name} → ${nextMeal}.` };
        }
        if (operation === "remove_ingredients") {
          const existingComponents = componentList(row.meta); const requested = (input.remove_components ?? []).map((x) => normalizeFoodName(x)).filter(Boolean); if (!existingComponents.length) return { ok: false, message: "Ce plat n’a pas de détail d’ingrédients enregistré. Donne les macros ou les quantités de la variante pour que je puisse recalculer précisément." }; if (!requested.length) return { ok: false, message: "Aucun ingrédient à retirer n’a été indiqué." }; const kept = existingComponents.filter((component) => !requested.some((needle) => normalizeFoodName(component.name).includes(needle))); if (kept.length === existingComponents.length) return { ok: false, message: `Je ne retrouve pas ${requested.join(", ")} dans la composition enregistrée de ${row.name}.` }; const total = componentTotals(kept); const previousMeta = row.meta && typeof row.meta === "object" && !Array.isArray(row.meta) ? row.meta as Record<string, unknown> : {}; const previousClientNutrients = previousMeta.client_nutrients && typeof previousMeta.client_nutrients === "object" ? previousMeta.client_nutrients as Record<string, unknown> : {}; const { salt: _oldSalt, sat_fat: _oldSatFat, iron: _oldIron, calcium: _oldCalcium, vit_c: _oldVitC, ...retainedClientNutrients } = previousClientNutrients; const clientNutrients = { ...retainedClientNutrients, ...(total.salt_g === undefined ? {} : { salt: round1(total.salt_g), salt_source: "component_total" }), ...(total.sat_fat_g === undefined ? {} : { sat_fat: round1(total.sat_fat_g) }), ...(total.iron_mg === undefined ? {} : { iron: round1(total.iron_mg) }), ...(total.calcium_mg === undefined ? {} : { calcium: round1(total.calcium_mg) }), ...(total.vit_c_mg === undefined ? {} : { vit_c: round1(total.vit_c_mg) }) }; const meta = { ...previousMeta, ai_components: kept, ai_derived_from: "components", missing_nutrients: total.missing_nutrients, client_nutrients: clientNutrients }; const { error } = await client.from("food_log").update({ kcal: round1(total.kcal), protein_g: round1(total.protein_g), carbs_g: round1(total.carbs_g), fat_g: round1(total.fat_g), fiber_g: round1(total.fiber_g ?? 0), sugar_g: round1(total.sugar_g ?? 0), sodium_mg: round1(total.sodium_mg ?? 0), meta: meta as Json, name: `${row.name.replace(/\s*\(\s*\d+(?:[.,]\d+)?\s*g\s*\)\s*$/i, "").trim()} (${Math.round(total.grams)} g)` }).eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Recalcul du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "remove_food_ingredients", `${row.name} recalculé`, { target_id: row.id, removed: requested, remaining: kept }, "executed"); return { ok: true, message: `${row.name} recalculé sans ${requested.join(", ")} : ${round1(total.kcal)} kcal.` };
        }
        const previousMeta = row.meta && typeof row.meta === "object" && !Array.isArray(row.meta) ? row.meta as Record<string, unknown> : {}; const previousClientNutrients = previousMeta.client_nutrients && typeof previousMeta.client_nutrients === "object" ? previousMeta.client_nutrients as Record<string, unknown> : {}; const nextSodium = input.sodium_mg ?? row.sodium_mg; const meta = { ...previousMeta, ...(input.components ? { ai_components: input.components } : {}), client_nutrients: { ...previousClientNutrients, salt: round1(Number(nextSodium ?? 0) * 0.0025), salt_source: "derived_from_sodium" } }; const baseName = input.name.trim() || row.name.replace(/\s*\(\s*\d+(?:[.,]\d+)?\s*g\s*\)\s*$/i, "").trim(); const { error } = await client.from("food_log").update({ name: `${baseName} (${Math.round(input.grams)} g)`, meal: input.meal || row.meal, kcal: input.kcal, protein_g: input.protein_g, carbs_g: input.carbs_g, fat_g: input.fat_g, fiber_g: input.fiber_g ?? row.fiber_g, sugar_g: input.sugar_g ?? row.sugar_g, sodium_mg: input.sodium_mg ?? row.sodium_mg, meta: meta as Json }).eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Modification du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "replace_food", `${baseName} modifié`, { ...input, target_id: row.id }, "executed"); return { ok: true, message: `${baseName} modifié dans ${input.meal || row.meal}.` };
      }
      const messageKey = latestUserMessageId(requestMessages); if (!messageKey) return { ok: false, message: "Identifiant stable du message IA manquant : l’ajout est refusé pour éviter un doublon." }; const toolCallId = await stableNutritionItemKey(messageKey, input);
      const enriched = await enrichNutritionEntry(client, input);
      const meta = Object.keys(enriched.meta).length ? enriched.meta as Json : null;
      const { data, error } = await (client as any).rpc("insert_coach_ai_food_idempotent_v2", { p_user_id: userId, p_conversation_id: conversationId, p_tool_call_id: toolCallId, p_name: input.name, p_meal: input.meal, p_kcal: input.kcal, p_protein_g: input.protein_g, p_carbs_g: input.carbs_g, p_fat_g: input.fat_g, p_fiber_g: enriched.fiber_g ?? 0, p_sugar_g: enriched.sugar_g ?? 0, p_sodium_mg: enriched.sodium_mg ?? 0, p_grams: input.grams, p_meta: meta });
      const inserted = Array.isArray(data) ? data[0] : data;
      if (error || !inserted?.id) { await logAction(client, userId, conversationId, "coach", "add_food", "Ajout nutrition", { ...input, toolCallId }, "failed"); return { ok: false, message: "Erreur base de données lors de l’ajout nutritionnel." }; }
      // Append-only invariant: an add_food call creates its own food_log row.
      // Exact tool-call replays are handled by the idempotency RPC above; never
      // merge into or delete an earlier meal merely because its name/slot matches.
      try { await mirrorAiFoodToNutritionState(client, userId, { id: inserted.id, log_date: String(inserted.log_date ?? new Date().toISOString().slice(0, 10)), name: input.name, meal: input.meal, kcal: input.kcal, protein_g: input.protein_g, carbs_g: input.carbs_g, fat_g: input.fat_g, fiber_g: input.fiber_g ?? 0, sugar_g: input.sugar_g ?? 0, sodium_mg: input.sodium_mg ?? 0, grams: input.grams }); } catch (syncError) { await logAction(client, userId, conversationId, "coach", "add_food_sync", "Synchronisation Nutrition", { ...input, food_log_id: inserted.id, toolCallId }, "failed"); console.error("[ai-tool] sync Nutrition", syncError instanceof Error ? syncError.message : "unknown"); return { ok: false, message: "Aliment enregistré côté serveur, mais la synchronisation Nutrition a échoué." }; }
      await logAction(client, userId, conversationId, "coach", "add_food", `${input.name} ${inserted.inserted === false ? "déjà ajouté" : "ajouté"}`, { ...input, food_log_id: inserted.id, toolCallId, idempotent: inserted.inserted === false }, "executed"); return { ok: true, message: inserted.inserted === false ? `${input.name} était déjà ajouté à ce message IA` : `${input.name} ajouté au journal Nutrition` };
    }) }),
    add_health_sample: tool({ description: "Enregistrer une mesure de santé comme le poids ou la masse grasse.", inputSchema: z.object({ type: z.string(), value: z.number() }), execute: withToolLogging("add_health_sample", async (input) => { if (!permissions.profile) return { ok: false, message: "Permission Profil désactivée." };
      const { data: healthConsent } = await client.from("consent_records").select("consent_type,granted").in("consent_type", ["health_data", "health_cloud_sync"]).order("created_at", { ascending: false });
      const latestHealth = new Map<string, boolean>();
      for (const row of healthConsent ?? []) if (!latestHealth.has(row.consent_type)) latestHealth.set(row.consent_type, row.granted);
      if (latestHealth.get("health_data") !== true || latestHealth.get("health_cloud_sync") !== true) return { ok: false, message: "Consentement santé et synchronisation cloud requis." };
      const { error } = await client.from("health_samples").insert({ user_id: userId, type: input.type, value: input.value, source: "coach_ai" }); if (error) { await logAction(client, userId, conversationId, "coach", "add_health_sample", "Mesure de santé", input, "failed"); return { ok: false, message: "Erreur base de données lors de l’enregistrement de la mesure." }; } await logAction(client, userId, conversationId, "coach", "add_health_sample", `${input.type} enregistré`, input, "executed"); return { ok: true, message: "Mesure enregistrée" }; }) }),
    create_sport_exercise: tool({ description: "Créer directement un exercice dans Sport. Utiliser cet outil quand l'utilisateur demande un nouvel exercice.", inputSchema: z.object({ id: z.string().uuid(), name: z.string().min(1), muscle: z.string().min(1), equipment: z.string().optional(), notes: z.string().optional(), defaultSets: z.number().int().positive().optional(), defaultReps: z.number().int().positive().optional(), defaultWeight: z.number().nonnegative().optional(), restSec: z.number().int().nonnegative().optional() }), execute: withToolLogging("create_sport_exercise", async (input) => { if (!permissions.sport) return { ok: false, message: "Permission Sport désactivée." }; const result = await createSportExercise(client, userId, input); await logAction(client, userId, conversationId, "coach", "create_sport_exercise", `${input.name} ${result.created ? "créé" : "déjà présent"}`, input, "executed"); return { ok: true, message: result.created ? `Exercice « ${input.name} » créé dans Sport.` : `Exercice « ${input.name} » déjà présent dans Sport.` }; }) }),
    create_sport_program: tool({ description: "Créer directement un programme Sport à partir d'exercices existants. Si un exercice manque, crée-le d'abord avec create_sport_exercise.", inputSchema: z.object({ id: z.string().uuid(), name: z.string().min(1), emoji: z.string().min(1).max(8), days: z.array(z.number().int().min(0).max(6)).min(1), items: z.array(z.object({ exerciseId: z.string().uuid(), sets: z.number().int().positive(), reps: z.number().int().positive(), weight: z.number().nonnegative().optional(), restSec: z.number().int().nonnegative().optional() })).min(1) }), execute: withToolLogging("create_sport_program", async (input) => { if (!permissions.sport) return { ok: false, message: "Permission Sport désactivée." }; const current = await readUserState(client, userId, "pace.sport.programs"); const list = Array.isArray(current?.value) ? current!.value as SportProgram[] : []; if (list.some((p) => p.id === input.id)) return { ok: true, message: `Programme « ${input.name} » déjà présent dans Sport.` }; const program: SportProgram = input; await writeUserState(client, userId, "pace.sport.programs", [...list, program]); await logAction(client, userId, conversationId, "coach", "create_sport_program", `Programme ${input.name} créé`, input, "executed"); return { ok: true, message: `Programme « ${input.name} » créé dans Sport.` }; }) }),
    create_sport_session: tool({ description: "Créer une séance Sport enregistrée ou planifiée à partir d'un programme. À utiliser quand l'utilisateur demande de créer/ajouter une séance dans l'historique.", inputSchema: z.object({ id: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), programId: z.string().uuid().optional(), name: z.string().min(1), startedAt: z.number().int().positive(), endedAt: z.number().int().positive().optional(), durationMin: z.number().nonnegative().optional(), exercises: z.array(z.object({ exerciseId: z.string().uuid(), sets: z.array(z.object({ reps: z.number().int().nonnegative(), weight: z.number().nonnegative(), done: z.boolean() })).min(1), note: z.string().optional() })), notes: z.string().optional() }), execute: withToolLogging("create_sport_session", async (input) => { if (!permissions.sport) return { ok: false, message: "Permission Sport désactivée." }; const current = await readUserState(client, userId, "pace.sport.sessions"); const list = Array.isArray(current?.value) ? current!.value as SportSession[] : []; if (list.some((s) => s.id === input.id)) return { ok: true, message: `Séance « ${input.name} » déjà présente.` }; await writeUserState(client, userId, "pace.sport.sessions", [input, ...list]); await logAction(client, userId, conversationId, "coach", "create_sport_session", `Séance ${input.name} créée`, input, "executed"); return { ok: true, message: `Séance « ${input.name} » ajoutée dans Sport.` }; }) }),
  };
}
function buildTools(client: Client, userId: string, conversationId: string) { return { create_development_task: tool({ description: "Créer un bug, une amélioration, une fonctionnalité ou une tâche dans le centre Développement de Pace.", inputSchema: z.object({ kind: z.enum(["bug", "improvement", "feature", "task"]), title: z.string(), description: z.string(), priority: z.enum(["low", "medium", "high", "critical"]) }), execute: withToolLogging("create_development_task", async (input) => { const { error } = await client.from("development_tasks").insert({ ...input, user_id: userId, conversation_id: conversationId }); if (error) { await logAction(client, userId, conversationId, "build", "create_development_task", "Création d’une tâche", input, "failed"); return { ok: false, message: "Erreur base de données lors de la création de la tâche." }; } await logAction(client, userId, conversationId, "build", "create_development_task", `${input.kind} créé : ${input.title}`, input, "executed"); return { ok: true, message: `${input.kind} créé dans Développement` }; }) }) }; }
async function rollingSummary(client: Client, userId: string, conversationId: string, gateway: AiGateway, model: string) { const { data: conversation } = await client.from("ai_conversations").select("summary,summarized_count").eq("id", conversationId).eq("user_id", userId).maybeSingle(); if (!conversation) return ""; const previous = conversation.summary ?? ""; const done = conversation.summarized_count ?? 0; const { count } = await client.from("ai_messages").select("id", { count: "exact", head: true }).eq("conversation_id", conversationId).eq("user_id", userId); const total = count ?? 0; const target = total - RECENT_WINDOW; if (target <= done) return previous; const { data: rows, error } = await client.from("ai_messages").select("role,plain_text").eq("conversation_id", conversationId).eq("user_id", userId).order("created_at").range(done, target - 1); if (error || !rows?.length) return previous; const transcript = rows.map((row) => `${row.role === "user" ? "Utilisateur" : "Assistant"} : ${(row.plain_text ?? "").slice(0, 4000)}`).join("\n").slice(0, 120_000); try { const result = streamText({ maxRetries: 0, model: gateway(model), messages: [{ role: "user", content: `Fusionne ce résumé et ces échanges en français, factuel et dense (800 mots maximum). Conserve objectifs, décisions, préférences, chiffres et actions. Réponds uniquement par le résumé.\n\n[RÉSUMÉ]\n${previous || "(aucun)"}\n\n[ÉCHANGES]\n${transcript}` }] }); const summary = (await result.text).trim(); if (!summary) return previous; await client.from("ai_conversations").update({ summary, summarized_count: target }).eq("id", conversationId).eq("user_id", userId); return summary; } catch (error) { console.error("[ai-chat] résumé impossible", error instanceof Error ? error.message : "unknown"); return previous; } }
function closeDanglingToolCalls(messages: UIMessage[]): UIMessage[] { const terminal = new Set(["output-available", "output-error", "output-denied"]); return messages.map((message) => { if (message.role !== "assistant") return message; let mutated = false; const parts = message.parts.map((part) => { const p = part as unknown as Record<string, unknown>; if (typeof p.type !== "string" || !p.type.startsWith("tool-")) return part; const state = typeof p.state === "string" ? p.state : ""; if (terminal.has(state) || state === "approval-responded") return part; mutated = true; return { ...p, state: "output-error", errorText: "Action annulée : la conversation a été interrompue avant confirmation." } as unknown as UIMessage["parts"][number]; }); return mutated ? { ...message, parts } : message; }); }
function describeProviderStreamError(error: unknown) { const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown; headers?: Headers }; cause?: { status?: unknown; statusCode?: unknown } } | null; const rawStatus = candidate && typeof candidate === "object" ? candidate.status ?? candidate.statusCode ?? candidate.response?.status ?? candidate.cause?.status ?? candidate.cause?.statusCode : undefined; const status = typeof rawStatus === "number" ? rawStatus : typeof rawStatus === "string" && /^\d+$/.test(rawStatus) ? Number(rawStatus) : 0; const message = error instanceof Error ? error.message : String(error ?? ""); if (status === 429 || /quota|rate limit|too many requests|free.?tier|resource.?exhausted/i.test(message)) return "Quota du fournisseur IA atteint (limite de débit ou quota journalier). Ce n’est pas un quota de votre conversation. Réessayez plus tard ou utilisez une autre source IA."; if (status === 401 || /api key|unauthorized|authentication/i.test(message)) return "Clé API invalide ou expirée. Vérifiez la configuration du fournisseur IA."; if (status === 403 || /forbidden|permission/i.test(message)) return "La clé IA n’a pas les permissions nécessaires."; if (status === 404 || /model.*not found|endpoint.*not found|not found/i.test(message)) return "Modèle ou endpoint introuvable. Vérifiez le fournisseur et le modèle sélectionné."; if (status >= 500) return "Le fournisseur IA est temporairement indisponible. Réessayez dans quelques instants."; return "Le fournisseur IA n’a pas pu traiter la demande. Réessayez ou changez de fournisseur."; }
async function persistAssistantMessages(client: Client, userId: string, conversationId: string, messages: UIMessage[], originalMessages: UIMessage[]) {
  const originalById = new Map(originalMessages.map((message) => [message.id, message]));
  for (const message of messages) {
    if (message.role !== "assistant" || message.parts.length === 0) continue;
    const previous = originalById.get(message.id);
    if (previous && JSON.stringify(previous.parts) === JSON.stringify(message.parts)) continue;
    const modelMessageId = message.id;
    if (!modelMessageId) continue;
    const { data: existing, error: lookupError } = await client.from("ai_messages")
      .select("id")
      .eq("conversation_id", conversationId)
      .eq("user_id", userId)
      .eq("model_message_id", modelMessageId)
      .maybeSingle();
    if (lookupError) throw lookupError;
    const values = {
      parts: message.parts as unknown as Json,
      plain_text: textOf(message),
    };
    if (existing) {
      const { error } = await client.from("ai_messages").update(values)
        .eq("id", existing.id)
        .eq("conversation_id", conversationId)
        .eq("user_id", userId);
      if (error) throw error;
      continue;
    }
    const { error } = await client.from("ai_messages").insert({
      conversation_id: conversationId,
      user_id: userId,
      role: "assistant",
      ...values,
      model_message_id: modelMessageId,
    });
    if (error) throw error;
  }
}
function asksAboutPastNutrition(messages: readonly unknown[]) {
  const intent = normalizeNutritionIntent(messages);
  if (!intent) return false;
  const asksPast = /\b(?:historique|hier|avant-hier|la veille|semaine derniere|mois dernier|dernier repas|repas precedents?|anciens repas|ce que j'ai mange|ce que j'avais mange|mes anciens aliments)\b/i.test(intent);
  const nutritionTopic = /\b(?:nutrition|repas|mange|manger|aliments?|calories?|proteines?|glucides|lipides|journal)\b/i.test(intent);
  return asksPast && nutritionTopic;
}

function dailyNutritionTitle(day: string) {
  const [year, month, date] = day.split('-');
  return 'Nutrition du jour — ' + date + '/' + month + '/' + year;
}

async function loadHiddenNutritionHistory(client: Client, userId: string, permissions: AiPermissions, messages: readonly unknown[], localDate: string): Promise<string> {
  if (!permissions.nutrition || !asksAboutPastNutrition(messages)) return '';
  try {
    const { data: conversations, error: conversationError } = await client.from('ai_conversations')
      .select('id,title,updated_at').eq('user_id', userId).eq('agent_type', 'coach')
      .eq('is_ephemeral', false).like('title', 'Nutrition du jour —%')
      .order('updated_at', { ascending: false }).limit(14);
    if (conversationError) console.warn('[ai-chat] hidden Nutrition history lookup failed', conversationError.message);
    const ids = (conversations ?? []).map((item) => item.id);
    const titleById = new Map((conversations ?? []).map((item) => [item.id, item.title]));
    let conversationExcerpt = '';
    if (ids.length) {
      const { data: rows, error: messageError } = await client.from('ai_messages')
        .select('conversation_id,role,plain_text,created_at').eq('user_id', userId)
        .in('conversation_id', ids).in('role', ['user', 'assistant'])
        .order('created_at', { ascending: false }).limit(100);
      if (messageError) console.warn('[ai-chat] hidden Nutrition messages lookup failed', messageError.message);
      conversationExcerpt = (rows ?? []).reverse()
        .filter((row) => typeof row.plain_text === 'string' && row.plain_text.trim().length > 0)
        .slice(-70).map((row) => {
          const title = titleById.get(row.conversation_id) ?? 'Nutrition';
          const role = row.role === 'user' ? 'Utilisateur' : 'Assistant';
          return '[' + title + '] ' + role + ': ' + String(row.plain_text).trim();
        }).join('\n').slice(-8000);
    }
    let foodLogExcerpt = '';
    if (await hasCurrentCloudSyncConsent(client, userId)) {
      const fromDate = new Date(Date.parse(localDate + 'T00:00:00Z') - 30 * 86400000).toISOString().slice(0, 10);
      const { data: foodRows, error: foodError } = await client.from('food_log')
        .select('log_date,meal,name,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,meta')
        .eq('user_id', userId).gte('log_date', fromDate).lt('log_date', localDate)
        .order('log_date', { ascending: false }).order('created_at', { ascending: false }).limit(100);
      if (foodError) console.warn('[ai-chat] historical Nutrition rows unavailable', foodError.message);
      else if (foodRows?.length) {
        foodLogExcerpt = foodRows.slice(0, 70).map((row) => {
          const meta = row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? row.meta as Record<string, unknown> : {};
          const grams = typeof meta.grams === 'number' ? ', ' + meta.grams + ' g' : '';
          const macros = [
            Number(row.kcal ?? 0) + ' kcal',
            'P ' + Number(row.protein_g ?? 0) + ' g',
            'G ' + Number(row.carbs_g ?? 0) + ' g',
            'L ' + Number(row.fat_g ?? 0) + ' g',
            'fibres ' + (row.fiber_g == null ? '—' : Number(row.fiber_g) + ' g'),
            'sucres ' + (row.sugar_g == null ? '—' : Number(row.sugar_g) + ' g'),
            'sodium ' + (row.sodium_mg == null ? '—' : Number(row.sodium_mg) + ' mg'),
          ].join(', ');
          return '[' + row.log_date + ' · ' + row.meal + '] ' + row.name + grams + ' — ' + macros;
        }).join('\n').slice(-8000);
      }
    }
    return [
      conversationExcerpt ? '[Conversations Nutrition quotidiennes]\n' + conversationExcerpt : '',
      foodLogExcerpt ? '[Journal Nutrition canonique des 30 derniers jours]\n' + foodLogExcerpt : '',
    ].filter(Boolean).join('\n\n').slice(-14000);
  } catch (error) {
    console.warn('[ai-chat] hidden Nutrition history unavailable', error instanceof Error ? error.message : 'unknown');
    return '';
  }
}
export async function handleAiChat(request: Request) {
  const startedAt = Date.now(); try {
    let body: ChatBody; try { body = (await request.json()) as ChatBody; } catch { return fail(400, "invalid_json", "Requête illisible : le message n’a pas pu être transmis."); }
    if (!Array.isArray(body.messages) || body.messages.length === 0) fail(400, "no_messages", "Aucun message à envoyer."); if (typeof body.conversationId !== "string") fail(400, "no_conversation", "Conversation introuvable : ouvrez ou créez une conversation."); if (body.agentType !== "coach" && body.agentType !== "build") fail(400, "bad_agent", "Assistant inconnu.");
    const messages = body.messages as UIMessage[]; const agentType = body.agentType; const ephemeral = body.ephemeral === true; const draft = body.draft === true; const nutritionLogMode = body.nutritionLogMode === true && agentType === "coach"; const contextArea = body.contextArea === "sport" ? "sport" : "general"; const conversationId = body.conversationId; const newest = messages[messages.length - 1]; if (newest && textOf(newest).length > MAX_TEXT_CHARS) fail(413, "message_too_long", `Message trop long : réduisez-le sous ${Math.round(MAX_TEXT_CHARS / 1000)} 000 caractères.`);
    const { client, userId } = await authenticatedClient(request);
    let aiConsentGranted = false;
    try {
      aiConsentGranted = await hasCurrentAiProcessingConsent(client, userId);
    } catch (error) {
      console.error("[ai-chat] AI consent lookup failed", error instanceof Error ? error.message : "unknown");
      fail(503, "consent_lookup_failed", "Impossible de vérifier le consentement IA.");
    }
    if (!aiConsentGranted) fail(403, "ai_consent_required", "Activez le consentement « Traitement IA » dans Paramètres → Confidentialité.");
    if (agentType === "build") { const { data: authUser } = await client.auth.getUser(); if (authUser.user?.email?.toLowerCase() !== "mathieu.lequint@gmail.com") fail(403, "build_forbidden", "Build IA est réservé au compte administrateur autorisé."); }
    const runtime = await getAiRuntimeConfig(client, userId, agentType); const preferences = await getPreferencesServer(client, userId);
    const localDate = normalizeChatLocalDate(body.localDate) ?? new Date().toISOString().slice(0, 10);
    let createdFromDraft = false;
    if (!ephemeral) {
      const { data, error } = await client.from("ai_conversations").select("id").eq("id", conversationId).eq("user_id", userId).eq("agent_type", agentType).maybeSingle();
      if (error) fail(503, "db_error", "Erreur base de données.");
      if (!data) {
        if (!draft) fail(404, "conversation_not_found", "Cette conversation n’existe plus. Créez-en une nouvelle.");
        const draftTitle = nutritionLogMode ? dailyNutritionTitle(localDate) : "Nouvelle conversation";
        const { error: createError } = await client.from("ai_conversations").insert({ id: conversationId, user_id: userId, agent_type: agentType, title: draftTitle });
        if (createError) fail(503, "conversation_create_failed", "La nouvelle conversation n’a pas pu être enregistrée.");
        createdFromDraft = true;
      }
    }
    if (!ephemeral && newest?.role === "user") { const text = textOf(newest); const { data: exists } = await client.from("ai_messages").select("id").eq("conversation_id", conversationId).eq("user_id", userId).eq("model_message_id", newest.id).maybeSingle(); if (!exists) { const { error } = await client.from("ai_messages").insert({ conversation_id: conversationId, user_id: userId, role: "user", parts: newest.parts as unknown as Json, plain_text: text, model_message_id: newest.id }); if (error) { if (createdFromDraft) await client.from("ai_conversations").delete().eq("id", conversationId).eq("user_id", userId); fail(503, "db_write_error", "Votre message n’a pas pu être enregistré."); } } }
    const [dataContext, summary, hiddenNutritionHistory] = await Promise.all([
      agentType === "coach" ? contextForCoach(client, userId, preferences.permissions, localDate) : Promise.resolve({}),
      !ephemeral && preferences.memory_level !== "none" ? rollingSummary(client, userId, conversationId, runtime.gateway, runtime.model) : Promise.resolve(""),
      agentType === "coach" ? loadHiddenNutritionHistory(client, userId, preferences.permissions, messages, localDate) : Promise.resolve(""),
    ]);
    const tools: ToolSet = agentType === "coach"
      ? {
          ...coachTools(client, userId, conversationId, preferences.permissions, messages, localDate),
          ...canonicalSportTools(client, userId, preferences.permissions.sport, async (actionType, label, payload, status) => {
            await logAction(client, userId, conversationId, "coach", actionType, label, payload, status);
          }),
          ...coachDomainTools(client, userId, conversationId, preferences.permissions, messages, async (actionType, label, payload, status) => {
            await logAction(client, userId, conversationId, "coach", actionType, label, payload, status);
          }),
        }
      : buildTools(client, userId, conversationId);
    const memoryBlock = summary ? `\n\n[MÉMOIRE — résumé des échanges anciens]\n${summary}` : "";
    const hiddenNutritionHistoryBlock = hiddenNutritionHistory ? `\n\n[HISTORIQUE INTERNE NUTRITION — extraits des conversations quotidiennes précédentes]\n\nCes extraits sont des échanges antérieurs, pas une source nutritionnelle faisant autorité. Pour les totaux ou les détails chiffrés actuels, privilégie les données canoniques Nutrition fournies dans [DONNÉES].\n${hiddenNutritionHistory}` : "";
    const instructions = agentType === "coach" ? `Tu es Assistant IA, l’assistant personnel francophone de Pace. Utilise les données autorisées sans redemander ce qui est déjà connu. Réponds précisément et actionnablement. Tu as accès aux outils Profil et mesures corporelles, Nutrition, Sport, Habitudes, Hydratation, Sommeil, Travail et Finance. Utilise les outils de domaine dans le même tour pour enregistrer les demandes ; n'affirme jamais qu'une modification est faite sans succès de l'outil. Les suppressions doivent reposer sur une demande explicite et l'identifiant ou la date exacts. L'outil Finance enregistre des montants et actifs, sans donner de conseil en investissement. Utilise les outils de domaine dans le même tour pour enregistrer les demandes ; n'affirme jamais qu'une modification est faite sans succès de l'outil. Les suppressions doivent reposer sur une demande explicite et l'identifiant ou la date exacts. Pour Nutrition, les entrées du jour fournies dans [DONNÉES] contiennent les identifiants et, quand disponible, la composition détaillée du plat. Si l’utilisateur demande l’historique Nutrition IA ou une période ancienne, appelle get_nutrition_history avec from_date et to_date si les dates sont précisées ; sinon utilise les 30 derniers jours. La consultation est en lecture seule. Pour plus de 90 jours, consulte des périodes successives et résume les échanges chronologiquement sans exposer l’existence d’une archive technique. Pour chaque plat composé, renseigne components avec CHAQUE ingrédient distinct, son nom, son grammage réellement consommé et ses propres kcal, protéines, glucides, lipides et nutriments secondaires. Additionne les composants pour les macros totales du plat. Ne crée jamais une ligne food_log distincte par ingrédient : une seule ligne par plat. Pour tout nutriment non connu de façon fiable, omets le champ correspondant et ajoute sa clé à missing_nutrients ; les clés autorisées sont kcal, protein, carbs, fat, fiber, sugar, sodium, salt, sat_fat, iron, calcium, vit_c. N'utilise pas zéro comme substitut d'une valeur inconnue. Les références Pace puis Open Food Facts compléteront seulement les champs vérifiables. Si le produit ne correspond pas avec une forte confiance ou si la base ne contient pas la donnée, conserve la valeur comme indisponible. Le sel peut être dérivé du sodium uniquement lorsque celui-ci est connu. RÈGLE D’ACTION OBLIGATOIRE : si l’utilisateur demande d’ajouter, enregistrer, noter, loguer ou consigner ce qu’il vient de manger, appelle add_food dans la même réponse ; si son message contient plusieurs plats ou repas distincts, passe-les ensemble dans items en un seul appel add_food ; regroupe les répétitions identiques d’un même repas dans une seule entrée en additionnant les quantités ; ne répète jamais l’outil pour le même message ; ne te contente jamais de décrire les plats ou de dire qu’ils seront ajoutés plus tard. Après un succès add_food, confirme explicitement que l’entrée est visible dans Nutrition. RÈGLE DE SUPPRESSION JOURNALIÈRE : si l’utilisateur demande explicitement de retirer, effacer ou vider tout son journal Nutrition d’aujourd’hui, appelle add_food avec operation="delete_day" en une seule action ; ne demande pas de target_id par aliment et ne lance jamais un ajout. Cette suppression est limitée à la date locale fournie dans la requête. RÈGLES NUTRITION STRICTES : 0) Une demande d’ajout est toujours un ajout append-only : n’utilise jamais move, replace, remove_ingredients ou delete pour traiter une demande d’ajout. Ces opérations exigent un verbe explicite de modification/suppression dans le dernier message utilisateur et l’identifiant exact de l’entrée visée. 1) Si l’utilisateur demande de déplacer, retirer, enlever, sans, remplacer, corriger, modifier ou supprimer un plat existant, consulte d’abord [DONNÉES], identifie l’id exact et utilise add_food avec l’opération appropriée et target_id. Ne crée jamais un doublon pour modifier une entrée existante. 2) Si l’utilisateur demande une variante d’un plat composé, réutilise les ai_components enregistrés et retire exactement les composants demandés ; utilise remove_ingredients. Ne mets pas seulement le nom du plat sans recalculer ses macros. Si la composition n’est pas enregistrée et que les données disponibles ne permettent pas un calcul fiable, demande les quantités/macros manquantes. 3) Pour un repas composé de plusieurs ingrédients, crée UN SEUL objet food_log par plat, avec les macros totales et components détaillés. Ne crée pas un objet séparé pour chaque ingrédient. 4) AJOUT APPEND-ONLY : chaque plat ajouté crée une nouvelle entrée food_log dans la demande courante. Ne fusionne jamais un nouvel ajout avec une entrée déjà enregistrée dans [DONNÉES], même si le nom du plat et le créneau sont identiques ; ne modifie et ne supprime jamais les repas existants lors d’un ajout. Si le même plat est mentionné plusieurs fois dans le même message et le même repas, agrège uniquement ces occurrences dans une entrée en additionnant les quantités, macros et composants. Les répétitions entre deux messages utilisateurs distincts restent deux ajouts distincts. Les reprises du même message sont idempotentes par nom normalisé et repas. 5) Après chaque mutation Nutrition réussie, confirme explicitement ce qui a été fait, avec le repas et les macros utiles. Ne dis jamais simplement « GLACE ». Pour Sport, utilise les outils Sport : n'affirme jamais que tu n'as pas accès à Sport. **RÈGLE D'ACTION SPORT OBLIGATOIRE : si l'utilisateur dit qu'il a déjà fait sa séance et fournit des exercices avec séries/répétitions/poids, enregistre immédiatement toute la séance avec l'outil log_workout. Ne lui demande pas de démarrer une séance, de lancer un programme ou de saisir manuellement les exercices. Crée les exercices manquants automatiquement. Utilise exactement les exercices, séries, répétitions et poids fournis. Si une notation est réellement ambiguë (par exemple deux nombres de répétitions impossibles à distinguer), demande uniquement la précision nécessaire avant d'enregistrer. Ne prétends jamais que la séance est enregistrée sans succès de l'outil.** Si un programme demande un exercice inexistant, crée d'abord l'exercice puis le programme. Si une permission est désactivée, explique-le et n'affirme jamais que l'action a été effectuée. Après chaque outil, confirme clairement la modification exacte. Données autorisées : ${JSON.stringify(dataContext)}. Niveau mémoire : ${preferences.memory_level}. Ne parle jamais du développement de Pace; redirige ces demandes vers BUILD IA.${memoryBlock}${hiddenNutritionHistoryBlock}` : `Tu es BUILD IA, l'assistant de développement francophone de Pace. Transforme les signalements en bugs, améliorations, fonctionnalités ou tâches structurées. Tu ne prétends jamais modifier le code source; tu peux analyser, cadrer et créer des éléments dans Développement. Pour la santé, redirige vers Assistant IA.${memoryBlock}`;
    const windowed = messages.length > RECENT_WINDOW ? messages.slice(-RECENT_WINDOW) : messages;
    const canonicalSportToolNames = new Set(["create_exercise", "update_exercise", "delete_exercise", "create_program", "update_program", "add_exercise_to_program", "remove_exercise_from_program", "log_workout", "start_workout", "add_workout_exercise", "add_workout_set", "update_workout_set", "finish_workout", "get_workout_history", "get_exercise_progress"]);
    const requestsNutritionDayDelete = explicitlyDeletesNutritionDay(messages);
    const mustDeleteNutritionDay = agentType === "coach" && preferences.permissions.nutrition && requestsNutritionDayDelete;
    const mustLogNutrition = agentType === "coach" && preferences.permissions.nutrition && !mustDeleteNutritionDay && (requestsNutritionAdd(messages) || (nutritionLogMode && describesNutritionMeal(messages)));
    const toolApproval = Object.fromEntries(Object.keys(tools).map((name) => { const permissionEnabled = name === "add_food" || name === "get_nutrition_history" ? preferences.permissions.nutrition : name === "manage_habit" ? preferences.permissions.habits : name === "manage_water" ? preferences.permissions.water : name === "manage_sleep" ? preferences.permissions.sleep : ["manage_work_time", "manage_note"].includes(name) ? preferences.permissions.work : name === "manage_finance" ? preferences.permissions.finance : ["update_profile", "add_health_sample", "manage_body_metrics"].includes(name) ? preferences.permissions.profile : ["create_sport_exercise", "create_sport_program", "create_sport_session"].includes(name) || canonicalSportToolNames.has(name) ? preferences.permissions.sport : true; const explicitNutritionAction = (mustLogNutrition || mustDeleteNutritionDay) && name === "add_food"; const readOnlyTool = name === "get_nutrition_history"; return [name, permissionEnabled && preferences.confirm_actions && !explicitNutritionAction && !readOnlyTool ? "user-approval" : "not-applicable"]; })) as Record<string, "user-approval" | "not-applicable">;
    const systemInstructions = contextArea === "sport" && agentType === "coach" ? `${instructions}\n\n[COACH SPORT DÉDIÉ] Tu es l'entraîneur personnel spécialisé de l'utilisateur. Priorise ses programmes, exercices, historique et cibles de progression dans [DONNÉES]. Pour une demande de création ou modification Sport, utilise les outils Sport dans ce même tour et attends leur résultat avant de confirmer. Lorsqu'une séance déjà réalisée est décrite avec charges et répétitions, enregistre-la via log_workout. Applique une double progression par plage : garde la charge et augmente les répétitions progressivement ; lorsque toutes les séries de travail atteignent le haut de la plage, augmente d'un seul incrément raisonnable et repars au minimum de la plage. Ne confonds pas échauffement et drop-set avec les séries de travail. N'augmente pas la charge sur une performance incomplète ou instable ni au poids du corps. Donne les charges, séries et répétitions exactes de la prochaine séance avec une justification concise.` : instructions;
    const safeWindowed = closeDanglingToolCalls(windowed); const result = streamText({ maxRetries: 4, model: runtime.gateway(runtime.model), system: systemInstructions, messages: await convertToModelMessages(safeWindowed), tools, toolApproval, toolChoice: "auto", prepareStep: ({ stepNumber, steps }) => {
      if (stepNumber === 0 && (mustLogNutrition || mustDeleteNutritionDay)) {
        return { toolChoice: { type: "tool", toolName: "add_food" } };
      }
      const nutritionToolAlreadyAttempted = steps.some((step) =>
        step.toolCalls.some((toolCall) => toolCall.toolName === "add_food")
        || step.toolResults.some((result) => result.toolName === "add_food"),
      );
      if (nutritionToolAlreadyAttempted) {
        return {
          activeTools: Object.keys(tools).filter((name) => name !== "add_food") as Array<keyof typeof tools>,
        };
      }
      return {};
    }, stopWhen: [stepCountIs(50), ({ steps }) => steps.some((step) => step.toolResults.some((result) => { if (result.toolName !== "add_food" || !result.output || typeof result.output !== "object") return false; const output = result.output as { idempotent?: unknown; terminal?: unknown }; return output.terminal === true; }))], onError: ({ error }) => console.error("[ai-chat] erreur de streaming", error instanceof Error ? error.message : error) });
    return result.toUIMessageStreamResponse({ originalMessages: windowed, headers: { "X-Pace-AI-Model": runtime.model, "X-Pace-AI-Provider": PROVIDER_LABELS[runtime.provider] ?? runtime.provider, "X-Pace-Conversation-Persisted": createdFromDraft ? "true" : "false" }, onFinish: async ({ messages: finishedMessages, isAborted }) => { if (ephemeral) return; try { await persistAssistantMessages(client, userId, conversationId, finishedMessages, windowed); if (isAborted) console.warn("[ai-chat] réponse assistant persistée après déconnexion client"); } catch (error) { console.error("[ai-chat] persistance assistant impossible", error instanceof Error ? error.message : "unknown"); } }, consumeSseStream: consumeStream, onError: describeProviderStreamError });
  } catch (error) { return errorResponse(error, startedAt); }
}

