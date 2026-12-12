import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, useRef, useEffect } from "react";
import { motion } from "framer-motion";
import { Camera, ScanLine, Sparkles, Loader2, Check, Plus, AlertTriangle, Search } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { PageHeader } from "@/components/Stat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BarcodeScanner } from "@/components/BarcodeScanner";
import { fetchProductByBarcode, searchProductsByName, computeHealthScore, computeScore100, type OFFProduct } from "@/lib/openfoodfacts";
import { checkRecallByBarcode, type RecallInfo } from "@/lib/rappel-conso";
import { analyzeFoodPhoto } from "@/lib/nutrition-ai.functions";
import { sumItems, type FoodAnalysis, type FoodItem } from "@/lib/nutrition-ai.shared";
import { FoodAnalysisEditor } from "@/components/FoodAnalysisEditor";
import { useAuth } from "@/hooks/use-auth";
import { useNutritionCols, NUT_COLS, type NutCol } from "@/hooks/use-nutrition-cols";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { isLegalCategoryAllowed } from "@/lib/legal";
import { MAX_NUTRITION_PHOTO_BYTES, preparePhotoForAi } from "@/lib/nutrition-photo";
import { generateLocalFoodVision, isLocalAiEnabled } from "@/lib/local-ai";

const SHORT: Record<NutCol, string> = {
  kcal: "kcal", protein: "P", carbs: "G", fat: "L", sat_fat: "Sat", sugar: "Suc",
  fiber: "Fib", salt: "Sel", sodium: "Na", iron: "Fe", calcium: "Ca", vit_c: "VitC",
};

function offValue(p: OFFProduct, c: NutCol): number {
  switch (c) {
    case "kcal": return p.kcal;
    case "protein": return p.protein_g;
    case "carbs": return p.carbs_g;
    case "fat": return p.fat_g;
    case "sat_fat": return p.sat_fat_g;
    case "sugar": return p.sugar_g;
    case "fiber": return p.fiber_g;
    case "salt": return p.salt_g;
    case "sodium": return p.sodium_mg;
    case "iron": return p.iron_mg;
    case "calcium": return p.calcium_mg;
    case "vit_c": return p.vit_c_mg;
  }
}

function NutGrid({ cols, factor, getter }: { cols: NutCol[]; factor: number; getter: (c: NutCol) => number }) {
  const visible = cols.length ? cols : (["kcal", "protein", "carbs", "fat"] as NutCol[]);
  const gridCols = visible.length === 1 ? "grid-cols-1" : visible.length === 2 ? "grid-cols-2" : visible.length === 3 ? "grid-cols-3" : "grid-cols-4";
  return (
    <div className={`grid ${gridCols} gap-px bg-border`}>
      {visible.map((c) => {
        const meta = NUT_COLS.find((x) => x.key === c)!;
        const v = getter(c) * factor;
        const display = c === "kcal" ? Math.round(v).toString() : v.toFixed(1) + meta.unit;
        return (
          <div key={c} className="bg-card px-3 py-2.5 text-center">
            <div className="text-[10px] text-muted-foreground uppercase tracking-wider">{SHORT[c]}</div>
            <div className="text-sm font-semibold">{display}</div>
          </div>
        );
      })}
    </div>
  );
}

export const Route = createFileRoute("/scan")({
  head: () => ({ meta: [{ title: "IA Nutrition — Pace" }, { name: "description", content: "Scan code-barres et analyse photo IA de vos repas." }] }),
  validateSearch: (s: Record<string, unknown>): { open?: "barcode" | "photo" } => {
    const v = s.open;
    return v === "barcode" || v === "photo" ? { open: v } : {};
  },
  component: ScanPage,
});

type AnalysisResult = FoodAnalysis;

const scoreColors = {
  green: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  orange: "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
  red: "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
};

