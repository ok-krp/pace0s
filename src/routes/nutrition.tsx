import { createFileRoute, Link } from "@tanstack/react-router";
import { Fragment, useEffect, useState, useRef } from "react";
import { z } from "zod";
import { Apple, Plus, Trash2, ScanBarcode, Camera, Loader2, X, AlertTriangle, ShieldCheck } from "lucide-react";
import { motion } from "framer-motion";
import { useServerFn } from "@tanstack/react-start";
import { PageHeader, StatCard } from "@/components/Stat";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { useLocalState, todayKey } from "@/lib/storage";
import { useDomainState } from "@/lib/domain-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { useUserGoals } from "@/hooks/use-user-goals";
import { useNutritionCols, NUT_COLS, type NutCol } from "@/hooks/use-nutrition-cols";
import { addNutritionItem, currentNutritionAccountId, deletePersistedNutritionItem, isNutritionDeviceSyncEnabled, refreshNutritionFromFoodLog, subscribeNutritionFoodLogChanges, type NutritionItem } from "@/lib/nutrition-log";
import { WaterView } from "@/components/WaterView";
import { RecipesView } from "@/components/RecipesView";
import { BarcodeScanner } from "@/components/BarcodeScanner";
import { fetchProductByBarcode, type OFFProduct } from "@/lib/openfoodfacts";
import { analyzeFoodPhoto } from "@/lib/nutrition-ai.functions";
import { sumItems, type FoodAnalysis, type FoodItem } from "@/lib/nutrition-ai.shared";
import { FoodAnalysisEditor } from "@/components/FoodAnalysisEditor";
import { NutritionDailyAiChat } from "@/components/NutritionDailyAiChat";
import { toast } from "sonner";
import { isLegalCategoryAllowed } from "@/lib/legal";
import { supabase } from "@/integrations/supabase/client";
import { MAX_NUTRITION_PHOTO_BYTES, preparePhotoForAi } from "@/lib/nutrition-photo";
import { calculateNutrition, calculateReferenceBasedNutrition, findNutritionReference } from "@/lib/nutrition-engine";
import { enrichMissingNutrients, lookupIngredientNutrition } from "@/lib/nutrition-enrichment";

