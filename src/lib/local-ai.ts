import { extractJson, foodAnalysisSchema, PHOTO_INSTRUCTIONS, type FoodAnalysis } from "@/lib/nutrition-ai.shared";
import { z } from "zod";

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_MODEL = "qwen3.5:9b";
const READY_KEY = "pace.local-ai.ready.v3";
const LOCAL_ENABLED_KEYS = {
  coach: "pace.ai.local.enabled",
  build: "pace.ai.local.build.enabled",
} as const;
const OLLAMA_URL_KEY = "pace.ai.local.ollama_url";
const OLLAMA_MODEL_KEY = "pace.ai.local.ollama_model";
const TEXT_TIMEOUT_MS = 180_000;
const VISION_TIMEOUT_MS = 240_000;

export type LocalAiMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};
export type LocalAiProfile = "standard" | "cloud";
export type LocalAiSettings = { baseUrl: string; model: string };
type OllamaTag = { name?: string; model?: string; size?: number };
type OllamaChatResponse = { message?: { content?: string }; error?: string; done?: boolean };
type OllamaMessage = { role: string; content: string; images?: string[] };

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((part) => part < 0 || part > 255)) return false;
  const [first, second] = octets;
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function isPrivateIpv6(hostname: string): boolean {
  const address = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // RFC 4193 Unique Local Addresses (fc00::/7); public IPv6 is rejected.
  return /^f[cd][0-9a-f]{2}:/i.test(address);
}

function safeLocalUrl(value: string): string {
  const url = new URL(value.trim());
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  const privateNetwork = isPrivateIpv4(hostname) || isPrivateIpv6(hostname);
  if (!(loopback || privateNetwork) || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("Adresse refusée : Ollama doit être sur localhost ou une adresse IP privée du réseau local (10/8, 172.16/12, 192.168/16 ou IPv6 ULA).");
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== "/")) {
    throw new Error("L’adresse Ollama ne doit contenir ni identifiants, ni chemin, ni paramètres, ni fragment.");
  }
  return url.toString().replace(/\/$/, "");
}

export function getLocalAiSettings(): LocalAiSettings {
  if (typeof window === "undefined") return { baseUrl: DEFAULT_OLLAMA_URL, model: DEFAULT_MODEL };
  let baseUrl = DEFAULT_OLLAMA_URL;
  let model = DEFAULT_MODEL;
  try {
    const savedUrl = localStorage.getItem(OLLAMA_URL_KEY);
    if (savedUrl) baseUrl = safeLocalUrl(savedUrl);
  } catch {}
  try {
    const savedModel = localStorage.getItem(OLLAMA_MODEL_KEY)?.trim();
    if (savedModel && /^[A-Za-z0-9._:/-]{1,128}$/.test(savedModel)) model = savedModel;
  } catch {}
  return { baseUrl, model };
}

export function setLocalAiSettings(input: Partial<LocalAiSettings>) {
  if (typeof window === "undefined") return;
  if (input.baseUrl !== undefined) {
    const value = safeLocalUrl(input.baseUrl);
    localStorage.setItem(OLLAMA_URL_KEY, value);
  }
  if (input.model !== undefined) {
    const value = input.model.trim();
    if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(value)) throw new Error("Identifiant de modèle Ollama invalide.");
    localStorage.setItem(OLLAMA_MODEL_KEY, value);
  }
  localStorage.removeItem(READY_KEY);
}

export type LocalAiAgent = "coach" | "build";

export function isLocalAiEnabled(agent: LocalAiAgent = "coach") {
  if (typeof window === "undefined") return false;
  try { return localStorage.getItem(LOCAL_ENABLED_KEYS[agent]) === "1"; } catch { return false; }
}

export function getLocalAiProfile(agent: LocalAiAgent = "coach"): LocalAiProfile {
  return isLocalAiEnabled(agent) ? "standard" : "cloud";
}

export function localAiSupported() {
  return typeof window !== "undefined" && typeof window.fetch === "function";
}

