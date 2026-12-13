import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { generateText, gateway } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { LEGAL_VERSIONS } from "./legal";
import { AI_MODEL, PHOTO_INSTRUCTIONS, extractJson, foodAnalysisSchema } from "./nutrition-ai.shared";
import { calculateReferenceBasedNutrition, findDishReference, scaleDishReference } from "./nutrition-engine";

const PHOTO_BUCKET = "nutrition-ai";
const MAX_PHOTO_BYTES = 50 * 1024 * 1024;
const visionItemSchema = z.object({ name: z.string().min(1).max(200), brand: z.string().nullable().default(null), grams: z.number().min(0).max(50000), kcal: z.number().min(0).max(20000), protein_g: z.number().min(0).max(1000), carbs_g: z.number().min(0).max(1000), fat_g: z.number().min(0).max(1000), fiber_g: z.number().min(0).max(500), sugar_g: z.number().min(0).max(500), sodium_mg: z.number().min(0).max(10000) });
const visionSchema = z.object({ dish_name: z.string().min(1).max(300), items: z.array(visionItemSchema).max(50), health_score: z.enum(["green", "orange", "red"]), quality: z.enum(["bulking", "cutting", "balanced", "treat"]), confidence: z.number().min(0).max(1), confidence_note: z.string().default(""), notes: z.string().default("") });
const PHOTO_AI_MODEL = "google/gemini-3.5-flash-lite";
const FALLBACK_AI_MODELS = ["google/gemini-3.1-flash-lite"] as const;

function getGeminiModel(model = AI_MODEL) {
  const normalizedModel = model.startsWith("google/") ? model.slice(7) : model;

  // Vercel deployments authenticate to AI Gateway with the deployment OIDC
  // token. This avoids distributing Google API keys to Preview deployments.
  if (process.env.VERCEL) return gateway("google/" + normalizedModel);

  // Local development may still use a developer-managed Gemini API key.
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) throw new Error("L’IA Pace n’est pas configurée sur le serveur.");
  return createGoogleGenerativeAI({ apiKey: key })(normalizedModel);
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
  if (status === 400 || status === 401 || status === 403) return false;
  return status === 404 || status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504
    || retryable
    || /model.*not found|unsupported.*model|high demand|overloaded|resource.?exhausted|rate.?limit|too many requests|temporarily unavailable|timeout|deadline exceeded/i.test(message);
}

