import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { generateText } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { hasCurrentAiProcessingConsent } from "./ai-consent.server";
import { AI_MODEL, PHOTO_INSTRUCTIONS, extractJson, foodAnalysisSchema } from "./nutrition-ai.shared";
import { calculateReferenceBasedNutrition, findDishReference, scaleDishReference } from "./nutrition-engine";
import { enrichMissingNutrients, lookupIngredientNutrition } from "./nutrition-enrichment";

const PHOTO_BUCKET = "nutrition-ai";
const MAX_PHOTO_BYTES = 50 * 1024 * 1024;
const PHOTO_ANALYSIS_BUDGET_MS = 55_000;
const PHOTO_VISION_ATTEMPT_MS = 18_000;

async function withPhotoBudget<T>(
  task: () => Promise<T>,
  deadlineAt: number,
  maxMs: number,
  label: string,
): Promise<T> {
  const timeoutMs = Math.min(maxMs, deadlineAt - Date.now());
  if (timeoutMs <= 0) throw new Error(`${label} dépassé : budget global d’analyse atteint.`);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} dépassé.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const visionItemSchema = z.object({ name: z.string().min(1).max(200), brand: z.string().nullable().default(null), grams: z.number().min(0).max(50000), kcal: z.number().min(0).max(20000), protein_g: z.number().min(0).max(1000), carbs_g: z.number().min(0).max(1000), fat_g: z.number().min(0).max(1000), fiber_g: z.number().min(0).max(500), sugar_g: z.number().min(0).max(500), sodium_mg: z.number().min(0).max(10000), missing_nutrients: z.array(z.enum(["kcal", "protein", "carbs", "fat", "fiber", "sugar", "sodium", "sat_fat", "salt", "iron", "calcium", "vit_c"])).default([]) });
const visionSchema = z.object({ dish_name: z.string().min(1).max(300), items: z.array(visionItemSchema).max(50), health_score: z.enum(["green", "orange", "red"]), quality: z.enum(["bulking", "cutting", "balanced", "treat"]), confidence: z.number().min(0).max(1), confidence_note: z.string().default(""), notes: z.string().default("") });
const PHOTO_AI_MODEL = "google/gemini-3.5-flash-lite";
const FALLBACK_AI_MODELS = ["google/gemini-3.1-flash-lite"] as const;