export function localAiReady() {
  return isLocalAiEnabled() && typeof window !== "undefined" && localStorage.getItem(READY_KEY) === "1";
}

export function setLocalAiEnabled(enabled: boolean, agent: LocalAiAgent = "coach") {
  if (typeof window === "undefined") return;
  const key = LOCAL_ENABLED_KEYS[agent];
  if (enabled) localStorage.setItem(key, "1");
  else {
    localStorage.removeItem(key);
    if (!isLocalAiEnabled("coach") && !isLocalAiEnabled("build")) localStorage.removeItem(READY_KEY);
  }
}

async function requestOllama<T>(path: string, init: RequestInit, timeoutMs: number): Promise<T> {
  const { baseUrl } = getLocalAiSettings();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  const hostname = new URL(baseUrl).hostname.toLowerCase();
  const targetAddressSpace = isPrivateIpv4(hostname) || isPrivateIpv6(hostname) ? "local" : "loopback";
  const requestOptions = {
    ...init,
    mode: "cors",
    credentials: "omit",
    cache: "no-store",
    signal: controller.signal,
    // Chromium's Local Network Access model needs the target address space
    // declared for permission prompts and mixed-content exemptions.
    targetAddressSpace,
  } as RequestInit & { targetAddressSpace: "local" | "loopback" };
  try {
    const response = await fetch(`${baseUrl}${path}`, requestOptions);
    const text = await response.text();
    let payload: unknown;
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = {}; }
    if (!response.ok) {
      const message = payload && typeof payload === "object" && "error" in payload &&
        typeof (payload as { error?: unknown }).error === "string"
        ? (payload as { error: string }).error
        : `Ollama a répondu HTTP ${response.status}.`;
      throw new Error(message);
    }
    return payload as T;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Le modèle local met trop de temps à répondre. Vérifie Ollama et réessaie.");
    }
    if (error instanceof TypeError) {
      throw new Error("Ollama est inaccessible depuis ce navigateur. Lance Ollama, puis autorise l’origine Pace dans OLLAMA_ORIGINS.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function testLocalAiConnection(): Promise<{
  ok: boolean;
  model: string;
  baseUrl: string;
  message: string;
}> {
  const settings = getLocalAiSettings();
  try {
    const data = await requestOllama<{ models?: OllamaTag[]; error?: string }>(
      "/api/tags",
      { method: "GET" },
      8_000,
    );
    const installed = (data.models ?? []).map((item) => item.name ?? item.model ?? "").filter(Boolean);
    const exact = installed.some((name) => name === settings.model);
    const compatible = installed.some((name) => name.split(":")[0] === settings.model.split(":")[0]);
    if (!exact && !compatible) {
      return {
        ok: false,
        model: settings.model,
        baseUrl: settings.baseUrl,
        message: `Le modèle ${settings.model} n’est pas installé. Exécute : ollama pull ${settings.model}`,
      };
    }
    const result = await requestOllama<OllamaChatResponse>(
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: settings.model,
          messages: [{ role: "user", content: "Réponds uniquement par OK." }],
          stream: false,
          options: { temperature: 0, num_predict: 8 },
          keep_alive: "10m",
        }),
      },
      90_000,
    );
    if (!result.message?.content?.trim()) throw new Error(result.error ?? "Le modèle Ollama n’a renvoyé aucune réponse.");
    localStorage.setItem(READY_KEY, "1");
    return { ok: true, model: settings.model, baseUrl: settings.baseUrl, message: `Ollama prêt — ${settings.model}` };
  } catch (error) {
    localStorage.removeItem(READY_KEY);
    return {
      ok: false,
      model: settings.model,
      baseUrl: settings.baseUrl,
      message: error instanceof Error ? error.message : "Connexion Ollama impossible.",
    };
  }
}