async function generateFoodVision(prompt: string, imageDataUrl: string, contentType: string) {
  const messages = [{
    role: "user" as const,
    content: [
      { type: "text" as const, text: prompt },
      { type: "file" as const, data: imageDataUrl, mediaType: contentType },
    ],
  }];
  const candidates = [PHOTO_AI_MODEL, ...FALLBACK_AI_MODELS];

  for (const [index, modelName] of candidates.entries()) {
    const attemptStartedAt = Date.now();
    try {
      const response = await generateText({
        maxRetries: 0,
        maxOutputTokens: 2048,
        timeout: { totalMs: 15_000 },
        providerOptions: {
          google: { thinkingConfig: { thinkingLevel: "minimal" } },
        },
        model: getGeminiModel(modelName),
        messages,
      });
      console.info("[nutrition-ai] photo vision completed", {
        model: modelName,
        durationMs: Date.now() - attemptStartedAt,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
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
      if (!isTransientVisionCapacityError(error) || index === candidates.length - 1) throw error;
      console.warn("[nutrition-ai] Photo vision model unavailable; switching to next model.", {
        failedModel: modelName,
        nextModel: candidates[index + 1],
      });
    }
  }

  throw new Error("Aucun modèle d’analyse photo n’est actuellement disponible.");
}
function storagePathForUser(userId: string, path: string) { const normalized = path.replace(/^\/+/, ""); if (!normalized || normalized.includes("..") || !normalized.startsWith(`${userId}/`)) throw new Error("Référence image invalide."); return normalized; }

export const analyzeFoodPhoto = createServerFn({ method: "POST" }).middleware([requireSupabaseAuth]).validator((d: { storagePath?: string; vision?: unknown; goal?: string; hint?: string }) => z.object({ storagePath: z.string().min(3).max(500).optional(), vision: visionSchema.optional(), goal: z.string().max(300).optional(), hint: z.string().max(300).optional() }).refine((value) => Boolean(value.storagePath || value.vision), "Analyse photo manquante.").parse(d)).handler(async ({ data, context }) => {
  const requestStartedAt = Date.now();
  let stage = "consent";
  let sourceBytes = 0;
  const { data: consent, error: consentError } = await context.supabase.from("legal_consent").select("opts").eq("user_id", context.userId).eq("eula_version", LEGAL_VERSIONS.eula).eq("privacy_version", LEGAL_VERSIONS.privacy).maybeSingle();
  if (consentError) throw new Error(consentError.message);
  if ((consent?.opts as { ai?: boolean } | null)?.ai !== true) return { error: "Consentement Analyse IA requis", result: null };
  const path = data.storagePath ? storagePathForUser(context.userId, data.storagePath) : null;
  try {
    let parsed: z.infer<typeof visionSchema>;
    if (data.vision) {
      parsed = visionSchema.parse(data.vision);
    } else {
      stage = "storage_download";
      const downloadStartedAt = Date.now();
      const { data: file, error: downloadError } = await context.supabase.storage.from(PHOTO_BUCKET).download(path!);
      if (downloadError || !file) {
        console.warn("[nutrition-ai] authenticated photo download failed", {
          errorName: downloadError?.name ?? "MissingFile",
          status: downloadError?.statusCode ?? downloadError?.status ?? null,
        });
        throw new Error(
          downloadError?.message
            ? "La photo temporaire n'est pas accessible : " + downloadError.message
            : "La photo temporaire n'a pas été retrouvée. Renvoie-la puis réessaie.",
        );
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      sourceBytes = bytes.length;
      console.info("[nutrition-ai] photo storage download completed", {
        durationMs: Date.now() - downloadStartedAt,
        imageBytes: sourceBytes,
      });
      if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) throw new Error("Image trop lourde ou vide.");
      const contentType = file.type || "image/jpeg";
      if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) throw new Error("Format image non autorisé.");
      const imageDataUrl = `data:${contentType};base64,${bytes.toString("base64")}`;
      const prompt = [PHOTO_INSTRUCTIONS, "IMPORTANT : fais d'abord un inventaire exhaustif des composants visibles. N'en omets aucun, même si la portion est petite ou l'identification imparfaite.", "Si le plat correspond à un plat connu, donne son nom canonique clairement.", data.goal ? `Objectif : ${data.goal}.` : "", data.hint ? `Indice : ${data.hint}.` : "", "Réponds en JSON pur avec dish_name, items [{name,brand,grams,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg}], health_score, quality, confidence, confidence_note, notes."].filter(Boolean).join("\n\n");
      stage = "vision";
      const visionStartedAt = Date.now();
      const { text } = await generateFoodVision(prompt, imageDataUrl, contentType);
      console.info("[nutrition-ai] photo vision stage completed", { durationMs: Date.now() - visionStartedAt });
      const result = visionSchema.safeParse(extractJson(text));
      if (!result.success) return { error: "Réponse IA invalide", result: null };
      parsed = result.data;
    }
    if (parsed.items.length === 0) return { error: "Aucun aliment identifiable sur cette photo.", result: null };

    stage = "dish_reference";
    const dishStartedAt = Date.now();
    const dish = await findDishReference(parsed.dish_name, context.supabase);
    console.info("[nutrition-ai] photo dish reference completed", {
      durationMs: Date.now() - dishStartedAt,
      matched: Boolean(dish),
    });
    if (dish && parsed.confidence >= 0.65) {
      const grams = parsed.items.reduce((sum, item) => sum + item.grams, 0) || Number(dish.portion_g);
      const values = scaleDishReference(dish, grams);
      const macroKcal = 4 * values.protein_g + 4 * values.carbs_g + 9 * values.fat_g;
      const result = foodAnalysisSchema.parse({ dish_name: dish.canonical_name, items: [{ name: dish.canonical_name, brand: null, grams, ...values }], health_score: parsed.health_score, quality: parsed.quality, confidence: Math.min(parsed.confidence, Number(dish.confidence)), confidence_note: `${parsed.confidence_note} Référence calibrée Pace : ${Math.round(Number(dish.confidence) * 100)} %.`, notes: `${parsed.notes} Valeurs issues d'une référence de plat calibrée, redimensionnée à la portion estimée.` });
      if (Math.abs(macroKcal - values.kcal) / Math.max(values.kcal, 1) > 0.1) return { error: "Référence nutritionnelle incohérente", result: null };
      return { error: null, result };
    }

    stage = "nutrition_references";
    const referenceStartedAt = Date.now();
    const nutrition = await calculateReferenceBasedNutrition(parsed.items.map(x => ({ name: x.name, grams: x.grams })), context.supabase);
    console.info("[nutrition-ai] photo nutrition references completed", {
      durationMs: Date.now() - referenceStartedAt,
      itemCount: parsed.items.length,
      matchedCount: nutrition.items.length,
    });
    const referenceByName = new Map(nutrition.items.map((item) => [item.name.trim().toLocaleLowerCase("fr-FR"), item]));
    const completeItems = parsed.items.map((visionItem) => {
      const reference = referenceByName.get(visionItem.name.trim().toLocaleLowerCase("fr-FR"));
      if (reference) return { name: reference.name, brand: visionItem.brand, grams: reference.grams, kcal: reference.kcal, protein_g: reference.protein_g, carbs_g: reference.carbs_g, fat_g: reference.fat_g, fiber_g: reference.fiber_g, sugar_g: reference.sugar_g, sodium_mg: reference.sodium_mg };
      return { name: visionItem.name, brand: visionItem.brand, grams: visionItem.grams, kcal: Math.round(visionItem.kcal), protein_g: Math.round(visionItem.protein_g * 10) / 10, carbs_g: Math.round(visionItem.carbs_g * 10) / 10, fat_g: Math.round(visionItem.fat_g * 10) / 10, fiber_g: Math.round(visionItem.fiber_g * 10) / 10, sugar_g: Math.round(visionItem.sugar_g * 10) / 10, sodium_mg: Math.round(visionItem.sodium_mg * 10) / 10 };
    });
    const referenceCount = parsed.items.filter((item) => referenceByName.has(item.name.trim().toLocaleLowerCase("fr-FR"))).length;
    const result = foodAnalysisSchema.parse({ dish_name: parsed.dish_name, items: completeItems, health_score: parsed.health_score, quality: parsed.quality, confidence: Math.min(parsed.confidence, nutrition.confidence || parsed.confidence), confidence_note: `${parsed.confidence_note} ${referenceCount}/${parsed.items.length} aliments calibrés par les références Pace.`.trim(), notes: `${parsed.notes}${referenceCount < parsed.items.length ? " Les aliments sans référence Pace sont conservés avec une estimation visuelle au lieu d’être supprimés." : ""}` });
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
      try {
        await Promise.race([
          context.supabase.storage.from(PHOTO_BUCKET).remove([path]).then(({ error }) => {
            if (error) throw error;
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 300)),
        ]);
      } catch (cleanupError) {
        console.warn("[nutrition-ai] temporary photo cleanup deferred to client", {
          errorName: cleanupError instanceof Error ? cleanupError.name : "Error",
        });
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
  const { data: consent, error: consentError } = await context.supabase.from("legal_consent").select("opts").eq("user_id", context.userId).eq("eula_version", LEGAL_VERSIONS.eula).eq("privacy_version", LEGAL_VERSIONS.privacy).maybeSingle();
  if (consentError) throw new Error(consentError.message);
  if ((consent?.opts as { ai?: boolean } | null)?.ai !== true) return { advice: null, error: "Consentement Analyse IA requis" };
  try { const { text } = await generateText({ model: getGeminiModel(), messages: [{ role: "user", content: `Tu es un coach nutrition. À partir du résumé ci-dessous, donne 3 conseils ULTRA courts (1 ligne chacun), actionnables, en français, au format "• conseil". Pas de salutation, pas d’introduction. Ne recalcule jamais les macros dans ce texte : si des macros sont nécessaires, elles doivent provenir du Pace Nutrition Engine.\n\nRésumé :\n${data.summary}` }] }); return { advice: text, error: null }; } catch (e) { return { advice: null, error: e instanceof Error ? e.message : "Erreur IA" }; }
});