function getGeminiModel(model = AI_MODEL) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("L’IA Pace n’est pas configurée sur le serveur.");
  return createGoogleGenerativeAI({ apiKey: key })(model.replace(/^google\//, ""));
}

function getVisionErrorDetails(error: unknown) {
  const candidate = error as { status?: unknown; statusCode?: unknown; isRetryable?: unknown; cause?: unknown; name?: unknown } | null;
  const statusValue = typeof candidate?.statusCode === "number" ? candidate.statusCode : candidate?.status;
  const status = typeof statusValue === "number" ? statusValue : 0;
  const message = [error, candidate?.cause]
    .map((value) => value instanceof Error ? value.message : String(value ?? ""))
    .join(" ");
  return {
    status,
    retryable: candidate?.isRetryable === true,
    timedOut: /timed?\s*out|timeout|deadline exceeded/i.test(message),
    name: typeof candidate?.name === "string" ? candidate.name : "Error",
    message,
  };
}

function isTransientVisionCapacityError(error: unknown) {
  const { status, retryable, message } = getVisionErrorDetails(error);
  // Authentication, permission and malformed-request errors are not fixed by changing models.
  if (status === 400 || status === 401 || status === 403) return false;
  return status === 404 || status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504
    || retryable
    || /model.*not found|unsupported.*model|high demand|overloaded|resource.?exhausted|rate.?limit|too many requests|temporarily unavailable|timeout|deadline exceeded/i.test(message);
}

async function generateFoodVision(
  prompt: string,
  imageDataUrl: string,
  contentType: string,
  deadlineAt: number,
) {
  const messages = [{
    role: "user" as const,
    content: [
      { type: "text" as const, text: prompt },
      { type: "file" as const, data: imageDataUrl, mediaType: contentType },
    ],
  }];
  const modelCandidates = [PHOTO_AI_MODEL, ...FALLBACK_AI_MODELS];

  for (const [index, modelName] of modelCandidates.entries()) {
    const attemptStartedAt = Date.now();
    const remainingMs = deadlineAt - attemptStartedAt;
    if (remainingMs <= 250) {
      throw new Error("Le délai global d’analyse photo est dépassé. Réessaie avec une autre photo.");
    }
    const attemptTimeoutMs = Math.min(PHOTO_VISION_ATTEMPT_MS, remainingMs);
    try {
      const response = await generateText({
        maxRetries: 0,
        maxOutputTokens: 2048,
        timeout: { totalMs: attemptTimeoutMs },
        providerOptions: {
          google: {
            thinkingConfig: { thinkingLevel: "minimal" },
          },
        },
        model: getGeminiModel(modelName),
        messages,
      });
      console.info("[nutrition-ai] photo vision completed", {
        model: modelName,
        durationMs: Date.now() - attemptStartedAt,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        totalTokens: response.usage.totalTokens,
        finishReason: response.finishReason,
      });
      if (index > 0) console.info("[nutrition-ai] Photo vision recovered with fallback model.", { model: modelName });
      return response;
    } catch (error) {
      const details = getVisionErrorDetails(error);
      console.warn("[nutrition-ai] photo vision attempt failed", {
        model: modelName,
        durationMs: Date.now() - attemptStartedAt,
        status: details.status,
        errorName: details.name,
      });
      if (
        !isTransientVisionCapacityError(error)
        || index === modelCandidates.length - 1
        || deadlineAt - Date.now() <= 250
      ) throw error;
      console.warn("[nutrition-ai] Photo vision model unavailable; switching to next model.", {
        failedModel: modelName,
        nextModel: modelCandidates[index + 1],
      });
    }
  }

  throw new Error("Aucun modèle d’analyse photo n’est actuellement disponible.");
}
function storagePathForUser(userId: string, path: string) { const normalized = path.replace(/^\/+/, ""); if (!normalized || normalized.includes("..") || !normalized.startsWith(`${userId}/`)) throw new Error("Référence image invalide."); return normalized; }

export const analyzeFoodPhoto = createServerFn({ method: "POST" }).middleware([requireSupabaseAuth]).validator((d: { storagePath?: string; vision?: unknown; goal?: string; hint?: string }) => z.object({ storagePath: z.string().min(3).max(500).optional(), vision: visionSchema.optional(), goal: z.string().max(300).optional(), hint: z.string().max(300).optional() }).refine((value) => Boolean(value.storagePath || value.vision), "Analyse photo manquante.").parse(d)).handler(async ({ data, context }) => {
  const requestStartedAt = Date.now();
  const deadlineAt = requestStartedAt + PHOTO_ANALYSIS_BUDGET_MS;
  let stage = "consent";
  let sourceBytes = 0;
  let aiConsentGranted = false;
  try {
    aiConsentGranted = await withPhotoBudget(
      () => hasCurrentAiProcessingConsent(context.supabase, context.userId),
      deadlineAt,
      3_000,
      "Vérification du consentement",
    );
  } catch (error) {
    console.error("[nutrition-ai] photo consent lookup failed", error);
    return { error: "Impossible de vérifier le consentement Analyse IA.", result: null };
  }
  if (!aiConsentGranted) return { error: "Consentement Analyse IA requis", result: null };
  const path = data.storagePath ? storagePathForUser(context.userId, data.storagePath) : null;
  try {
    let parsed: z.infer<typeof visionSchema>;
    if (data.vision) {
      stage = "validate_vision_input";
      parsed = visionSchema.parse(data.vision);
    } else {
      stage = "storage_download";
      const downloadStartedAt = Date.now();
      const { data: file, error: downloadError } = await withPhotoBudget(
        () => context.supabase.storage.from(PHOTO_BUCKET).download(path!),
        deadlineAt,
        8_000,
        "Téléchargement de la photo",
      );
      if (downloadError || !file) throw new Error("Image introuvable ou inaccessible.");
      const bytes = Buffer.from(await withPhotoBudget(
        () => file.arrayBuffer(),
        deadlineAt,
        4_000,
        "Lecture de la photo",
      ));
      sourceBytes = bytes.length;
      console.info("[nutrition-ai] photo storage download completed", {
        durationMs: Date.now() - downloadStartedAt,
        imageBytes: sourceBytes,
      });
      if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) throw new Error("Image trop lourde ou vide.");
      const contentType = file.type || "image/jpeg";
      if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) throw new Error("Format image non autorisé.");
      const imageDataUrl = `data:${contentType};base64,${bytes.toString("base64")}`;
      const prompt = [PHOTO_INSTRUCTIONS, data.goal ? `Objectif : ${data.goal}.` : "", data.hint ? `Indice : ${data.hint}.` : ""].filter(Boolean).join("\n\n");
      stage = "vision";
      const visionStartedAt = Date.now();
      const { text } = await generateFoodVision(prompt, imageDataUrl, contentType, deadlineAt);
      console.info("[nutrition-ai] photo vision stage completed", { durationMs: Date.now() - visionStartedAt });
      const result = visionSchema.safeParse(extractJson(text));
      if (!result.success) return { error: "Réponse IA invalide", result: null };
      parsed = result.data;
    }
    if (parsed.items.length === 0) return { error: "Aucun aliment identifiable sur cette photo.", result: null };

    stage = "dish_reference";
    const dishLookupStartedAt = Date.now();
    let dish: Awaited<ReturnType<typeof findDishReference>> = null;
    try {
      dish = await withPhotoBudget(
        () => findDishReference(parsed.dish_name, context.supabase),
        deadlineAt,
        2_500,
        "Recherche de référence du plat",
      );
    } catch (referenceError) {
      console.warn("[nutrition-ai] photo dish reference skipped", {
        durationMs: Date.now() - dishLookupStartedAt,
        reason: referenceError instanceof Error ? referenceError.message : "unknown",
      });
    }
    console.info("[nutrition-ai] photo dish reference completed", {
      durationMs: Date.now() - dishLookupStartedAt,
      matched: Boolean(dish),
    });
    if (dish && parsed.confidence >= 0.65 && parsed.items.length === 1) {
      const grams = parsed.items.reduce((sum, item) => sum + item.grams, 0) || Number(dish.portion_g);
      const values = scaleDishReference(dish, grams);
      const macroKcal = 4 * values.protein_g + 4 * values.carbs_g + 9 * values.fat_g;
      const result = foodAnalysisSchema.parse({ dish_name: dish.canonical_name, items: [{ name: dish.canonical_name, brand: null, grams, ...values }], health_score: parsed.health_score, quality: parsed.quality, confidence: Math.min(parsed.confidence, Number(dish.confidence)), confidence_note: `${parsed.confidence_note} Référence calibrée Pace : ${Math.round(Number(dish.confidence) * 100)} %.`, notes: `${parsed.notes} Valeurs issues d'une référence de plat calibrée, redimensionnée à la portion estimée.` });
      if (Math.abs(macroKcal - values.kcal) / Math.max(values.kcal, 1) > 0.1) return { error: "Référence nutritionnelle incohérente", result: null };
      return { error: null, result };
    }

    stage = "nutrition_references";
    const referenceStartedAt = Date.now();
    let referenceItems: Awaited<ReturnType<typeof calculateReferenceBasedNutrition>>["items"] = [];
    let referenceConfidence = parsed.confidence;
    try {
      const nutrition = await withPhotoBudget(
        () => calculateReferenceBasedNutrition(
          parsed.items.map((item) => ({ name: item.name, grams: item.grams })),
          context.supabase,
        ),
        deadlineAt,
        7_000,
        "Recherche des références nutritionnelles",
      );
      referenceItems = nutrition.items;
      referenceConfidence = nutrition.confidence || parsed.confidence;
    } catch (referenceError) {
      console.warn("[nutrition-ai] photo nutrition references skipped", {
        durationMs: Date.now() - referenceStartedAt,
        itemCount: parsed.items.length,
        reason: referenceError instanceof Error ? referenceError.message : "unknown",
      });
    }

    console.info("[nutrition-ai] photo nutrition references completed", {
      durationMs: Date.now() - referenceStartedAt,
      itemCount: parsed.items.length,
      matchedCount: referenceItems.length,
    });
    const referenceByName = new Map(referenceItems.map((item) => [item.name.trim().toLocaleLowerCase("fr-FR"), item]));
    const completeItems = await Promise.all(parsed.items.map(async (visionItem) => {
      const reference = referenceByName.get(visionItem.name.trim().toLocaleLowerCase("fr-FR"));
      let base = reference
        ? { name: reference.name, brand: visionItem.brand, grams: reference.grams, kcal: reference.kcal, protein_g: reference.protein_g, carbs_g: reference.carbs_g, fat_g: reference.fat_g, fiber_g: reference.fiber_g, sugar_g: reference.sugar_g, sodium_mg: reference.sodium_mg }
        : { name: visionItem.name, brand: visionItem.brand, grams: visionItem.grams, kcal: Math.round(visionItem.kcal), protein_g: Math.round(visionItem.protein_g * 10) / 10, carbs_g: Math.round(visionItem.carbs_g * 10) / 10, fat_g: Math.round(visionItem.fat_g * 10) / 10, fiber_g: Math.round(visionItem.fiber_g * 10) / 10, sugar_g: Math.round(visionItem.sugar_g * 10) / 10, sodium_mg: Math.round(visionItem.sodium_mg * 10) / 10 };
      const missing = new Set(visionItem.missing_nutrients);
      const coreKeys: Array<"kcal" | "protein" | "carbs" | "fat"> = ["kcal", "protein", "carbs", "fat"];
      const coreFields: Record<string, keyof typeof base> = {
        kcal: "kcal", protein: "protein_g", carbs: "carbs_g", fat: "fat_g",
      };
      if (reference) {
        for (const key of coreKeys) missing.delete(key);
      } else if (coreKeys.some((key) => missing.has(key))) {
        try {
          const product = await withPhotoBudget(
            () => lookupIngredientNutrition(visionItem.name, visionItem.grams),
            deadlineAt,
            4_000,
            "Référence produit pour les macros principales",
          );
          if (product) {
            for (const key of coreKeys) {
              if (!missing.has(key) || product.missing_nutrients.includes(key)) continue;
              (base as Record<string, unknown>)[coreFields[key]] = product[key === "kcal" ? "kcal" : key === "protein" ? "protein_g" : key === "carbs" ? "carbs_g" : "fat_g"];
              missing.delete(key);
            }
            base = {
              ...base,
              fiber_g: missing.has("fiber") && product.fiber_g !== undefined ? product.fiber_g : base.fiber_g,
              sugar_g: missing.has("sugar") && product.sugar_g !== undefined ? product.sugar_g : base.sugar_g,
              sodium_mg: missing.has("sodium") && product.sodium_mg !== undefined ? product.sodium_mg : base.sodium_mg,
            };
          }
        } catch (coreLookupError) {
          console.warn("[nutrition-ai] photo core nutrient reference unavailable", {
            ingredient: visionItem.name,
            reason: coreLookupError instanceof Error ? coreLookupError.name : "unknown",
          });
        }
      }
      try {
        return await withPhotoBudget(
          () => enrichMissingNutrients({
            ...base,
            missing_nutrients: [...missing],
          }, { treatZeroAsMissing: true }),
          deadlineAt,
          4_000,
          "Complément des nutriments manquants",
        );
      } catch (enrichmentError) {
        console.warn("[nutrition-ai] optional nutrient enrichment skipped", {
          ingredient: visionItem.name,
          reason: enrichmentError instanceof Error ? enrichmentError.name : "unknown",
        });
        return { ...base, missing_nutrients: [...missing] };
      }
    }));
    const referenceCount = parsed.items.filter((item) => referenceByName.has(item.name.trim().toLocaleLowerCase("fr-FR"))).length;
    const result = foodAnalysisSchema.parse({
      dish_name: parsed.dish_name,
      items: completeItems,
      health_score: parsed.health_score,
      quality: parsed.quality,
      confidence: Math.min(parsed.confidence, referenceConfidence),
      confidence_note: `${parsed.confidence_note} ${referenceCount}/${parsed.items.length} aliments calibrés par les références Pace.`.trim(),
      notes: `${parsed.notes}${referenceCount < parsed.items.length ? " Les aliments sans référence Pace sont conservés avec une estimation visuelle au lieu d’être supprimés." : ""}`,
    });
    return { error: null, result };
  } catch (e) {
    console.error("[nutrition-ai] photo analysis failed", {
      stage,
      durationMs: Date.now() - requestStartedAt,
      imageBytes: sourceBytes,
      errorName: e instanceof Error ? e.name : "UnknownError",
    });
    return { error: e instanceof Error ? e.message : "Erreur IA", result: null };
  } finally {
    if (path) {
      const cleanupStartedAt = Date.now();
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          context.supabase.storage.from(PHOTO_BUCKET).remove([path]).then(({ error }) => {
            if (error) throw error;
          }),
          new Promise<void>((resolve) => {
            cleanupTimer = setTimeout(resolve, 300);
          }),
        ]);
      } catch (cleanupError) {
        console.warn("[nutrition-ai] temporary photo cleanup deferred to client", {
          durationMs: Date.now() - cleanupStartedAt,
          reason: cleanupError instanceof Error ? cleanupError.message : "unknown",
        });
      } finally {
        if (cleanupTimer) clearTimeout(cleanupTimer);
      }
    }
    console.info("[nutrition-ai] photo request completed", {
      durationMs: Date.now() - requestStartedAt,
      finalStage: stage,
      imageBytes: sourceBytes,
    });
  }
});