export async function generateLocalAi(messages: LocalAiMessage[]): Promise<string> {
  if (!isLocalAiEnabled()) throw new Error("Le mode IA locale n’est pas activé.");
  const { model } = getLocalAiSettings();
  const result = await requestOllama<OllamaChatResponse>(
    "/api/chat",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        keep_alive: "10m",
        options: { temperature: 0.25, top_p: 0.85, num_ctx: 16_384, num_predict: 1_024 },
      }),
    },
    TEXT_TIMEOUT_MS,
  );
  const answer = result.message?.content?.trim();
  if (!answer) throw new Error(result.error ?? "Le modèle local n’a renvoyé aucune réponse.");
  return answer;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

export type LocalNutritionDraft = FoodAnalysis & {
  meal: "Petit déjeuner" | "Déjeuner" | "Goûter" | "Dîner" | "Collation";
};

const localNutritionDraftSchema = foodAnalysisSchema.extend({
  meal: z.enum(["Petit déjeuner", "Déjeuner", "Goûter", "Dîner", "Collation"]).default("Déjeuner"),
});

export async function generateLocalNutritionDraft(
  description: string,
  previousContext = "",
): Promise<LocalNutritionDraft> {
  const clean = description.trim();
  if (clean.length < 3 || clean.length > 4_000) {
    throw new Error("Décris ton repas en quelques mots (4 000 caractères maximum).");
  }
  const prompt = [
    "Tu es le moteur de saisie nutritionnelle local de PaceOS.",
    "Transforme uniquement les aliments et quantités réellement décrits par l'utilisateur en brouillon de journal Nutrition.",
    "Décompose les plats composés en ingrédients séparés quand cela est raisonnablement possible. Estime les grammes et les macros de la portion consommée, pas pour 100 g.",
    "N'invente jamais une marque, un poids exact ou une valeur d'étiquette. Si un détail manque, utilise une estimation prudente et indique l'incertitude dans confidence_note et notes.",
    "N'ajoute aucun aliment qui n'a pas été mentionné ou clairement impliqué. Si la description ne permet pas d'identifier un repas, retourne un tableau items vide.",
    "Déduis le repas uniquement depuis les mots de l'utilisateur (matin, midi, goûter, soir). Si ce n'est pas précisé, utilise Déjeuner.",
    "Vérifie kcal ≈ 4×protéines + 4×glucides + 9×lipides (±10 % lorsque possible).",
    "Schéma JSON obligatoire : {dish_name:string,meal:Petit déjeuner|Déjeuner|Goûter|Dîner|Collation,items:[{name:string,brand:string|null,grams:number,kcal:number,protein_g:number,carbs_g:number,fat_g:number,fiber_g:number,sugar_g:number,sodium_mg:number}],health_score:green|orange|red,quality:bulking|cutting|balanced|treat,confidence:number,confidence_note:string,notes:string}.",
    "Réponds uniquement en JSON valide, sans Markdown ni commentaire.",
    previousContext ? `Contexte récent : ${previousContext.slice(0, 1200)}` : "",
    `Description du repas : ${clean}`,
  ].filter(Boolean).join("\\n\\n");
  const { model } = getLocalAiSettings();
  const response = await requestOllama<OllamaChatResponse>(
    "/api/chat",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        stream: false,
        format: "json",
        keep_alive: "10m",
        options: { temperature: 0.1, top_p: 0.85, num_ctx: 16_384, num_predict: 2_048 },
      }),
    },
    TEXT_TIMEOUT_MS,
  );
  const answer = response.message?.content?.trim();
  if (!answer) throw new Error(response.error ?? "Le modèle local n'a renvoyé aucun brouillon nutritionnel.");
  const parsed = localNutritionDraftSchema.safeParse(extractJson(answer));
  if (!parsed.success || parsed.data.items.length === 0) {
    throw new Error("Le modèle local n'a pas identifié de repas exploitable. Ajoute les aliments et quantités, puis réessaie.");
  }
  return parsed.data;
}

export type LocalBuildTask = {
  kind: "bug" | "improvement" | "feature" | "task";
  title: string;
  description: string;
  priority: "low" | "medium" | "high" | "critical";
};