function ScanPage() {
  const { user } = useAuth();
  const analyzePhoto = useServerFn(analyzeFoodPhoto);
  const navigate = useNavigate();
  const search = Route.useSearch();
  const [scanning, setScanning] = useState(false);
  const [product, setProduct] = useState<OFFProduct | null>(null);
  const [scoreInfo, setScoreInfo] = useState<ReturnType<typeof computeHealthScore> | null>(null);
  const [score100, setScore100] = useState<number | null>(null);
  const [recalls, setRecalls] = useState<RecallInfo[]>([]);
  const [meal, setMeal] = useState("Déjeuner");
  const [productGrams, setProductGrams] = useState(100);
  const [photo, setPhoto] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<AnalysisResult | null>(null);
  const [aiItems, setAiItems] = useState<FoodItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [productQuery, setProductQuery] = useState("");
  const [searchResults, setSearchResults] = useState<OFFProduct[]>([]);
  const [searchCount, setSearchCount] = useState(0);
  const [searchCountExact, setSearchCountExact] = useState(true);
  const [searchPage, setSearchPage] = useState(1);
  const [searchPageCount, setSearchPageCount] = useState(0);
  const [searchBusy, setSearchBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [nutCols] = useNutritionCols();

  useEffect(() => {
    if (!photo || !photo.startsWith("blob:")) return;
    return () => URL.revokeObjectURL(photo);
  }, [photo]);

  useEffect(() => {
    if (!user) return;
    if (search.open === "barcode") {
      setScanning(true);
      navigate({ to: "/scan", search: {}, replace: true });
    } else if (search.open === "photo") {
      fileRef.current?.click();
      navigate({ to: "/scan", search: {}, replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.open, user]);

  if (!user) {
    return (
      <div className="text-center py-12">
        <p className="text-muted-foreground mb-4">Connectez-vous pour scanner et analyser vos repas.</p>
        <Button onClick={() => navigate({ to: "/login", search: { next: "/" } })}>Se connecter</Button>
      </div>
    );
  }

  const handleProductSearch = async (page = 1) => {
    const term = productQuery.trim();
    if (term.length < 2 || searchBusy) return;
    setSearchBusy(true);
    try {
      const result = await searchProductsByName(term, 24, page);
      setSearchResults(result.products);
      setSearchCount(result.count);
      setSearchCountExact(result.countExact);
      setSearchPage(page);
      setSearchPageCount(result.pageCount);
      if (!result.products.length && page === 1) toast.info("Aucun produit trouvé. Essaie une autre formulation ou scanne le code-barres.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Recherche de produits impossible.");
    } finally {
      setSearchBusy(false);
    }
  };

  const selectSearchResult = (selected: OFFProduct) => {
    setProduct(selected);
    setScoreInfo(computeHealthScore(selected));
    setScore100(computeScore100(selected));
    setProductGrams(100);
    setAiResult(null);
    setAiItems([]);
    setPhoto(null);
    setSearchResults([]);
    checkRecallByBarcode(selected.barcode).then(setRecalls).catch(() => setRecalls([]));
  };

  const handleBarcode = async (code: string) => {
    setScanning(false);
    setBusy(true);
    try {
      const p = await fetchProductByBarcode(code);
      if (!p) { toast.error("Produit introuvable dans OpenFoodFacts"); return; }
      const info = computeHealthScore(p);
      const s100 = computeScore100(p);
      setProduct(p);
      setScoreInfo(info);
      setScore100(s100);
      setProductGrams(100);
      setAiResult(null);
      setPhoto(null);
      checkRecallByBarcode(code).then(setRecalls).catch(() => setRecalls([]));
      await supabase.from("food_scans").insert({
        user_id: user.id,
        kind: "barcode",
        barcode: code,
        product_name: p.name,
        brand: p.brand,
        kcal: p.kcal, protein_g: p.protein_g, carbs_g: p.carbs_g, fat_g: p.fat_g,
        fiber_g: p.fiber_g, sugar_g: p.sugar_g, salt_g: p.salt_g, sodium_mg: p.sodium_mg,
        nutri_score: p.nutri_score, nova_group: p.nova_group,
        health_score: info.score, warnings: info.warnings,
        ingredients: p.ingredients, image_url: p.image_url,
        raw: JSON.parse(JSON.stringify(p)),
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erreur scan");
    } finally {
      setBusy(false);
    }
  };

  const handlePhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!isLegalCategoryAllowed("ai_processing")) { toast.error("Consentement Analyse IA requis."); return; }
    if (file.size > MAX_NUTRITION_PHOTO_BYTES) { toast.error("Image trop lourde (max 25 Mo)"); return; }

    setBusy(true);
    let previewUrl: string | null = null;
    let storagePath: string | null = null;
    let keepPreview = false;
    setAiResult(null);
    setAiItems([]);
    setPhoto(null);
    setProduct(null);
    setScoreInfo(null);
    try {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) throw new Error("Session utilisateur indisponible.");

      const analysisFile = await preparePhotoForAi(file);
      previewUrl = URL.createObjectURL(analysisFile);

      let res: Awaited<ReturnType<typeof analyzePhoto>>;
      if (isLocalAiEnabled()) {
        // The image never leaves this device: Qwen vision runs through the
        // local Ollama server, then only its structured nutrition result is
        // sent to the authenticated Pace function for reference calibration.
        const vision = await generateLocalFoodVision(analysisFile);
        res = await analyzePhoto({ data: { vision } });
      } else {
        const contentType = analysisFile.type;
        const extension = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
        storagePath = authData.user.id + "/" + crypto.randomUUID() + "." + extension;
        const { error: uploadError } = await supabase.storage.from("nutrition-ai").upload(storagePath, analysisFile, {
          contentType,
          upsert: false,
        });
        if (uploadError) throw new Error("Envoi de la photo impossible : " + uploadError.message);
        res = await analyzePhoto({ data: { storagePath } });
      }
      // Keep the path until the browser has received the result so it can also
      // remove the user-owned temporary upload without delaying the analysis response.
      if (res.error || !res.result) throw new Error(res.error ?? "Analyse échouée");

      const result = res.result as AnalysisResult;
      setAiResult(result);
      setAiItems(result.items);
      setPhoto(previewUrl);
      keepPreview = true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erreur IA");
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
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const addProductToLog = async () => {
    if (!product || !scoreInfo) return;
    const f = (productGrams || 0) / 100;
    const { error } = await supabase.from("food_log").insert({
      user_id: user.id,
      meal,
      name: `${product.name}${product.brand ? ` · ${product.brand}` : ""} (${productGrams}g)`,
      kcal: +(product.kcal * f).toFixed(1),
      protein_g: +(product.protein_g * f).toFixed(1),
      carbs_g: +(product.carbs_g * f).toFixed(1),
      fat_g: +(product.fat_g * f).toFixed(1),
      fiber_g: +(product.fiber_g * f).toFixed(1),
      sugar_g: +(product.sugar_g * f).toFixed(1),
      sodium_mg: +(product.sodium_mg * f).toFixed(1),
      source: "barcode", health_score: scoreInfo.score,
      meta: { grams: productGrams },
    });
    if (error) toast.error(error.message);
    else { setProduct(null); setScoreInfo(null); }
  };

  const addAiToLog = async () => {
    if (!aiResult || aiItems.length === 0) return;
    const t = sumItems(aiItems);
    const { error } = await supabase.from("food_log").insert({
      user_id: user.id,
      meal,
      name: `${aiResult.dish_name} (${Math.round(t.grams)}g)`,
      kcal: +t.kcal.toFixed(1),
      protein_g: +t.protein_g.toFixed(1),
      carbs_g: +t.carbs_g.toFixed(1),
      fat_g: +t.fat_g.toFixed(1),
      fiber_g: +t.fiber_g.toFixed(1),
      sugar_g: +t.sugar_g.toFixed(1),
      sodium_mg: +t.sodium_mg.toFixed(1),
      source: "photo", health_score: aiResult.health_score,
      meta: { quality: aiResult.quality, confidence: aiResult.confidence, items: aiItems, grams: Math.round(t.grams) },
    });
    if (error) toast.error(error.message);
    else { setAiResult(null); setAiItems([]); setPhoto(null); }
  };

  return (
    <div>
      <PageHeader title="IA Nutrition" subtitle="Scan code-barres + analyse photo intelligente." />
      <div className="grid sm:grid-cols-2 gap-3 mb-6">
        <motion.button whileHover={{ scale: 1.01 }} whileTap={{ scale: 0.99 }} onClick={() => setScanning(true)} className="rounded-2xl glass-card p-5 text-left hover:shadow-[var(--shadow-card)] transition group">
          <div className="size-11 rounded-xl stat-grad grid place-items-center text-primary-foreground mb-3 shadow-[var(--shadow-glow)]"><ScanLine className="size-5" /></div>
          <h2 className="font-display text-lg font-semibold">Scanner code-barres</h2>
          <div className="text-xs text-muted-foreground mt-1">Catalogue mondial Open Food Facts · recherche instantanée</div>
        </motion.button>
        <motion.button whileHover={{ scale: 1.01 }} whileTap={{ scale: 0.99 }} onClick={() => fileRef.current?.click()} className="rounded-2xl glass-card p-5 text-left hover:shadow-[var(--shadow-card)] transition">
          <div className="size-11 rounded-xl bg-gradient-to-br from-fuchsia-500 to-purple-600 grid place-items-center text-white mb-3 shadow-[var(--shadow-glow)]"><Camera className="size-5" /></div>
          <h2 className="font-display text-lg font-semibold">Photo IA</h2>
          <div className="text-xs text-muted-foreground mt-1">Analyse vision · macros estimées</div>
          
        </motion.button>
        <input ref={fileRef} type="file" accept="image/*" capture="environment" onChange={handlePhoto} className="hidden" />
      </div>
      <div className="rounded-2xl glass-card p-4 mb-5 space-y-3">
        <div className="flex items-center gap-2">
          <Search className="size-4 text-primary" />
          <div className="font-medium text-sm">Rechercher dans le catalogue alimentaire</div>
          <span className="ml-auto text-[10px] text-muted-foreground">Open Food Facts</span>
        </div>
        <div className="flex gap-2">
          <Input
            value={productQuery}
            onChange={(event) => setProductQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void handleProductSearch(); } }}
            placeholder="Ex. skyr nature, céréales, pâtes..."
            aria-label="Rechercher un produit alimentaire"
          />
          <Button type="button" onClick={() => void handleProductSearch()} disabled={searchBusy || productQuery.trim().length < 2}>
            {searchBusy ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}
            <span className="ml-1 hidden sm:inline">Rechercher</span>
          </Button>
        </div>
        {searchResults.length > 0 && <div className="space-y-2">
          <div className="text-[11px] text-muted-foreground">{searchResults.length} résultats affichés · {searchCountExact ? "" : "au moins "}{searchCount.toLocaleString("fr-FR")} produits correspondent à cette recherche</div>
          <div className="max-h-80 overflow-y-auto space-y-2 pr-1">
            {searchResults.map((item) => <button
              type="button"
              key={item.barcode}
              onClick={() => selectSearchResult(item)}
              className="w-full flex items-center gap-3 rounded-xl border border-border/70 p-2.5 text-left hover:bg-muted/40 transition"
            >
              {item.image_url ? <img src={item.image_url} alt="" className="size-12 rounded-lg object-cover bg-muted shrink-0" loading="lazy" /> : <div className="size-12 rounded-lg bg-muted shrink-0 grid place-items-center"><ScanLine className="size-4 opacity-40" /></div>}
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium truncate">{item.name}</span>
                <span className="block text-[11px] text-muted-foreground truncate">{item.brand || "Marque non renseignée"} · {item.barcode}</span>
                <span className="block text-[10px] text-muted-foreground">{Math.round(item.kcal)} kcal · P {item.protein_g.toFixed(1)} g · G {item.carbs_g.toFixed(1)} g · L {item.fat_g.toFixed(1)} g / 100 g</span>
              </span>
              <Plus className="size-4 text-primary shrink-0" />
            </button>)}
          </div>
          {searchPageCount > 1 && <div className="flex items-center justify-between gap-2 pt-2">
            <Button type="button" size="sm" variant="outline" disabled={searchBusy || searchPage <= 1} onClick={() => void handleProductSearch(searchPage - 1)}>Précédent</Button>
            <span className="text-[11px] text-muted-foreground">Page {searchPage} / {searchPageCount}</span>
            <Button type="button" size="sm" variant="outline" disabled={searchBusy || searchPage >= searchPageCount} onClick={() => void handleProductSearch(searchPage + 1)}>Suivant</Button>
          </div>}
        </div>}
      </div>
      <div className="flex items-center gap-3 mb-4">
        <span className="text-sm text-muted-foreground">Ajouter au repas :</span>
        <Select value={meal} onValueChange={setMeal}><SelectTrigger className="w-44 h-9 rounded-xl"><SelectValue /></SelectTrigger><SelectContent>{["Petit déjeuner", "Déjeuner", "Goûter", "Dîner", "Collation"].map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select>
      </div>
      {busy && <div className="rounded-2xl glass-card p-8 text-center mb-4"><Loader2 className="size-6 animate-spin mx-auto text-primary" /><p className="text-sm text-muted-foreground mt-3">Analyse en cours…</p></div>}
      {product && scoreInfo && !busy && <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="rounded-2xl glass-card overflow-hidden mb-4">
        <div className="flex gap-4 p-5">{product.image_url && <img src={product.image_url} alt={product.name} className="size-20 rounded-xl object-cover" />}<div className="flex-1 min-w-0"><div className="flex items-start justify-between gap-3"><div className="min-w-0"><h2 className="font-display text-lg font-semibold truncate">{product.name}</h2><div className="text-xs text-muted-foreground">{product.brand || "—"}</div></div><div className="flex flex-col items-end gap-1"><div className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${scoreColors[scoreInfo.score]}`}>{scoreInfo.score === "green" ? "Sain" : scoreInfo.score === "orange" ? "Moyen" : "À éviter"}</div>{score100 !== null && <div className={`text-xs font-display font-semibold ${score100 >= 70 ? "text-emerald-600" : score100 >= 40 ? "text-amber-600" : "text-rose-600"}`}>{score100}<span className="text-muted-foreground font-normal">/100</span></div>}</div></div><div className="flex flex-wrap gap-2 mt-2">{product.nutri_score && <span className="text-[10px] px-2 py-0.5 rounded-full bg-muted">Nutri-Score {product.nutri_score}</span>}{product.nova_group && <span className="text-[10px] px-2 py-0.5 rounded-full bg-muted">NOVA {product.nova_group}</span>}<span className="text-[10px] px-2 py-0.5 rounded-full bg-muted">{product.additives.length} additif{product.additives.length === 1 ? "" : "s"}</span></div>{product.additives.length > 0 && <div className="text-[10px] text-muted-foreground mt-1.5 line-clamp-2">{product.additives.slice(0, 8).map((a) => a.toUpperCase()).join(" · ")}</div>}</div></div>
        <NutGrid cols={nutCols} factor={(productGrams || 0) / 100} getter={(c) => offValue(product, c)} />
        <div className="px-5 py-3 border-t border-border flex items-center gap-3"><label className="text-xs text-muted-foreground shrink-0">Quantité consommée</label><Input type="number" inputMode="numeric" min={1} value={productGrams} onChange={(e) => setProductGrams(Math.max(0, Number(e.target.value) || 0))} className="h-9 w-24 rounded-xl" /><span className="text-xs text-muted-foreground">g</span></div>
        {recalls.length > 0 && <div className="px-5 py-3 bg-rose-500/10 border-t border-rose-500/30 flex gap-2 items-start"><AlertTriangle className="size-4 text-rose-600 shrink-0 mt-0.5" /><div className="text-xs"><div className="font-semibold text-rose-700 dark:text-rose-300">Rappel produit en cours</div><div className="text-muted-foreground">{recalls[0].reason}{recalls[0].risk ? ` — ${recalls[0].risk}` : ""}</div>{recalls[0].url && <a href={recalls[0].url} target="_blank" rel="noreferrer" className="underline text-rose-600">Fiche officielle</a>}</div></div>}
        {scoreInfo.warnings.length > 0 && <div className="px-5 py-3 bg-amber-500/5 border-t border-border flex gap-2 items-start"><AlertTriangle className="size-4 text-amber-500 shrink-0 mt-0.5" /><div className="text-xs text-muted-foreground">{scoreInfo.warnings.join(" · ")}</div></div>}
        <div className="p-4 border-t border-border flex gap-2"><Button onClick={addProductToLog} disabled={!productGrams} className="flex-1 rounded-xl"><Plus className="size-4 mr-1" />Ajouter à {meal}</Button><Button variant="ghost" onClick={() => { setProduct(null); setScoreInfo(null); setScore100(null); setRecalls([]); }}>Annuler</Button></div>
        <div className="px-5 py-2 text-[10px] text-muted-foreground border-t border-border">Macros recalculées pour {productGrams}g (référence 100g)</div>
      </motion.div>}
      {aiResult && photo && !busy && <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="rounded-2xl glass-card overflow-hidden mb-4">
        <div className="flex gap-4 p-5"><img src={photo} alt="Photo du repas scanné" className="size-20 rounded-xl object-cover" /><div className="flex-1 min-w-0"><div className="flex items-center gap-1.5"><Sparkles className="size-3.5 text-primary" /><span className="text-[10px] uppercase tracking-wider text-primary font-medium">Analyse IA</span></div><h2 className="font-display text-lg font-semibold truncate mt-1">{aiResult.dish_name}</h2><div className="text-xs text-muted-foreground mt-1">Confiance : {Math.round(aiResult.confidence * 100)}% · Qualité : {aiResult.quality}</div></div></div>
        <FoodAnalysisEditor items={aiItems} onChange={setAiItems} confidence={aiResult.confidence} />
        <div className="p-4 border-t border-border flex gap-2"><Button onClick={addAiToLog} className="flex-1 rounded-xl"><Check className="size-4 mr-1" />Ajouter à {meal}</Button><Button variant="ghost" onClick={() => { setAiResult(null); setAiItems([]); setPhoto(null); }}>Annuler</Button></div>
      </motion.div>}
    </div>
  );
}