const searchSchema = z.object({ tab: z.enum(["nutrition", "recipes", "water"]).optional() });
export const Route = createFileRoute("/nutrition")({ head: () => ({ meta: [{ title: "Nutrition — Pace" }, { name: "description", content: "Nutrition, recettes et hydratation." }] }), validateSearch: searchSchema, component: NutritionPage });
type Item = NutritionItem;
type NutritionComponent = { name: string; grams: number; kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g?: number; sugar_g?: number; sodium_mg?: number; sat_fat_g?: number; salt_g?: number; iron_mg?: number; calcium_mg?: number; vit_c_mg?: number; missing_nutrients?: string[]; nutrient_source?: string; nutrient_match_score?: number };
type EnrichedFoodItem = FoodItem & { salt_g?: number; sat_fat_g?: number; iron_mg?: number; calcium_mg?: number; vit_c_mg?: number; nutrient_source?: string; nutrient_confidence?: number; nutrient_match_score?: number };
function readNutritionComponents(item: Item): NutritionComponent[] {
  const raw = item.meta?.ai_components;
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is NutritionComponent => {
    if (!value || typeof value !== "object") return false;
    const entry = value as Record<string, unknown>;
    return typeof entry.name === "string" && typeof entry.grams === "number" &&
      typeof entry.kcal === "number" && typeof entry.protein_g === "number" &&
      typeof entry.carbs_g === "number" && typeof entry.fat_g === "number";
  });
}
const COMPONENT_FIELD: Record<NutCol, keyof NutritionComponent> = {
  kcal: "kcal", protein: "protein_g", carbs: "carbs_g", fat: "fat_g",
  sat_fat: "sat_fat_g", sugar: "sugar_g", fiber: "fiber_g", salt: "salt_g",
  sodium: "sodium_mg", iron: "iron_mg", calcium: "calcium_mg", vit_c: "vit_c_mg",
};
const MISSING_FIELD: Partial<Record<NutCol, string>> = {
  kcal: "kcal", protein: "protein", carbs: "carbs", fat: "fat",
  sat_fat: "sat_fat", sugar: "sugar", fiber: "fiber", salt: "salt", sodium: "sodium",
  iron: "iron", calcium: "calcium", vit_c: "vit_c",
};
function formatNutrient(value: unknown, missing = false): string {
  if (missing || value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return Number(value).toFixed(1);
}
const COL_FIELD: Record<NutCol, keyof Item> = { kcal: "kcal", protein: "p", carbs: "c", fat: "f", sat_fat: "sat", sugar: "sugar", fiber: "fiber", salt: "salt", sodium: "sodium", iron: "iron", calcium: "calcium", vit_c: "vitC" };
const MEALS = ["Petit déjeuner", "Déjeuner", "Goûter", "Dîner", "Collation"];
function NutritionPage() {
  const { tab } = Route.useSearch();
  const currentTab = tab === "recipes" ? "recipes" : "nutrition";
  const [scanOpen, setScanOpen] = useState(false);
  const [recallCount] = useLocalState<number>("pace.recalls.count", 0);
  const [pending, setPending] = useState<{ kind: "barcode"; product: OFFProduct; grams: number; meal: string } | { kind: "photo"; photo: string; result: FoodAnalysis; items: FoodItem[]; grams: number; meal: string } | null>(null);
  const [savingPending, setSavingPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const analyzePhoto = useServerFn(analyzeFoodPhoto);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (!active || !isNutritionDeviceSyncEnabled()) return;
      void refreshNutritionFromFoodLog(todayKey(), { bridgeLocalFirst: false }).catch((error) => {
        if (active) console.error("[nutrition] Realtime refresh failed", error instanceof Error ? error.message : error);
      });
    };
    const unsubscribe = subscribeNutritionFoodLogChanges(refresh);
    // A one-minute fallback covers disabled/unavailable Realtime publication
    // without reintroducing the old high-frequency full-state polling.
    const fallback = window.setInterval(refresh, 60_000);
    if (isNutritionDeviceSyncEnabled()) refresh();
    return () => {
      active = false;
      window.clearInterval(fallback);
      unsubscribe();
    };
  }, []);
  const handleBarcode = async (code: string) => { setScanOpen(false); setBusy(true); try { const p = await fetchProductByBarcode(code); if (!p) { toast.error("Produit introuvable"); return; } setPending({ kind: "barcode", product: p, grams: 100, meal: "Déjeuner" }); } catch (e) { toast.error(e instanceof Error ? e.message : "Erreur scan"); } finally { setBusy(false); } };
  const handlePhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]; e.target.value = ""; if (!file) return;
    if (!isLegalCategoryAllowed("ai_processing")) { toast.error("Consentement Analyse IA requis."); return; }
    if (file.size > MAX_NUTRITION_PHOTO_BYTES) { toast.error("Image trop lourde (max 25 Mo)"); return; }

    setBusy(true);
    let previewUrl: string | null = null;
    let storagePath: string | null = null;
    let keepPreview = false;
    try {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) throw new Error("Session utilisateur indisponible.");

      const analysisFile = await preparePhotoForAi(file);
      previewUrl = URL.createObjectURL(analysisFile);
      const contentType = analysisFile.type;
      const extension = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
      storagePath = authData.user.id + "/" + crypto.randomUUID() + "." + extension;
      const { error: uploadError } = await supabase.storage.from("nutrition-ai").upload(storagePath, analysisFile, {
        contentType,
        upsert: false,
      });
      if (uploadError) throw new Error("Envoi de la photo impossible : " + uploadError.message);

      const res = await analyzePhoto({ data: { storagePath } });
      // Keep the path until the browser has received the result so it can also
      // remove the user-owned temporary upload without delaying the analysis response.
      if (res.error || !res.result) throw new Error(res.error ?? "Analyse échouée");

      const result = res.result as FoodAnalysis;
      setPending({ kind: "photo", photo: previewUrl, result, items: result.items, grams: sumItems(result.items).grams, meal: "Déjeuner" });
      keepPreview = true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erreur d’analyse photo");
    } finally {
      if (storagePath) {
        const cleanupPath = storagePath;
        storagePath = null;
        void supabase.storage.from("nutrition-ai").remove([cleanupPath]).then(({ error }) => {
          if (error) console.warn("[nutrition-ai] browser photo cleanup failed", error.message);
        }).catch((cleanupError) => {
          console.warn("[nutrition-ai] browser photo cleanup failed", cleanupError instanceof Error ? cleanupError.message : "unknown");
        });
      }
      if (previewUrl && !keepPreview) URL.revokeObjectURL(previewUrl);
      setBusy(false);
    }
  };
  const confirmAdd = async () => {
    if (!pending || savingPending) return;
    setSavingPending(true);
    try {
      if (pending.kind === "barcode") {
        const factor = pending.grams / 100;
        const missing = new Set([...(pending.product.missing_nutrients ?? []), ...(pending.product.missing_core_nutrients ?? [])]);
        let base = {
          name: pending.product.name,
          brand: pending.product.brand ?? null,
          grams: pending.grams,
          kcal: pending.product.kcal * factor,
          protein_g: pending.product.protein_g * factor,
          carbs_g: pending.product.carbs_g * factor,
          fat_g: pending.product.fat_g * factor,
          fiber_g: pending.product.fiber_g * factor,
          sugar_g: pending.product.sugar_g * factor,
          sodium_mg: pending.product.sodium_mg * factor,
          salt_g: pending.product.salt_g * factor,
          sat_fat_g: pending.product.sat_fat_g * factor,
          iron_mg: pending.product.iron_mg * factor,
          calcium_mg: pending.product.calcium_mg * factor,
          vit_c_mg: pending.product.vit_c_mg * factor,
          missing_nutrients: [...missing] as FoodItem["missing_nutrients"],
        };
        let internalEnrichment: Record<string, unknown> | undefined;
        if (pending.product.missing_core_nutrients?.length) {
          try {
            const productReference = await lookupIngredientNutrition(
              [pending.product.name, pending.product.brand].filter(Boolean).join(" "),
              pending.grams,
            );
            if (productReference) {
              base = {
                ...base,
                kcal: productReference.kcal,
                protein_g: productReference.protein_g,
                carbs_g: productReference.carbs_g,
                fat_g: productReference.fat_g,
              };
              for (const key of productReference.missing_nutrients) missing.add(key);
              for (const key of ["kcal", "protein", "carbs", "fat"]) missing.delete(key);
              internalEnrichment = {
                source: "openfoodfacts",
                matchScore: productReference.nutrient_match_score,
              };
            }
          } catch (referenceError) {
            console.warn("[nutrition] barcode core nutrient lookup unavailable", referenceError);
          }
        }
        if (missing.size) {
          try {
            const reference = await findNutritionReference(pending.product.name, supabase);
            if (reference) {
              const values = calculateNutrition(reference, pending.grams);
              if (missing.has("fiber")) { base.fiber_g = values.fiber_g; missing.delete("fiber"); }
              if (missing.has("sugar")) { base.sugar_g = values.sugar_g; missing.delete("sugar"); }
              if (missing.has("sodium")) { base.sodium_mg = values.sodium_mg; missing.delete("sodium"); }
              if (missing.has("salt") && !missing.has("sodium")) { base.salt_g = base.sodium_mg * 0.0025; missing.delete("salt"); }
              internalEnrichment = { source: reference.source, confidence: reference.confidence, version: reference.version };
            }
          } catch (referenceError) {
            console.warn("[nutrition] barcode internal reference unavailable", referenceError);
          }
        }
        let enriched: EnrichedFoodItem = base;
        try {
          enriched = await enrichMissingNutrients(
            { ...base, missing_nutrients: [...missing] as FoodItem["missing_nutrients"] },
            {
              treatZeroAsMissing: false,
              lookupName: [pending.product.name, pending.product.brand].filter(Boolean).join(" "),
            },
          );
        } catch (enrichmentError) {
          console.warn("[nutrition] barcode Open Food Facts enrichment unavailable", enrichmentError);
        }
        const remainingMissing = [...new Set(enriched.missing_nutrients ?? [])];
        const provenance = enriched.nutrient_source
          ? { source: enriched.nutrient_source, matchScore: enriched.nutrient_match_score }
          : internalEnrichment;
        await addNutritionItem({
          name: `${pending.product.name}${pending.product.brand ? ` · ${pending.product.brand}` : ""} (${pending.grams}g)`,
          meal: pending.meal,
          kcal: Math.round(enriched.kcal),
          p: +enriched.protein_g.toFixed(1),
          c: +enriched.carbs_g.toFixed(1),
          f: +enriched.fat_g.toFixed(1),
          fiber: remainingMissing.includes("fiber") ? undefined : +Number(enriched.fiber_g ?? 0).toFixed(1),
          sugar: remainingMissing.includes("sugar") ? undefined : +Number(enriched.sugar_g ?? 0).toFixed(1),
          sodium: remainingMissing.includes("sodium") ? undefined : +Number(enriched.sodium_mg ?? 0).toFixed(1),
          salt: remainingMissing.includes("salt") ? undefined : +Number(enriched.salt_g ?? 0).toFixed(2),
          sat: remainingMissing.includes("sat_fat") ? undefined : enriched.sat_fat_g,
          iron: remainingMissing.includes("iron") ? undefined : enriched.iron_mg,
          calcium: remainingMissing.includes("calcium") ? undefined : enriched.calcium_mg,
          vitC: remainingMissing.includes("vit_c") ? undefined : enriched.vit_c_mg,
          meta: {
            grams: pending.grams,
            off_ingredients: pending.product.ingredients,
            off_additives: pending.product.additives,
            off_allergens: pending.product.allergens,
            missing_nutrients: remainingMissing,
            ...(provenance ? { nutrient_enrichment: provenance } : {}),
          },
        }, undefined, "barcode");
      } else {
        let analyzedItems = pending.items;
        let referenceItems: Array<{ name: string; fiber_g: number; sugar_g: number; sodium_mg: number; confidence: number }> = [];
        let referenceConfidence: number | undefined;
        const needsReference = analyzedItems.some((item) => (item.missing_nutrients ?? []).length > 0);
        if (needsReference) {
          try {
            const reference = await calculateReferenceBasedNutrition(
              analyzedItems.map((item) => ({ name: item.name, grams: item.grams })),
              supabase,
            );
            referenceItems = reference.items;
            referenceConfidence = reference.confidence;
            const normalize = (value: string) => value.toLocaleLowerCase("fr-FR").normalize("NFD").replace(/\p{Diacritic}/gu, "").trim();
            analyzedItems = analyzedItems.map((item) => {
              const match = referenceItems.find((candidate) => {
                const left = normalize(candidate.name);
                const right = normalize(item.name);
                return left === right || left.includes(right) || right.includes(left);
              });
              const missing = new Set(item.missing_nutrients ?? []);
              let fiber = item.fiber_g;
              let sugar = item.sugar_g;
              let sodium = item.sodium_mg;
              if (missing.has("fiber") && match) { fiber = match.fiber_g; missing.delete("fiber"); }
              if (missing.has("sugar") && match) { sugar = match.sugar_g; missing.delete("sugar"); }
              if (missing.has("sodium") && match) { sodium = match.sodium_mg; missing.delete("sodium"); }
              if (missing.has("salt") && sodium !== undefined && !missing.has("sodium")) missing.delete("salt");
              return { ...item, fiber_g: fiber, sugar_g: sugar, sodium_mg: sodium, missing_nutrients: [...missing] };
            });
          } catch (referenceError) {
            console.warn("[nutrition] photo nutrient enrichment unavailable", referenceError instanceof Error ? referenceError.message : "unknown");
          }
        }
        const enrichedComponents: EnrichedFoodItem[] = await Promise.all(analyzedItems.map(async (item) => {
          const normalize = (value: string) => value.toLocaleLowerCase("fr-FR").normalize("NFD").replace(/\p{Diacritic}/gu, "").trim();
          const reference = referenceItems.find((candidate) => {
            const left = normalize(candidate.name);
            const right = normalize(item.name);
            return left === right || left.includes(right) || right.includes(left);
          });
          const missing = new Set(item.missing_nutrients ?? []);
          let fiber = item.fiber_g;
          let sugar = item.sugar_g;
          let sodium = item.sodium_mg;
          if (missing.has("fiber") && reference) { fiber = reference.fiber_g; missing.delete("fiber"); }
          if (missing.has("sugar") && reference) { sugar = reference.sugar_g; missing.delete("sugar"); }
          if (missing.has("sodium") && reference) { sodium = reference.sodium_mg; missing.delete("sodium"); }
          if (missing.has("salt") && sodium !== undefined && !missing.has("sodium")) missing.delete("salt");
          const base = {
            name: item.name, brand: item.brand ?? null, grams: item.grams, kcal: item.kcal,
            protein_g: item.protein_g, carbs_g: item.carbs_g, fat_g: item.fat_g,
            fiber_g: fiber ?? 0, sugar_g: sugar ?? 0, sodium_mg: sodium ?? 0,
            salt_g: sodium === undefined ? undefined : sodium * 0.0025,
            missing_nutrients: [...missing],
          };
          try {
            const enriched = await enrichMissingNutrients(base, { treatZeroAsMissing: false, lookupName: [item.name, item.brand].filter(Boolean).join(" ") });
            return { ...enriched, nutrient_source: reference ? "nutrition_reference" : enriched.nutrient_source, nutrient_confidence: reference?.confidence };
          } catch (enrichmentError) {
            console.warn("[nutrition] photo Open Food Facts enrichment unavailable", { ingredient: item.name, reason: enrichmentError instanceof Error ? enrichmentError.name : "unknown" });
            return { ...base, nutrient_source: reference ? "nutrition_reference" : "photo_ai_estimate", nutrient_confidence: reference?.confidence };
          }
        }));
        analyzedItems = enrichedComponents as FoodItem[];
        const totals = sumItems(analyzedItems);
        const components = enrichedComponents.map((item) => ({
          name: item.name,
          grams: item.grams,
          kcal: item.kcal,
          protein_g: item.protein_g,
          carbs_g: item.carbs_g,
          fat_g: item.fat_g,
          fiber_g: item.fiber_g,
          sugar_g: item.sugar_g,
          sodium_mg: item.sodium_mg,
          salt_g: item.salt_g,
          sat_fat_g: item.sat_fat_g,
          iron_mg: item.iron_mg,
          calcium_mg: item.calcium_mg,
          vit_c_mg: item.vit_c_mg,
          missing_nutrients: item.missing_nutrients ?? [],
          nutrient_source: item.nutrient_source ?? "photo_ai_estimate",
          nutrient_match_score: item.nutrient_match_score,
          ...(item.nutrient_confidence !== undefined ? { nutrient_confidence: item.nutrient_confidence } : {}),
        }));
        const missingNutrients = [...new Set(components.flatMap((item) => item.missing_nutrients))];
        await addNutritionItem({
          name: `${pending.result.dish_name} (${Math.round(totals.grams)}g)`,
          meal: pending.meal,
          kcal: totals.kcal,
          p: totals.protein_g,
          c: totals.carbs_g,
          f: totals.fat_g,
          fiber: missingNutrients.includes("fiber") ? undefined : totals.fiber_g,
          sugar: missingNutrients.includes("sugar") ? undefined : totals.sugar_g,
          sodium: missingNutrients.includes("sodium") ? undefined : totals.sodium_mg,
          salt: missingNutrients.includes("salt") ? undefined : enrichedComponents.reduce((sum, item) => sum + Number(item.salt_g ?? 0), 0),
          sat: missingNutrients.includes("sat_fat") ? undefined : enrichedComponents.reduce((sum, item) => sum + Number(item.sat_fat_g ?? 0), 0),
          iron: missingNutrients.includes("iron") ? undefined : enrichedComponents.reduce((sum, item) => sum + Number(item.iron_mg ?? 0), 0),
          calcium: missingNutrients.includes("calcium") ? undefined : enrichedComponents.reduce((sum, item) => sum + Number(item.calcium_mg ?? 0), 0),
          vitC: missingNutrients.includes("vit_c") ? undefined : enrichedComponents.reduce((sum, item) => sum + Number(item.vit_c_mg ?? 0), 0),
          meta: {
            grams: totals.grams,
            ai_components: components,
            ai_aggregated: true,
            component_source: enrichedComponents.some((item) => item.nutrient_source === "openfoodfacts")
              ? "photo_ai_with_openfoodfacts_enrichment"
              : referenceConfidence === undefined ? "photo_ai" : "photo_ai_with_reference_enrichment",
            ...(referenceConfidence !== undefined ? { component_confidence: referenceConfidence } : {}),
            ...(missingNutrients.length ? { missing_nutrients: missingNutrients } : {}),
          },
        }, undefined, "photo_ai");
      }
      setPending(null);
      if (isNutritionDeviceSyncEnabled()) toast.success("Repas enregistré ; synchronisation entre appareils en cours.");
      else toast.info("Repas enregistré sur cet appareil. Active « Fonctionnel — Synchronisation » dans les consentements pour le retrouver sur tes autres appareils.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Enregistrement du repas impossible.");
    } finally {
      setSavingPending(false);
    }
  };
  return <div>
    <PageHeader title="Nutrition" subtitle="Repas, recettes et hydratation." />
    <div className="flex justify-center mb-4"><Tabs value={currentTab} className="w-auto"><TabsList className="rounded-full h-10"><TabsTrigger value="nutrition" asChild className="rounded-full px-5"><Link to="/nutrition" search={{ tab: "nutrition" }}>Nutrition & Eau</Link></TabsTrigger><TabsTrigger value="recipes" asChild className="rounded-full px-5"><Link to="/nutrition" search={{ tab: "recipes" }}>Recettes</Link></TabsTrigger></TabsList><TabsContent value="nutrition" /><TabsContent value="recipes" /></Tabs></div>
    <Link to="/recalls" className="mb-4 flex items-center gap-3 rounded-2xl glass-card p-4 hover:opacity-95 transition"><span className="relative shrink-0 text-emerald-500">{recallCount > 0 ? <AlertTriangle className="size-5 text-rose-500" /> : <ShieldCheck className="size-5" />}{recallCount > 0 && <span className="absolute -top-2 -right-2 size-4 rounded-full grid place-items-center bg-rose-500 text-white ring-1 ring-white/40"><AlertTriangle className="size-2.5" /></span>}</span><div className="min-w-0 flex-1"><div className="font-medium">Rappels conso</div><div className="text-xs text-muted-foreground">{recallCount > 0 ? `${recallCount} produit${recallCount > 1 ? "s" : ""} scanné${recallCount > 1 ? "s" : ""} concerné${recallCount > 1 ? "s" : ""} par un rappel` : "Aucun rappel actif sur tes produits scannés"}</div></div><span className="text-[10px] uppercase tracking-wider text-muted-foreground/70 shrink-0">Ouvrir →</span></Link>
    {currentTab === "nutrition" ? <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch"><section className="min-w-0 flex flex-col"><div className="mb-3 flex items-center justify-between px-1"><div className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">Nutrition</div><span className="text-[10px] text-muted-foreground">Repas du jour</span></div><div className="flex-1"><NutritionLogView /></div></section><section className="min-w-0 flex flex-col"><div className="mb-3 flex items-center justify-between px-1"><div className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">Eau</div><span className="text-[10px] text-muted-foreground">Hydratation du jour</span></div><div className="flex-1"><WaterView /></div></section></div> : <RecipesView />}
    {currentTab === "nutrition" && <div className="fixed z-40 right-4 flex flex-col gap-3 bottom-[max(6rem,calc(env(safe-area-inset-bottom)+5.5rem))] md:bottom-6"><NutritionDailyAiChat /><button onClick={() => photoInputRef.current?.click()} aria-label="Analyser un repas par photo" className="size-14 rounded-full grid place-items-center text-white bg-gradient-to-br from-fuchsia-500/70 to-purple-600/70 shadow-[var(--shadow-glow)] hover:scale-105 active:scale-95 transition">{busy ? <Loader2 className="size-6 animate-spin" /> : <Camera className="size-6" />}</button><button onClick={() => setScanOpen(true)} aria-label="Scanner un code-barres" className="size-14 rounded-full grid place-items-center text-white bg-gradient-to-br from-emerald-500/70 to-teal-600/70 shadow-[var(--shadow-glow)] hover:scale-105 active:scale-95 transition"><ScanBarcode className="size-6" /></button><input ref={photoInputRef} type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={handlePhoto} className="hidden" /></div>}
    {scanOpen && <div className="fixed inset-0 z-50 bg-black/80 grid place-items-center p-4"><div className="w-full max-w-md rounded-2xl bg-card overflow-hidden"><BarcodeScanner onDetected={handleBarcode} onClose={() => setScanOpen(false)} /></div></div>}
    <Dialog open={!!pending} onOpenChange={(v) => !v && setPending(null)}>
      {pending && (
        <DialogContent className="grid h-[92dvh] max-h-[56rem] min-h-0 w-[min(96vw,48rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0">
          <DialogHeader className="min-w-0 border-b border-border/60 px-5 py-4 pr-12">
            <DialogTitle className="flex items-center gap-2">
              {pending.kind === "barcode" ? <ScanBarcode className="size-4" /> : <Camera className="size-4" />}
              {pending.kind === "barcode" ? pending.product.name : pending.result.dish_name}
            </DialogTitle>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
            <div className="space-y-3">
              {pending.kind === "photo" && <img src={pending.photo} alt="Photo du repas à analyser" className="w-full aspect-video object-cover rounded-xl" />}
              {pending.kind === "barcode" && pending.product.image_url && <img src={pending.product.image_url} alt={pending.product.name} className="size-24 rounded-xl object-cover mx-auto" />}
              {pending.kind === "barcode" ? (
                <>
                  <div className="text-xs text-muted-foreground text-center">{`Ref 100g : ${pending.product.kcal} kcal · P ${pending.product.protein_g} · G ${pending.product.carbs_g} · L ${pending.product.fat_g}`}</div>
                  <div>
                    <label className="text-[11px] text-muted-foreground">Quantité (g)</label>
                    <Input type="number" inputMode="numeric" min={1} value={pending.grams} onChange={(e) => setPending({ ...pending, grams: Math.max(0, +e.target.value || 0) })} />
                  </div>
                </>
              ) : (
                <FoodAnalysisEditor
                  items={pending.items}
                  onChange={(items) => setPending({ ...pending, items, grams: sumItems(items).grams })}
                  confidence={pending.result.confidence}
                  confidenceNote={pending.result.confidence_note || pending.result.notes}
                />
              )}
              <div>
                <label className="text-[11px] text-muted-foreground">Repas</label>
                <Select value={pending.meal} onValueChange={(v) => setPending({ ...pending, meal: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>{MEALS.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 justify-end gap-2 border-t border-border/60 bg-card/90 px-4 py-3 sm:px-5">
            <Button variant="ghost" onClick={() => setPending(null)}><X className="size-4 mr-1" />Annuler</Button>
            <Button onClick={confirmAdd} disabled={savingPending || (pending.kind === "barcode" ? !pending.grams : pending.items.length === 0)}>
              <Plus className="size-4 mr-1" />{savingPending ? "Enregistrement…" : "Ajouter"}
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  </div>;
}

function NutritionLogView() {
  const [items, setItems] = useDomainState<Record<string, Item[]>>("nutrition.items", {}); const [totals, setTotals] = useDomainState<Record<string, { kcal: number; p: number; c: number; f: number }>>("nutrition.totals", {}); const [cols] = useNutritionCols(); const goals = useUserGoals(); const goal = goals.kcal; const today = todayKey(); const list = items[today] ?? [];
  const [meal, setMeal] = useState("Petit déjeuner"); const [name, setName] = useState(""); const [ingredientsText, setIngredientsText] = useState(""); const [fields, setFields] = useState<Record<NutCol, string>>(Object.fromEntries(NUT_COLS.map((c) => [c.key, ""])) as Record<NutCol, string>); const setField = (k: NutCol, v: string) => setFields((p) => ({ ...p, [k]: v }));
  const recompute = (arr: Item[]) => arr.reduce((a, x) => ({ kcal: a.kcal + x.kcal, p: a.p + x.p, c: a.c + x.c, f: a.f + x.f }), { kcal: 0, p: 0, c: 0, f: 0 });
  const [detailMetric, setDetailMetric] = useState<NutCol | null>(null);
  const [saving, setSaving] = useState(false);
  const add = async () => {
    if (!name.trim() || (!fields.kcal && !ingredientsText.trim()) || saving) return;
    setSaving(true);
    try {
      const ingredientLines = ingredientsText.split("\n").map((line) => line.trim()).filter(Boolean);
      const readNumber = (key: NutCol): number | undefined => {
        const raw = fields[key].trim();
        if (!raw) return undefined;
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) {
          throw new Error(`Valeur invalide pour ${NUT_COLS.find((column) => column.key === key)?.label ?? key}.`);
        }
        return value;
      };
      const entered = Object.fromEntries(NUT_COLS.map((column) => [column.key, readNumber(column.key)])) as Partial<Record<NutCol, number>>;
      const coreKeys = ["kcal", "protein", "carbs", "fat"] as const;
      const optionalFields: Array<[NutCol, string]> = [
        ["sat_fat", "sat_fat"], ["sugar", "sugar"], ["fiber", "fiber"], ["salt", "salt"],
        ["sodium", "sodium"], ["iron", "iron"], ["calcium", "calcium"], ["vit_c", "vit_c"],
      ];
      let components: NutritionComponent[] = [];
      let portions: Array<{ name: string; grams: number }> = [];
      let missingIngredients: string[] = [];
      let componentConfidence: number | undefined;
      if (ingredientLines.length) {
        portions = ingredientLines.map((line) => {
          const match = line.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*g$/i);
          if (!match) throw new Error(`Format ingrédient invalide : « ${line} ». Utilise « Poulet 150 g ».`);
          const grams = Number(match[2].replace(",", "."));
          if (!Number.isFinite(grams) || grams <= 0) throw new Error(`Quantité invalide pour « ${match[1]} ».`);
          return { name: match[1].trim(), grams };
        });
        const reference = await calculateReferenceBasedNutrition(portions, supabase);
        componentConfidence = reference.confidence;
        const normalize = (value: string) => value.toLocaleLowerCase("fr-FR").normalize("NFD").replace(/\p{Diacritic}/gu, "").trim();
        const referenceByName = new Map(reference.items.map((item) => [normalize(item.name), item]));
        const resolved = await Promise.all(portions.map(async (portion) => {
          const internal = [...referenceByName.entries()].find(([name]) =>
            name === normalize(portion.name) || name.includes(normalize(portion.name)) || normalize(portion.name).includes(name),
          )?.[1];
          if (internal) {
            return enrichMissingNutrients({
              name: internal.name,
              grams: internal.grams,
              kcal: internal.kcal,
              protein_g: internal.protein_g,
              carbs_g: internal.carbs_g,
              fat_g: internal.fat_g,
              fiber_g: internal.fiber_g,
              sugar_g: internal.sugar_g,
              sodium_mg: internal.sodium_mg,
              salt_g: internal.sodium_mg * 0.0025,
              missing_nutrients: [],
            }, { treatZeroAsMissing: true });
          }
          const product = await lookupIngredientNutrition(portion.name, portion.grams);
          if (product) return product;
          missingIngredients.push(portion.name);
          return {
            name: portion.name,
            grams: portion.grams,
            kcal: 0,
            protein_g: 0,
            carbs_g: 0,
            fat_g: 0,
            fiber_g: 0,
            sugar_g: 0,
            sodium_mg: 0,
            salt_g: 0,
            missing_nutrients: ["kcal", "protein", "carbs", "fat", "fiber", "sugar", "sodium", "sat_fat", "salt", "iron", "calcium", "vit_c"],
          };
        }));
        components = resolved;
      }

      const unknownCore = components.some((component) =>
        ["kcal", "protein", "carbs", "fat"].some((key) => component.missing_nutrients?.includes(key)),
      );
      if (unknownCore && coreKeys.some((key) => entered[key] === undefined)) {
        throw new Error(`Certaines références d'ingrédients sont indisponibles. Renseigne les quatre macros totales (kcal, protéines, glucides, lipides) pour enregistrer ce plat sans inventer de valeurs.`);
      }
      const sumComponent = (field: keyof NutritionComponent) =>
        components.reduce((sum, component) => sum + Number(component[field] ?? 0), 0);
      const allOptionalKnown = (key: string) => components.every((component) => !component.missing_nutrients?.includes(key));
      const referenceTotals = components.length ? {
        kcal: sumComponent("kcal"),
        protein_g: sumComponent("protein_g"),
        carbs_g: sumComponent("carbs_g"),
        fat_g: sumComponent("fat_g"),
        fiber_g: sumComponent("fiber_g"),
        sugar_g: sumComponent("sugar_g"),
        sodium_mg: sumComponent("sodium_mg"),
        salt_g: sumComponent("salt_g"),
        sat_fat_g: sumComponent("sat_fat_g"),
        iron_mg: sumComponent("iron_mg"),
        calcium_mg: sumComponent("calcium_mg"),
        vit_c_mg: sumComponent("vit_c_mg"),
        grams: sumComponent("grams"),
      } : null;
      const missingNutrients = new Set<string>();
      for (const component of components) for (const key of component.missing_nutrients ?? []) {
        if (!["kcal", "protein", "carbs", "fat"].includes(key)) missingNutrients.add(key);
      }
      for (const [fieldKey, nutrientKey] of optionalFields) {
        if (entered[fieldKey] !== undefined) missingNutrients.delete(nutrientKey);
        else if (!components.length || !allOptionalKnown(nutrientKey)) missingNutrients.add(nutrientKey);
      }
      if (!components.length) {
        for (const key of coreKeys) {
          if (entered[key] === undefined) missingNutrients.add(key);
          else missingNutrients.delete(key);
        }
      }
      const allCoreKnown = components.length > 0 && !unknownCore && missingIngredients.length === 0;
      const meta: Record<string, unknown> | undefined = components.length ? {
        grams: referenceTotals?.grams ?? 0,
        ingredient_names: portions.map((portion) => portion.name),
        ai_components: components,
        missing_ingredients: missingIngredients,
        missing_nutrients: [...missingNutrients],
        component_source: components.some((component) => component.nutrient_source === "openfoodfacts")
          ? "nutrition_reference+openfoodfacts"
          : "nutrition_reference",
        component_confidence: componentConfidence,
      } : missingNutrients.size ? { missing_nutrients: [...missingNutrients] } : undefined;
      if (missingIngredients.length) {
        toast.warning(`Références fiables trouvées pour ${components.length}/${portions.length} ingrédients. Les ingrédients non identifiés restent signalés.`);
      }

      const saved = await addNutritionItem({
        name: name.trim(), meal,
        kcal: entered.kcal ?? (allCoreKnown ? referenceTotals?.kcal : undefined) ?? 0,
        p: entered.protein ?? (allCoreKnown ? referenceTotals?.protein_g : undefined) ?? 0,
        c: entered.carbs ?? (allCoreKnown ? referenceTotals?.carbs_g : undefined) ?? 0,
        f: entered.fat ?? (allCoreKnown ? referenceTotals?.fat_g : undefined) ?? 0,
        sat: entered.sat_fat ?? (allOptionalKnown("sat_fat") ? referenceTotals?.sat_fat_g : undefined),
        sugar: entered.sugar ?? (allOptionalKnown("sugar") ? referenceTotals?.sugar_g : undefined),
        fiber: entered.fiber ?? (allOptionalKnown("fiber") ? referenceTotals?.fiber_g : undefined),
        salt: entered.salt ?? (allOptionalKnown("salt") ? referenceTotals?.salt_g : undefined),
        sodium: entered.sodium ?? (allOptionalKnown("sodium") ? referenceTotals?.sodium_mg : undefined),
        iron: entered.iron ?? (allOptionalKnown("iron") ? referenceTotals?.iron_mg : undefined),
        calcium: entered.calcium ?? (allOptionalKnown("calcium") ? referenceTotals?.calcium_mg : undefined),
        vitC: entered.vit_c ?? (allOptionalKnown("vit_c") ? referenceTotals?.vit_c_mg : undefined),
        meta,
      }, undefined, "manual");
      if (saved) {
        setName(""); setIngredientsText("");
        setFields(Object.fromEntries(NUT_COLS.map((c) => [c.key, ""])) as Record<NutCol, string>);
        if (isNutritionDeviceSyncEnabled()) toast.success("Plat enregistré ; synchronisation entre appareils en cours.");
        else toast.info("Plat enregistré sur cet appareil. Active « Fonctionnel — Synchronisation » dans les consentements pour le retrouver sur tes autres appareils.");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Enregistrement impossible ; la modification n’a pas été validée.");
    } finally { setSaving(false); }
  };
  const remove = (id: string) => {
    const expectedUserId = currentNutritionAccountId();
    void (async () => {
      try {
        // The delete helper persists an account-scoped tombstone first. It
        // remains usable offline and queues the exact UUID for later sync.
        if (expectedUserId) {
          await deletePersistedNutritionItem(id, expectedUserId);
        }
        if (currentNutritionAccountId() !== expectedUserId) return;
        const next = {
          ...items,
          [today]: (items[today] ?? []).filter((item) => item.id !== id),
        };
        setItems(next);
        setTotals({ ...totals, [today]: recompute(next[today]) });
      } catch (error) {
        if (currentNutritionAccountId() === expectedUserId) {
          toast.error(error instanceof Error ? error.message : "Suppression du repas impossible ; il a été conservé.");
        }
      }
    })();
  };
  const t = totals[today] ?? { kcal: 0, p: 0, c: 0, f: 0 };
  const meals = ["Petit déjeuner", "Déjeuner", "Goûter", "Dîner"];
  const activeCols: NutCol[] = cols.includes("kcal") ? cols : ["kcal", ...cols];
  const sumCol = (arr: Item[], k: NutCol) => arr.reduce((sum, item) => sum + (Number(item[COL_FIELD[k]] as number | undefined) || 0), 0);
  const sumColLabel = (arr: Item[], k: NutCol) => {
    const missingKey = MISSING_FIELD[k];
    if (missingKey && arr.some((item) => Array.isArray(item.meta?.missing_nutrients) && (item.meta?.missing_nutrients as string[]).includes(missingKey))) return "—";
    return String(Math.round(sumCol(arr, k)));
  };
  const metricLabel = detailMetric ? NUT_COLS.find((column) => column.key === detailMetric)?.label ?? "Détail nutritionnel" : "Détail nutritionnel";
  const itemValue = (item: Item, key: NutCol) => {
    const missing = Array.isArray(item.meta?.missing_nutrients) ? item.meta.missing_nutrients as string[] : [];
    const missingKey = MISSING_FIELD[key];
    return formatNutrient(item[COL_FIELD[key]], Boolean(missingKey && missing.includes(missingKey)));
  };
  const componentValue = (component: NutritionComponent, key: NutCol) => { const missingKey = MISSING_FIELD[key]; return formatNutrient(component[COMPONENT_FIELD[key]], Boolean(missingKey && component.missing_nutrients?.includes(missingKey))); };
  return <div>
    <div className="grid grid-cols-2 xl:grid-cols-4 gap-3 mb-4">
      <button type="button" className="text-left" onClick={() => setDetailMetric("kcal")} aria-label="Détail des calories"><StatCard label="Calories" value={t.kcal} unit={`/ ${goal}`} icon={<Apple className="size-4" />} delta={((t.kcal - goal) / goal) * 100} /></button>
      <button type="button" className="text-left" onClick={() => setDetailMetric("protein")} aria-label="Détail des protéines"><StatCard label="Protéines" value={t.p.toFixed(0)} unit="g" /></button>
      <button type="button" className="text-left" onClick={() => setDetailMetric("carbs")} aria-label="Détail des glucides"><StatCard label="Glucides" value={t.c.toFixed(0)} unit="g" /></button>
      <button type="button" className="text-left" onClick={() => setDetailMetric("fat")} aria-label="Détail des lipides"><StatCard label="Lipides" value={t.f.toFixed(0)} unit="g" /></button>
    </div><motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="rounded-2xl glass-card p-4 mb-4"><div className="grid md:grid-cols-3 gap-2 mb-2"><Input placeholder="Nom du plat" value={name} onChange={(e) => setName(e.target.value)} className="md:col-span-2" /><Select value={meal} onValueChange={setMeal}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{meals.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select></div><Textarea placeholder="Ingrédients facultatifs, un par ligne : Poulet 150 g&#10;Riz 120 g" value={ingredientsText} onChange={(e) => setIngredientsText(e.target.value)} rows={3} className="mb-2" /><div className="grid grid-cols-2 md:grid-cols-4 gap-2">{activeCols.map((k) => { const meta = NUT_COLS.find((c) => c.key === k)!; return <Input key={k} placeholder={`${meta.label} (${meta.unit})`} type="number" value={fields[k]} onChange={(e) => setField(k, e.target.value)} />; })}</div><div className="flex justify-between items-center mt-3 flex-wrap gap-2"><div className="text-xs text-muted-foreground">Objectif : {goal} kcal · {activeCols.length} colonnes</div><Button onClick={add} disabled={saving || (!name.trim()) || (!fields.kcal && !ingredientsText.trim())} className="rounded-xl"><Plus className="size-4 mr-1" />{saving ? "Enregistrement…" : "Ajouter le plat"}</Button></div></motion.div><div className="space-y-3 pb-24 md:pb-4">
      {meals.map((mealName) => {
        const mealItems = list.filter((item) => item.meal === mealName);
        if (!mealItems.length) return null;
        return <div key={mealName} className="rounded-2xl glass-card overflow-hidden">
          <div className="px-4 py-3 border-b border-border flex justify-between items-center bg-muted/30 flex-wrap gap-2">
            <div className="font-medium">{mealName}</div>
            <div className="text-xs text-muted-foreground flex flex-wrap gap-3">
              {activeCols.map((key) => { const column = NUT_COLS.find((entry) => entry.key === key)!; return <span key={key}>{sumColLabel(mealItems, key)} {column.unit}</span>; })}
            </div>
          </div>
          <ul className="divide-y divide-border">
            {mealItems.map((item) => {
              const components = readNutritionComponents(item);
              const ingredientNames = Array.isArray(item.meta?.ingredient_names) ? (item.meta.ingredient_names as unknown[]).filter((value): value is string => typeof value === "string") : [];
              const missingIngredients = Array.isArray(item.meta?.missing_ingredients) ? (item.meta.missing_ingredients as unknown[]).filter((value): value is string => typeof value === "string") : [];
              const offIngredients = typeof item.meta?.off_ingredients === "string" ? item.meta.off_ingredients : "";
              const hasDetails = components.length > 0 || ingredientNames.length > 0 || Boolean(offIngredients);
              return <li key={item.id} className="px-4 py-3 group">
                <div className="flex justify-between items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium truncate">{item.name}</div>
                    <div className="text-xs text-muted-foreground truncate">
                      {activeCols.filter((key) => key !== "kcal").map((key) => { const column = NUT_COLS.find((entry) => entry.key === key)!; return column.label.split(" ")[0] + " " + itemValue(item, key) + column.unit; }).join(" · ")}
                    </div>
                    {hasDetails && <details className="mt-2 text-xs">
                      <summary className="cursor-pointer select-none text-primary font-medium">Composition et ingrédients {components.length ? "(" + components.length + ")" : ""}</summary>
                      {components.length > 0 ? <div className="mt-2 overflow-x-auto">
                        <table className="w-full min-w-[34rem] text-left">
                          <thead><tr className="text-muted-foreground">{["Ingrédient", "Grammes", ...activeCols.map((key) => NUT_COLS.find((entry) => entry.key === key)?.label ?? key)].map((label) => <th key={label} className="px-2 py-1 font-medium">{label}</th>)}</tr></thead>
                          <tbody>{components.map((component, index) => <tr key={component.name + index} className="border-t border-border/50">
                            <td className="px-2 py-1.5 font-medium">{component.name}</td><td className="px-2 py-1.5">{formatNutrient(component.grams)} g</td>
                            {activeCols.map((key) => <td key={key} className="px-2 py-1.5">{componentValue(component, key)}</td>)}
                          </tr>)}</tbody>
                        </table>
                      </div> : ingredientNames.length > 0 ? <ul className="mt-2 list-disc pl-5">{ingredientNames.map((name, index) => <li key={name + index}>{name}</li>)}</ul> : <p className="mt-2 text-muted-foreground">{offIngredients}</p>}
                      {missingIngredients.length > 0 && <p className="mt-2 text-amber-600">Référence nutritionnelle manquante : {missingIngredients.join(", ")}.</p>}
                      {Array.isArray(item.meta?.missing_nutrients) && (item.meta.missing_nutrients as unknown[]).length > 0 && <p className="mt-1 text-muted-foreground">Nutriments non disponibles : {(item.meta.missing_nutrients as string[]).join(", ")}. Ils ne sont pas assimilés à zéro.</p>}
                    </details>}
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="text-sm font-medium">{item.kcal} kcal</span>
                    <button onClick={() => remove(item.id)} aria-label={`Supprimer ${item.name}`} className="text-muted-foreground hover:text-destructive opacity-60 group-hover:opacity-100 transition"><Trash2 className="size-4" /></button>
                  </div>
                </div>
              </li>;
            })}
          </ul>
        </div>;
      })}
      {list.length === 0 && <div className="text-center py-10 text-muted-foreground text-sm">Aucun aliment aujourd'hui. Ajoute un repas ou scanne un code-barres.</div>}
    </div>
    <Dialog open={detailMetric !== null} onOpenChange={(open) => { if (!open) setDetailMetric(null); }}>
      <DialogContent className="max-w-5xl max-h-[85dvh] overflow-hidden flex flex-col">
        <DialogHeader><DialogTitle>Détail — {metricLabel}</DialogTitle><DialogDescription>Tous les champs nutritionnels sélectionnés dans tes paramètres sont affichés, y compris les détails par ingrédient lorsqu’ils sont disponibles.</DialogDescription></DialogHeader>
        <div className="min-h-0 overflow-auto">
          <table className="w-full min-w-[42rem] text-left text-xs">
            <thead className="sticky top-0 bg-card"><tr><th className="px-2 py-2">Plat / ingrédient</th><th className="px-2 py-2">Quantité</th>{activeCols.map((key) => <th key={key} className="px-2 py-2">{NUT_COLS.find((entry) => entry.key === key)?.label}</th>)}</tr></thead>
            <tbody>{list.map((item) => {
              const components = readNutritionComponents(item);
              const missing = Array.isArray(item.meta?.missing_nutrients) ? item.meta.missing_nutrients as string[] : [];
              const grams = typeof item.meta?.grams === "number" ? item.meta.grams : null;
              return <Fragment key={item.id}>
                <tr className="border-t border-border font-semibold"><td className="px-2 py-2">{item.name}</td><td className="px-2 py-2">{grams === null ? "—" : formatNutrient(grams) + " g"}</td>{activeCols.map((key) => <td key={key} className="px-2 py-2">{itemValue(item, key)}</td>)}</tr>
                {components.map((component, index) => <tr key={item.id + "-component-" + index} className="border-t border-border/40 text-muted-foreground"><td className="px-2 py-1.5 pl-6">{component.name}</td><td className="px-2 py-1.5">{formatNutrient(component.grams)} g</td>{activeCols.map((key) => <td key={key} className="px-2 py-1.5">{componentValue(component, key)}</td>)}</tr>)}
                {missing.length > 0 && <tr><td colSpan={2 + activeCols.length} className="px-2 py-1 text-amber-600">Données indisponibles : {missing.join(", ")}</td></tr>}
              </Fragment>;
            })}</tbody>
          </table>
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}