const localBuildTaskSchema = z.object({
  kind: z.enum(["bug", "improvement", "feature", "task"]),
  title: z.string().trim().min(5).max(140),
  description: z.string().trim().min(20).max(4000),
  priority: z.enum(["low", "medium", "high", "critical"]),
});

export async function generateLocalBuildTask(
  request: string,
  previousContext = "",
): Promise<LocalBuildTask> {
  const clean = request.trim();
  if (clean.length < 5 || clean.length > 4_000) {
    throw new Error("La demande de tâche doit contenir entre 5 et 4 000 caractères.");
  }
  const prompt = [
    "Tu es BUILD IA, assistant de triage et de rédaction de tâches pour PaceOS.",
    "Transforme la demande utilisateur en une tâche claire, testable et exploitable.",
    "Ne prétends jamais avoir inspecté le dépôt, modifié du code, exécuté un test ou déployé un correctif.",
    "Décris le problème, le résultat attendu, les critères d'acceptation et les vérifications dans la description.",
    "Choisis bug si un comportement est cassé, improvement pour une amélioration, feature pour une nouvelle fonction, task pour le reste.",
    "Attribue une priorité réaliste. N'invente pas de faits techniques qui ne sont pas dans la demande.",
    "Réponds uniquement en JSON valide au schéma {kind, title, description, priority}.",
    previousContext ? "Contexte précédent : " + previousContext.slice(0, 1200) : "",
    "Demande : " + clean,
  ].filter(Boolean).join("\n\n");

  const { model } = getLocalAiSettings();
  const response = await requestOllama<OllamaChatResponse>(
    "/api/chat",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        stream: false,
        format: "json",
        keep_alive: "10m",
        options: { temperature: 0.1, top_p: 0.85, num_ctx: 16_384, num_predict: 1_536 },
      }),
    },
    TEXT_TIMEOUT_MS,
  );
  const answer = response.message?.content?.trim();
  if (!answer) throw new Error(response.error ?? "Le modèle local n'a pas généré de tâche.");
  const parsed = localBuildTaskSchema.safeParse(extractJson(answer));
  if (!parsed.success) throw new Error("Le modèle local a renvoyé un brouillon de tâche invalide. Réessaie.");
  return parsed.data;
}

export async function generateLocalFoodVision(
  image: Blob,
  goal?: string,
  hint?: string,
): Promise<FoodAnalysis> {
  if (!isLocalAiEnabled()) throw new Error("Active d’abord le modèle local dans Paramètres → Intelligence artificielle.");
  if (!image.type.startsWith("image/") || image.size === 0 || image.size > 7 * 1024 * 1024) {
    throw new Error("La photo optimisée doit être une image de moins de 7 Mo.");
  }
  const { model } = getLocalAiSettings();
  const bytes = new Uint8Array(await image.arrayBuffer());
  const prompt = [
    PHOTO_INSTRUCTIONS,
    "Tu analyses une photo de repas pour PaceOS. Identifie les aliments réellement visibles et estime séparément leur portion.",
    goal ? `Objectif nutritionnel : ${goal}.` : "",
    hint ? `Indice utilisateur : ${hint}.` : "",
    "Retourne uniquement le JSON défini dans le schéma. Ne fournis ni Markdown, ni texte avant ou après.",
  ].filter(Boolean).join("\n\n");
  const result = await requestOllama<OllamaChatResponse>(
    "/api/chat",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt, images: [toBase64(bytes)] }],
        stream: false,
        format: "json",
        keep_alive: "10m",
        options: { temperature: 0.1, top_p: 0.8, num_ctx: 16_384, num_predict: 2_048 },
      }),
    },
    VISION_TIMEOUT_MS,
  );
  const answer = result.message?.content?.trim();
  if (!answer) throw new Error(result.error ?? "Le modèle local n’a renvoyé aucune analyse visuelle.");
  const parsed = foodAnalysisSchema.safeParse(extractJson(answer));
  if (!parsed.success) throw new Error("Le modèle local a renvoyé une analyse nutritionnelle invalide. Réessaie avec une photo plus nette.");
  return parsed.data;
}