export const nutritionAdvice = createServerFn({ method: "POST" }).middleware([requireSupabaseAuth]).validator((d: { summary: string }) => z.object({ summary: z.string().min(1).max(4000) }).parse(d)).handler(async ({ data, context }) => {
  let aiConsentGranted = false;
  try {
    aiConsentGranted = await hasCurrentAiProcessingConsent(context.supabase, context.userId);
  } catch (error) {
    console.error("[nutrition-ai] advice consent lookup failed", error);
    return { advice: null, error: "Impossible de vérifier le consentement Analyse IA." };
  }
  if (!aiConsentGranted) return { advice: null, error: "Consentement Analyse IA requis" };
  try { const { text } = await generateText({ model: getGeminiModel(), messages: [{ role: "user", content: `Tu es un coach nutrition. À partir du résumé ci-dessous, donne 3 conseils ULTRA courts (1 ligne chacun), actionnables, en français, au format "• conseil". Pas de salutation, pas d’introduction. Ne recalcule jamais les macros dans ce texte : si des macros sont nécessaires, elles doivent provenir du Pace Nutrition Engine.\n\nRésumé :\n${data.summary}` }] }); return { advice: text, error: null }; } catch (e) { return { advice: null, error: e instanceof Error ? e.message : "Erreur IA" }; }
});
