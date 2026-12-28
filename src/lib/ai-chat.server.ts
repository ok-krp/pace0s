import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { consumeStream, convertToModelMessages, stepCountIs, streamText, tool, type ToolSet, type UIMessage, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import type { Database, Json } from "@/integrations/supabase/types";
import { getPreferencesServer } from "./ai-history.server";
import type { AgentType, AiPermissions } from "./ai-history.types";
import { getAiRuntimeConfig, type AiGateway, PROVIDER_LABELS } from "./ai-provider.server";
import { canonicalSportTools } from "./sport-ai-tools";
import { hasCurrentAiProcessingConsent, hasCurrentCloudSyncConsent, hasCurrentHealthSyncConsent } from "./ai-consent.server";

type Client = SupabaseClient<Database>;
type ChatBody = { messages?: unknown; conversationId?: unknown; agentType?: unknown; ephemeral?: unknown; nutritionLogMode?: unknown; localDate?: unknown };
const RECENT_WINDOW = 30;
const MAX_TEXT_CHARS = 400_000;
type NutritionComponent = { name: string; grams: number; kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g?: number; sugar_g?: number; sodium_mg?: number };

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
function normalizeChatLocalDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function textOf(message: UIMessage) { return message.parts.filter((part) => part.type === "text").map((part) => ("text" in part ? part.text : "")).join("\n"); }
function modelMessageText(message: unknown) { const candidate = message as { content?: unknown } | null; if (!candidate || !("content" in candidate)) return ""; if (typeof candidate.content === "string") return candidate.content; if (!Array.isArray(candidate.content)) return ""; return candidate.content.map((part) => { const item = part as { type?: unknown; text?: unknown }; return item?.type === "text" && typeof item.text === "string" ? item.text : ""; }).join("\n"); }
function latestUserMessageId(messages: readonly unknown[]): string | null {
  const lastUser = [...messages].reverse().find((message) => (message as { role?: unknown } | null)?.role === "user");
  const id = (lastUser as { id?: unknown } | undefined)?.id;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}
function stableNutritionToolCallId(
  messages: readonly unknown[],
  name: string,
  meal: string,
  fallbackToolCallId: string,
) {
  const messageId = latestUserMessageId(messages);
  if (!messageId) return fallbackToolCallId;
  const normalizedMeal = meal.normalize("NFD").replace(/\p{Diacritic}/gu, "").trim().toLocaleLowerCase("fr-FR").replace(/\s+/g, " ");
  // Tool-call IDs are regenerated when the model repeats an action. Anchor the
  // ledger key to this user's message and the semantic food/meal identity so
  // repeated calls for the same dish in one turn resolve to the original row.
  return `message:${messageId}:${encodeURIComponent(normalizedMeal)}:${encodeURIComponent(normalizeNutritionFoodIdentity(name))}`;
}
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
function requestsNutritionAdd(messages: readonly unknown[]) {
  const intent = latestUserIntent(messages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();
  if (!intent) return false;
  const logVerbs = /\b(?:ajoute|ajouter|enregistre|enregistrer|note|noter|log(?:ue|uer)?|consigne|consigner)\b/i;
  // Do not turn a refusal or a request not to log into a write operation.
  if (/\b(?:n[' ](?:ajoute|ajouter|enregistre|enregistrer|note|noter|consigne|consigner)\s+pas|ne\s+(?:(?:me|te|lui|nous|vous|le|la|les)\s+|l')*(?:ajoute|ajouter|enregistre|enregistrer|note|noter|consigne|consigner)\s+pas)\b/i.test(intent)
    || /\b(?:ne\s+(?:veux|souhaite|voudrais)\s+pas|n'ai\s+pas\s+envie)\b.*\b(?:ajoute|ajouter|enregistre|enregistrer|note|noter|consigne|consigner)\b/i.test(intent)) return false;
  // Explicit add verbs and first-person statements that clearly report consumed food
  // are log requests. Time-of-day references alone are not sufficient.
  return logVerbs.test(intent)
    || /\b(?:j'ai mange|je viens de manger|j'ai pris|je viens de prendre|j'ai consomme|je viens de consommer|j'ai bu|je viens de boire|j'ai dejeune|j'ai dine)\b/i.test(intent);
}
function describesNutritionMeal(messages: readonly unknown[]) {
  const intent = latestUserIntent(messages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();
  if (!intent || intent.includes("?")) return false;
  const hasQuantity = /\b\d+(?:[.,]\d+)?\s*(?:g|grammes?|kg|ml|cl|l)\b/i.test(intent);
  const hasFood = /\b(?:pates?|spaghetti|riz|brocoli|courgettes?|creme|mars|poulet|dinde|boeuf|steak|poisson|oeufs?|pain|tartines?|yaourt|fromage|salade|legumes|pommes?|bananes?|fruits?|sandwich|pizza|gateau|cereales|compote|lait|sauce)\b/i.test(intent);
  return hasQuantity && hasFood;
}
function normalizeNutritionIntent(messages: readonly unknown[]) {
  return latestUserIntent(messages)
    .toLocaleLowerCase("fr-FR")
    .replace(/[’']/g, "'")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}
function explicitlyDeletesWholeMeal(messages: readonly unknown[]) { const text = latestUserIntent(messages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").replace(/\s+/g, " ").trim(); if (!text || /\bne\s+(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(text)) return false; return /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\s+(?:ce|cet|cette|le|la|les|mon|ma|mes)\s+(?:repas|plat)\b/i.test(text); }
function explicitlyDeletesNutritionDay(messages: readonly unknown[]) {
  const text = normalizeNutritionIntent(messages);
  if (!text || /\bne\b[^.!?]{0,48}\b(?:pas|jamais|plus|rien|aucun|aucune)\b/i.test(text) || /\bn[\x27’][^.!?]{0,48}\b(?:pas|jamais|plus|rien|aucun|aucune)\b/i.test(text)) return false;
  const removes = /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enleve|enlever|vide|vider|nettoie|nettoyer)\b/i.test(text);
  const wholeDay = /\b(?:tout|tous|toutes|l'ensemble|la totalite)\b/i.test(text);
  const nutritionTarget = /\b(?:journal|nutrition|repas|aliments?|entrees?)\b/i.test(text);
  // Accept the common typo "ajourd'hui" as well as today's canonical spelling.
  const today = /\b(?:aujourd[' ]?hui|ajourd[' ]?hui|ce jour|du jour|de la journee|pour la journee|journee entiere)\b/i.test(text);
  return removes && today && (wholeDay || nutritionTarget);
}
function normalizeFoodName(name: string) {
  return name
    .replace(/^\s*[\p{Extended_Pictographic}\p{Emoji_Presentation}\s]+/u, "")
    .replace(/\s*\(\s*\d+(?:[.,]\d+)?\s*g\s*\)\s*$/i, "")
    .trim()
    .toLocaleLowerCase("fr-FR");
}
function normalizeNutritionFoodIdentity(name: string) {
  return normalizeFoodName(name)
    // The amount is stored separately in grams/macros. Portion descriptions
    // must not turn a replay into a new food identity.
    .replace(/\s*\([^)]*(?:\d|½|demi|moiti[ée]|portion|barquette|bo[iî]te|assiette)[^)]*\)\s*$/iu, "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function componentList(meta: Json | null | undefined): NutritionComponent[] { if (!meta || typeof meta !== "object" || Array.isArray(meta)) return []; const raw = (meta as Record<string, unknown>).ai_components; return Array.isArray(raw) ? raw.filter((x): x is NutritionComponent => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).name === "string" && typeof (x as Record<string, unknown>).grams === "number" && typeof (x as Record<string, unknown>).kcal === "number" && typeof (x as Record<string, unknown>).protein_g === "number" && typeof (x as Record<string, unknown>).carbs_g === "number" && typeof (x as Record<string, unknown>).fat_g === "number") : []; }
function round1(n: number) { return Math.round(n * 10) / 10; }
function componentTotals(list: NutritionComponent[]) { return list.reduce((a, x) => ({ grams: a.grams + Number(x.grams || 0), kcal: a.kcal + Number(x.kcal || 0), protein_g: a.protein_g + Number(x.protein_g || 0), carbs_g: a.carbs_g + Number(x.carbs_g || 0), fat_g: a.fat_g + Number(x.fat_g || 0), fiber_g: a.fiber_g + Number(x.fiber_g || 0), sugar_g: a.sugar_g + Number(x.sugar_g || 0), sodium_mg: a.sodium_mg + Number(x.sodium_mg || 0) }), { grams: 0, kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 0, sugar_g: 0, sodium_mg: 0 }); }
async function contextForCoach(client: Client, userId: string, permissions: AiPermissions, localDate: string) { const context: Record<string, unknown> = {}; const jobs: Promise<void>[] = []; if (permissions.profile) jobs.push((async () => { const { data } = await client.from("profiles").select("display_name,age,sex,height_cm,weight_kg,weight_goal_kg,daily_calorie_goal,daily_protein_goal,daily_water_ml_goal,training_goal,activity_level").eq("user_id", userId).maybeSingle(); context.profile = data; })()); if (permissions.nutrition) jobs.push((async () => { const today = localDate; const [{ data: foodLog }, { data: stateRow }] = await Promise.all([client.from("food_log").select("id,log_date,meal,name,kcal,protein_g,carbs_g,fiber_g,sugar_g,sodium_mg,meta,created_at,fat_g").eq("user_id", userId).eq("log_date", today).order("created_at"), client.from("user_state").select("value").eq("user_id", userId).eq("key", "pace.nutrition.items").maybeSingle()]); const stateValue = stateRow?.value && typeof stateRow.value === "object" && !Array.isArray(stateRow.value) ? (stateRow.value as Record<string, unknown>)[today] : null; const stateItems = Array.isArray(stateValue) ? stateValue : []; const byId = new Map<string, Record<string, unknown>>(); for (const row of foodLog ?? []) byId.set(String(row.id), row as unknown as Record<string, unknown>); for (const raw of stateItems) { if (!raw || typeof raw !== "object") continue; const item = raw as Record<string, unknown>; const id = typeof item.id === "string" ? item.id : ""; if (id && byId.has(id)) continue; if (!id || !byId.has(id)) byId.set(id || crypto.randomUUID(), { id: id || crypto.randomUUID(), log_date: today, meal: item.meal, name: item.name, kcal: item.kcal, protein_g: item.p, carbs_g: item.c, fat_g: item.f, fiber_g: item.fiber, sugar_g: item.sugar, sodium_mg: item.sodium, meta: null, created_at: new Date(0).toISOString(), _source: "device_state" }); } context.todayNutrition = [...byId.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))); })()); if (permissions.sport) jobs.push((async () => { const { data } = await client.from("user_state").select("key,value").eq("user_id", userId).in("key", ["pace.sport.exercises", "pace.sport.programs", "pace.sport.sessions"]); context.sport = Object.fromEntries((data ?? []).map((row) => [row.key, row.value])); })()); await Promise.all(jobs); return context; }
async function logAction(client: Client, userId: string, conversationId: string, agentType: AgentType, actionType: string, label: string, payload: unknown, status: "executed" | "failed") { try { await client.from("ai_action_log").insert({ user_id: userId, conversation_id: conversationId, agent_type: agentType, action_type: actionType, label, payload: payload as Json, status, executed_at: status === "executed" ? new Date().toISOString() : null }); } catch (error) { console.error("[ai-chat] logAction impossible", { actionType, error: error instanceof Error ? error.message : "unknown" }); } }
function withToolLogging<Input, Output extends { ok: boolean; message: string }>(name: string, execute: (input: Input, options: ToolExecutionOptions<unknown>) => Promise<Output>) { return async (input: Input, options: ToolExecutionOptions<unknown>) => { const startedAt = Date.now(); console.info("[ai-tool] appelé", { name, toolCallId: options.toolCallId }); try { const output = await execute(input, options); console.info("[ai-tool] terminé", { name, toolCallId: options.toolCallId, ms: Date.now() - startedAt, ok: output.ok }); return output; } catch (error) { const message = error instanceof Error ? error.message : "Erreur inattendue"; console.error("[ai-tool] échec inattendu", { name, toolCallId: options.toolCallId, ms: Date.now() - startedAt, error: message }); return { ok: false, message: `Action interrompue par une erreur inattendue : ${message}` } as Output; } }; }
async function readUserState(client: Client, userId: string, key: string): Promise<{ id?: string; value: unknown; updatedAt?: string } | null> {
  const { data, error } = await (client as any)
    .from("user_state")
    .select("id,value,updated_at")
    .eq("user_id", userId)
    .eq("key", key)
    .maybeSingle();
  if (error) throw error;
  const row = data as { id?: string; value: unknown; updated_at?: string } | null;
  return row ? { id: row.id, value: row.value, updatedAt: row.updated_at } : null;
}
async function writeUserState(
  client: Client,
  userId: string,
  key: string,
  value: unknown,
  reconcile?: (latestValue: unknown) => unknown | Promise<unknown>,
) {
  let candidate = value;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await readUserState(client, userId, key);
    const { data, error } = await (client as any).rpc("upsert_user_state_cas", {
      p_user_id: userId,
      p_key: key,
      p_value: candidate as Json,
      p_expected_updated_at: current?.updatedAt ?? null,
      p_updated_by: "coach_ai",
    });
    if (error) throw error;
    const accepted = !!data && typeof data === "object" &&
      (data as { accepted?: unknown }).accepted === true;
    if (accepted) return true;

    const latest = await readUserState(client, userId, key);
    if (JSON.stringify(latest?.value ?? null) === JSON.stringify(candidate)) return false;
    if (!reconcile) {
      throw new Error(`Écriture concurrente refusée pour ${key}; le changement n’a pas été confirmé.`);
    }
    candidate = await reconcile(latest?.value);
  }
  throw new Error(`Écriture concurrente non résolue pour ${key} après plusieurs tentatives.`);
}
async function appendUserStateRecord<T extends { id: string }>(
  client: Client,
  userId: string,
  key: string,
  record: T,
  matches: (existing: T) => boolean,
  prepend = false,
): Promise<{ created: boolean; record: T }> {
  const asRecords = (value: unknown): T[] => Array.isArray(value)
    ? value.filter((item): item is T => !!item && typeof item === "object" && !Array.isArray(item) && typeof (item as { id?: unknown }).id === "string")
    : [];
  const current = await readUserState(client, userId, key);
  const initial = asRecords(current?.value);
  const existing = initial.find(matches);
  if (existing) return { created: false, record: existing };
  let added = true;
  const candidate = prepend ? [record, ...initial] : [...initial, record];
  const accepted = await writeUserState(client, userId, key, candidate, (latestValue) => {
    const latest = asRecords(latestValue);
    const duplicate = latest.find(matches);
    if (duplicate) { added = false; return latest; }
    return prepend ? [record, ...latest] : [...latest, record];
  });
  if (accepted && added) return { created: true, record };
  const latest = await readUserState(client, userId, key);
  const confirmed = asRecords(latest?.value).find(matches);
  if (!confirmed) throw new Error(`L’ajout dans ${key} n’a pas été confirmé.`);
  return { created: false, record: confirmed };
}

function recomputeNutritionTotals(itemsByDay: Record<string, Array<Record<string, unknown>>>) { const totals: Record<string, { kcal: number; p: number; c: number; f: number }> = {}; for (const [day, list] of Object.entries(itemsByDay)) { const total = { kcal: 0, p: 0, c: 0, f: 0 }; for (const item of list) { total.kcal += Number(item.kcal ?? 0); total.p += Number(item.p ?? 0); total.c += Number(item.c ?? 0); total.f += Number(item.f ?? 0); } totals[day] = total; } return totals; }
async function syncNutritionStateFromDb(client: Client, userId: string, day: string) {
  const isFoodLogUuid = (id: unknown) =>
    typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

  const readCanonicalDay = async () => {
    const { data, error } = await client.from("food_log")
      .select("id,name,meal,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,created_at")
      .eq("user_id", userId)
      .eq("log_date", day)
      .order("created_at");
    if (error) throw error;
    return (data ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      meal: row.meal,
      kcal: Number(row.kcal ?? 0),
      p: Number(row.protein_g ?? 0),
      c: Number(row.carbs_g ?? 0),
      f: Number(row.fat_g ?? 0),
      fiber: Number(row.fiber_g ?? 0),
      sugar: Number(row.sugar_g ?? 0),
      sodium: Number(row.sodium_mg ?? 0),
      qty: 1,
    }));
  };
  const asDayMap = (value: unknown): Record<string, Array<Record<string, unknown>>> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([date, rawItems]) => [
        date,
        Array.isArray(rawItems)
          ? rawItems.filter((item): item is Record<string, unknown> =>
              !!item && typeof item === "object" && !Array.isArray(item)
            )
          : [],
      ]),
    );
  };

  const [current, canonicalDay] = await Promise.all([
    readUserState(client, userId, "pace.nutrition.items"),
    readCanonicalDay(),
  ]);
  const mergeCanonicalDay = async (latestValue: unknown) => {
    const latestDays = asDayMap(latestValue);
    const previousDay = latestDays[day] ?? [];
    const legacyRows = previousDay.filter((item) => !isFoodLogUuid(item.id));
    const canonicalRows = await readCanonicalDay();
    const canonicalIds = new Set(canonicalRows.map((item) => String(item.id)));
    const pendingRows = previousDay.filter((item) =>
      isFoodLogUuid(item.id) &&
      item.pendingFoodLog === true &&
      !canonicalIds.has(String(item.id))
    );
    return {
      ...latestDays,
      // food_log owns persisted UUID-backed meals. Keep older native IDs and
      // UUID-backed local intents that are still pending an offline upload.
      // An existing canonical row always wins over a duplicate pending copy.
      [day]: [
        ...canonicalRows,
        ...legacyRows.filter((item) => !canonicalIds.has(String(item.id))),
        ...pendingRows,
      ],
    };
  };

  const itemsByDay = await mergeCanonicalDay(current?.value);
  await writeUserState(client, userId, "pace.nutrition.items", itemsByDay, mergeCanonicalDay);

  // Base totals on the latest accepted item projection, not the snapshot read
  // before a possible concurrent AI write. Totals for other dates remain intact.
  const latestItems = await readUserState(client, userId, "pace.nutrition.items");
  const latestItemsByDay = asDayMap(latestItems?.value);
  const initialTotals = recomputeNutritionTotals(latestItemsByDay);
  const totalsForDay = (items: Array<Record<string, unknown>>) =>
    recomputeNutritionTotals({ [day]: items })[day];
  await writeUserState(client, userId, "pace.nutrition.totals", initialTotals, async (latestValue) => {
    const latestTotals = latestValue && typeof latestValue === "object" && !Array.isArray(latestValue)
      ? { ...(latestValue as Record<string, unknown>) }
      : {};
    const latestItemsForTotals = await readUserState(client, userId, "pace.nutrition.items");
    const latestDayItems = await mergeCanonicalDay(latestItemsForTotals?.value);
    latestTotals[day] = totalsForDay(latestDayItems[day] ?? []);
    return latestTotals;
  });
}
async function mirrorAiFoodToNutritionState(client: Client, userId: string, input: { id: string; log_date: string; name: string; meal: string; kcal: number; protein_g: number; carbs_g: number; fat_g: number; fiber_g: number; sugar_g: number; sodium_mg: number; grams: number }) { await syncNutritionStateFromDb(client, userId, input.log_date); }
async function createSportExercise(client: Client, userId: string, input: SportExercise) {
  const result = await appendUserStateRecord(
    client, userId, "pace.sport.exercises", input,
    (existing) => existing.id === input.id ||
      existing.name.trim().toLocaleLowerCase("fr-FR") === input.name.trim().toLocaleLowerCase("fr-FR"),
  );
  return { created: result.created, id: result.record.id };
}
function coachTools(client: Client, userId: string, conversationId: string, permissions: AiPermissions, requestMessages: readonly unknown[], localDate: string) {
  // A single user turn may create one Nutrition row. Parallel/replayed tool calls
  // share this promise so they cannot issue several writes before stopWhen runs.
  let nutritionAddPromise: Promise<{ ok: boolean; message: string; idempotent?: boolean; terminal?: boolean }> | null = null;
  return {
    update_profile: tool({ description: "Mettre à jour le poids, les objectifs ou les informations du profil Pace.", inputSchema: z.object({ weight_kg: z.number().nullable(), weight_goal_kg: z.number().nullable(), daily_calorie_goal: z.number().nullable(), daily_protein_goal: z.number().nullable(), daily_water_ml_goal: z.number().nullable(), training_goal: z.string().nullable() }), execute: withToolLogging("update_profile", async (input) => { if (!permissions.profile) return { ok: false, message: "Permission Profil désactivée." }; const patch: Database["public"]["Tables"]["profiles"]["Update"] = { ...(input.weight_kg === null ? {} : { weight_kg: input.weight_kg }), ...(input.weight_goal_kg === null ? {} : { weight_goal_kg: input.weight_goal_kg }), ...(input.daily_calorie_goal === null ? {} : { daily_calorie_goal: input.daily_calorie_goal }), ...(input.daily_protein_goal === null ? {} : { daily_protein_goal: input.daily_protein_goal }), ...(input.daily_water_ml_goal === null ? {} : { daily_water_ml_goal: input.daily_water_ml_goal }), ...(input.training_goal === null ? {} : { training_goal: input.training_goal }) }; const { error } = await client.from("profiles").update(patch).eq("user_id", userId); if (error) { await logAction(client, userId, conversationId, "coach", "update_profile", "Mise à jour du profil", input, "failed"); return { ok: false, message: "Erreur base de données lors de la mise à jour du profil." }; } await logAction(client, userId, conversationId, "coach", "update_profile", "Profil mis à jour", input, "executed"); return { ok: true, message: "Profil mis à jour" }; }) }),
    add_food: tool({ description: "Ajouter ou modifier un plat dans le journal Nutrition. Un seul appel add_food par message utilisateur : regrouper plusieurs ingrédients dans une entrée avec components. Pour vider toutes les entrées du jour, utiliser operation=delete_day uniquement après une demande explicite et limitée à aujourd’hui. Pour déplacer, retirer un ingrédient, remplacer ou corriger une entrée précise, utiliser operation et target_id.", inputSchema: z.object({ operation: z.enum(["add", "move", "replace", "remove_ingredients", "delete", "delete_day"]).default(explicitlyDeletesNutritionDay(requestMessages) ? "delete_day" : "add"), target_id: z.string().uuid().optional(), name: z.string().default(""), meal: z.string().default("Déjeuner"), kcal: z.number().default(0), protein_g: z.number().default(0), carbs_g: z.number().default(0), fat_g: z.number().default(0), fiber_g: z.number().default(0), sugar_g: z.number().default(0), sodium_mg: z.number().default(0), grams: z.number().default(0), components: z.array(z.object({ name: z.string(), grams: z.number().nonnegative(), kcal: z.number().nonnegative(), protein_g: z.number().nonnegative(), carbs_g: z.number().nonnegative(), fat_g: z.number().nonnegative(), fiber_g: z.number().nonnegative().optional(), sugar_g: z.number().nonnegative().optional(), sodium_mg: z.number().nonnegative().optional() })).optional(), remove_components: z.array(z.string()).optional() }), execute: withToolLogging("add_food", async (input, options) => {
      if (input.operation === "add" && nutritionAddPromise) {
        const previous = await nutritionAddPromise;
        return previous.ok
          ? { ...previous, idempotent: true, terminal: true, message: `${previous.message} (appel répété ignoré)` }
          : { ...previous, terminal: true };
      }
      const run = async () => {
      const requestedDayDelete = explicitlyDeletesNutritionDay(requestMessages);
      if (requestedDayDelete && input.operation !== "delete_day") {
        return { ok: false, terminal: true, message: "Suppression non exécutée : une demande de suppression de toute la journée ne peut jamais être convertie en ajout ou en modification. Aucune entrée n’a été modifiée." };
      }
      const destructive = input.operation === "delete" || input.operation === "remove_ingredients";
      if (destructive) {
        const intent = latestUserIntent(requestMessages).toLocaleLowerCase("fr-FR").replace(/[’']/g, "'").replace(/\s+/g, " ").trim();
        const explicitRemoval = /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(intent) && !/\bne\s+(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(intent);
        if (!explicitRemoval) return { ok: false, message: "Suppression refusée : la demande ne demande pas explicitement de supprimer ou retirer un aliment. Aucune entrée n’a été modifiée." };
      }
      
      if (!permissions.nutrition) return { ok: false, message: "Permission Nutrition désactivée." };
      const operation = input.operation ?? "add";
      if (!(await hasCurrentCloudSyncConsent(client, userId))) return { ok: false, message: "Consentement « Synchronisation entre appareils » requis pour enregistrer ou modifier un repas dans le journal cloud." };
      const day = localDate;
      if (operation === "delete_day") {
        if (!explicitlyDeletesNutritionDay(requestMessages)) {
          return { ok: false, message: "Suppression refusée : la demande ne demande pas explicitement de vider la journée Nutrition d’aujourd’hui. Aucun aliment n’a été supprimé." };
        }
        const { data, error } = await (client as any).rpc("clear_coach_ai_nutrition_day_v1", {
          p_user_id: userId,
          p_log_date: day,
        });
        const cleared = Array.isArray(data) ? data[0] : data;
        const deletedCount = Number(cleared?.deleted_count);
        if (error || cleared?.log_date !== day || !Number.isInteger(deletedCount) || deletedCount < 0) {
          await logAction(client, userId, conversationId, "coach", "delete_nutrition_day", "Suppression de la journée Nutrition", { log_date: day }, "failed");
          console.error("[ai-tool] clear Nutrition day failed", error?.message ?? "invalid RPC result");
          return { ok: false, message: "La suppression de la journée Nutrition a échoué. La base n’a pas confirmé le résultat." };
        }
        await logAction(client, userId, conversationId, "coach", "delete_nutrition_day", `Journée Nutrition du ${day} vidée`, { log_date: day, deleted_count: deletedCount }, "executed");
        return {
          ok: true,
          terminal: true,
          message: deletedCount > 0
            ? `Journée Nutrition du ${day} vidée : ${deletedCount} entrée(s) cloud supprimée(s) et copie synchronisée réinitialisée.`
            : `Journée Nutrition du ${day} vidée : aucune ligne cloud ne restait, la copie synchronisée a été réinitialisée.`,
        };
      }
      if (operation === "move" || operation === "replace" || operation === "remove_ingredients" || operation === "delete") {
        if (!input.target_id) return { ok: false, message: "Entrée Nutrition cible introuvable : l'action est refusée pour éviter une mauvaise modification." };
        const { data: row, error: lookupError } = await client.from("food_log").select("id,log_date,name,meal,kcal,protein_g,carbs_g,fat_g,fiber_g,sugar_g,sodium_mg,meta").eq("id", input.target_id).eq("user_id", userId).maybeSingle();
        if (lookupError || !row) return { ok: false, message: "Le plat à modifier n’existe plus dans Nutrition." };
        if (operation === "delete") {
          if (!explicitlyDeletesWholeMeal(options.messages)) return { ok: false, message: "Suppression du plat refusée : une suppression globale de repas doit être demandée explicitement (« supprime ce repas » ou « efface ce plat »)." };
          const { error } = await client.from("food_log").delete().eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Suppression du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "delete_food", `Supprimé : ${row.name}`, { target_id: row.id }, "executed"); return { ok: true, message: `Supprimé de Nutrition : ${row.name}.` };
        }
        if (operation === "move") {
          const nextMeal = input.meal.trim(); if (!nextMeal) return { ok: false, message: "Repas cible manquant." }; const { error } = await client.from("food_log").update({ meal: nextMeal }).eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Déplacement du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "move_food", `${row.name} → ${nextMeal}`, { target_id: row.id, from: row.meal, to: nextMeal }, "executed"); return { ok: true, message: `Déplacé : ${row.name} → ${nextMeal}.` };
        }
        if (operation === "remove_ingredients") {
          const existingComponents = componentList(row.meta); const requested = (input.remove_components ?? []).map((x) => normalizeFoodName(x)).filter(Boolean); if (!existingComponents.length) return { ok: false, message: "Ce plat n’a pas de détail d’ingrédients enregistré. Donne les macros ou les quantités de la variante pour que je puisse recalculer précisément." }; if (!requested.length) return { ok: false, message: "Aucun ingrédient à retirer n’a été indiqué." }; const kept = existingComponents.filter((component) => !requested.some((needle) => normalizeFoodName(component.name).includes(needle))); if (kept.length === existingComponents.length) return { ok: false, message: `Je ne retrouve pas ${requested.join(", ")} dans la composition enregistrée de ${row.name}.` }; const total = componentTotals(kept); const meta = { ...(row.meta && typeof row.meta === "object" && !Array.isArray(row.meta) ? row.meta as Record<string, unknown> : {}), ai_components: kept, ai_derived_from: "components" }; const { error } = await client.from("food_log").update({ kcal: round1(total.kcal), protein_g: round1(total.protein_g), carbs_g: round1(total.carbs_g), fat_g: round1(total.fat_g), fiber_g: round1(total.fiber_g), sugar_g: round1(total.sugar_g), sodium_mg: round1(total.sodium_mg), meta: meta as Json, name: `${row.name.replace(/\s*\(\s*\d+(?:[.,]\d+)?\s*g\s*\)\s*$/i, "").trim()} (${Math.round(total.grams)} g)` }).eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Recalcul du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "remove_food_ingredients", `${row.name} recalculé`, { target_id: row.id, removed: requested, remaining: kept }, "executed"); return { ok: true, message: `${row.name} recalculé sans ${requested.join(", ")} : ${round1(total.kcal)} kcal.` };
        }
        const meta = { ...(row.meta && typeof row.meta === "object" && !Array.isArray(row.meta) ? row.meta as Record<string, unknown> : {}), ...(input.components ? { ai_components: input.components } : {}) }; const baseName = input.name.trim() || row.name.replace(/\s*\(\s*\d+(?:[.,]\d+)?\s*g\s*\)\s*$/i, "").trim(); const { error } = await client.from("food_log").update({ name: `${baseName} (${Math.round(input.grams)} g)`, meal: input.meal || row.meal, kcal: input.kcal, protein_g: input.protein_g, carbs_g: input.carbs_g, fat_g: input.fat_g, fiber_g: input.fiber_g, sugar_g: input.sugar_g, sodium_mg: input.sodium_mg, meta: meta as Json }).eq("id", row.id).eq("user_id", userId); if (error) return { ok: false, message: "Modification du plat impossible." }; await syncNutritionStateFromDb(client, userId, row.log_date); await logAction(client, userId, conversationId, "coach", "replace_food", `${baseName} modifié`, { ...input, target_id: row.id }, "executed"); return { ok: true, message: `${baseName} modifié dans ${input.meal || row.meal}.` };
      }
      const toolCallId = options.toolCallId; if (!toolCallId) return { ok: false, message: "Identifiant d’action IA manquant : l’ajout est refusé pour éviter un doublon." };
      const name = input.name.trim();
      const meal = input.meal.trim();
      const nutrientValues = [input.kcal, input.protein_g, input.carbs_g, input.fat_g, input.fiber_g, input.sugar_g, input.sodium_mg];
      // A tiny lettuce/salad portion can reasonably be estimated at 5 g when
      // the model omits grams; all other missing quantities fail closed.
      const grams = Number.isFinite(input.grams) && input.grams > 0
        ? input.grams
        : (/\b(?:salade|laitue)\b/i.test(name) && input.kcal <= 2 ? 5 : 0);
      if (!name || !meal || !Number.isFinite(grams) || grams <= 0 || nutrientValues.some((value) => !Number.isFinite(value) || value < 0)) {
        return { ok: false, terminal: true, message: "Quantité ou valeurs nutritionnelles invalides : aucun aliment n’a été enregistré. Précise la quantité pour réessayer." };
      }
      const components = input.components ?? [];
      const idempotencyToolCallId = stableNutritionToolCallId(requestMessages, name, meal, toolCallId);
      // The live Supabase project has this SECURITY DEFINER RPC. It checks
      // auth.uid(), current cloud consent, conversation ownership, nutrition
      // values and atomically deduplicates replayed tool calls.
      const meta = {
        ai_origin: "coach_ai",
        ai_conversation_id: conversationId,
        ...(components.length ? { ai_components: components, ai_aggregated: true } : {}),
      } as Json;
      const { data, error } = await (client as any).rpc("insert_coach_ai_food_idempotent_v2", {
        p_user_id: userId,
        p_conversation_id: conversationId,
        p_tool_call_id: idempotencyToolCallId,
        p_name: name,
        p_meal: meal,
        p_kcal: input.kcal,
        p_protein_g: input.protein_g,
        p_carbs_g: input.carbs_g,
        p_fat_g: input.fat_g,
        p_fiber_g: input.fiber_g,
        p_sugar_g: input.sugar_g,
        p_sodium_mg: input.sodium_mg,
        p_grams: grams,
        p_meta: meta,
      });
      const result = Array.isArray(data) ? data[0] : data;
      if (error || !result?.id) {
        await logAction(client, userId, conversationId, "coach", "add_food", "Ajout nutrition", { ...input, toolCallId }, "failed");
        console.error("[ai-tool] idempotent Coach food RPC failed", {
          code: error?.code ?? null,
          message: error?.message ?? "missing row",
          details: error?.details ?? null,
          hint: error?.hint ?? null,
        });
        return { ok: false, terminal: true, message: "Erreur de base de données : l’ajout Nutrition n’a pas été confirmé." };
      }
      const inserted = {
        id: String(result.id),
        log_date: String(result.log_date ?? day),
        inserted: result.inserted !== false,
      };
      try { await mirrorAiFoodToNutritionState(client, userId, { id: inserted.id, log_date: String(inserted.log_date ?? day), name, meal, kcal: input.kcal, protein_g: input.protein_g, carbs_g: input.carbs_g, fat_g: input.fat_g, fiber_g: input.fiber_g, sugar_g: input.sugar_g, sodium_mg: input.sodium_mg, grams }); } catch (syncError) { await logAction(client, userId, conversationId, "coach", "add_food_sync", "Synchronisation Nutrition", { ...input, food_log_id: inserted.id, toolCallId }, "failed"); console.error("[ai-tool] sync Nutrition", syncError instanceof Error ? syncError.message : "unknown"); return { ok: false, terminal: true, message: "Aliment enregistré côté serveur, mais la synchronisation Nutrition a échoué." }; }
      const idempotent = inserted.inserted === false;
      const successMessage = idempotent
        ? `${name} était déjà ajouté à ce message IA`
        : `${name} ajouté au journal Nutrition`;
      await logAction(client, userId, conversationId, "coach", "add_food", successMessage, {
        ...input,
        food_log_id: inserted.id,
        toolCallId,
        idempotent,
      }, "executed");
      return { ok: true, message: successMessage, idempotent };
      };
      if (input.operation !== "add") return run();
      const pending = run();
      nutritionAddPromise = pending;
      const output = await pending;
      if (!output.ok) nutritionAddPromise = null;
      return { ...output, terminal: true };
    }) }),
    add_health_sample: tool({ description: "Enregistrer une mesure de santé comme le poids ou la masse grasse.", inputSchema: z.object({ type: z.string(), value: z.number() }), execute: withToolLogging("add_health_sample", async (input) => { if (!permissions.profile) return { ok: false, message: "Permission Profil désactivée." };
      let healthConsentGranted = false;
      try {
        healthConsentGranted = await hasCurrentHealthSyncConsent(client, userId);
      } catch {
        return { ok: false, message: "Impossible de vérifier le consentement santé actuel." };
      }
      if (!healthConsentGranted) return { ok: false, message: "Consentements santé et synchronisation cloud actuels requis." };
      const { error } = await client.from("health_samples").insert({ user_id: userId, type: input.type, value: input.value, source: "coach_ai" }); if (error) { await logAction(client, userId, conversationId, "coach", "add_health_sample", "Mesure de santé", input, "failed"); return { ok: false, message: "Erreur base de données lors de l’enregistrement de la mesure." }; } await logAction(client, userId, conversationId, "coach", "add_health_sample", `${input.type} enregistré`, input, "executed"); return { ok: true, message: "Mesure enregistrée" }; }) }),
    create_sport_exercise: tool({ description: "Créer directement un exercice dans Sport. Utiliser cet outil quand l'utilisateur demande un nouvel exercice.", inputSchema: z.object({ id: z.string().uuid(), name: z.string().min(1), muscle: z.string().min(1), equipment: z.string().optional(), notes: z.string().optional(), defaultSets: z.number().int().positive().optional(), defaultReps: z.number().int().positive().optional(), defaultWeight: z.number().nonnegative().optional(), restSec: z.number().int().nonnegative().optional() }), execute: withToolLogging("create_sport_exercise", async (input) => { if (!permissions.sport) return { ok: false, message: "Permission Sport désactivée." }; const result = await createSportExercise(client, userId, input); await logAction(client, userId, conversationId, "coach", "create_sport_exercise", `${input.name} ${result.created ? "créé" : "déjà présent"}`, input, "executed"); return { ok: true, message: result.created ? `Exercice « ${input.name} » créé dans Sport.` : `Exercice « ${input.name} » déjà présent dans Sport.` }; }) }),
    create_sport_program: tool({
      description: "Créer directement un programme Sport à partir d'exercices existants. Si un exercice manque, crée-le d'abord avec create_sport_exercise.",
      inputSchema: z.object({
        id: z.string().uuid(), name: z.string().min(1), emoji: z.string().min(1).max(8),
        days: z.array(z.number().int().min(0).max(6)).min(1),
        items: z.array(z.object({
          exerciseId: z.string().uuid(), sets: z.number().int().positive(),
          reps: z.number().int().positive(), weight: z.number().nonnegative().optional(),
          restSec: z.number().int().nonnegative().optional(),
        })).min(1),
      }),
      execute: withToolLogging("create_sport_program", async (input) => {
        if (!permissions.sport) return { ok: false, message: "Permission Sport désactivée." };
        const exercisesState = await readUserState(client, userId, "pace.sport.exercises");
        const exercises = Array.isArray(exercisesState?.value) ? exercisesState.value as SportExercise[] : [];
        const ownedExerciseIds = new Set(exercises.map((exercise) => exercise.id));
        if (input.items.some((item) => !ownedExerciseIds.has(item.exerciseId))) {
          return { ok: false, message: "Un exercice du programme est absent des exercices de ce compte. Crée-le d’abord avec Coach." };
        }
        const program: SportProgram = input;
        const result = await appendUserStateRecord(
          client, userId, "pace.sport.programs", program,
          (existing) => existing.id === input.id,
        );
        await logAction(client, userId, conversationId, "coach", "create_sport_program", `Programme ${input.name} ${result.created ? "créé" : "déjà présent"}`, input, "executed");
        return { ok: true, message: result.created ? `Programme « ${input.name} » créé dans Sport.` : `Programme « ${input.name} » déjà présent dans Sport.` };
      }),
    }),
    create_sport_session: tool({
      description: "Créer une séance Sport enregistrée ou planifiée à partir d'un programme. À utiliser quand l'utilisateur demande de créer/ajouter une séance dans l'historique.",
      inputSchema: z.object({
        id: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        programId: z.string().uuid().optional(), name: z.string().min(1),
        startedAt: z.number().int().positive(), endedAt: z.number().int().positive().optional(),
        durationMin: z.number().nonnegative().optional(),
        exercises: z.array(z.object({
          exerciseId: z.string().uuid(),
          sets: z.array(z.object({
            reps: z.number().int().nonnegative(), weight: z.number().nonnegative(), done: z.boolean(),
          })).min(1),
          note: z.string().optional(),
        })),
        notes: z.string().optional(),
      }),
      execute: withToolLogging("create_sport_session", async (input) => {
        if (!permissions.sport) return { ok: false, message: "Permission Sport désactivée." };
        const exercisesState = await readUserState(client, userId, "pace.sport.exercises");
        const exercises = Array.isArray(exercisesState?.value) ? exercisesState.value as SportExercise[] : [];
        const ownedExerciseIds = new Set(exercises.map((exercise) => exercise.id));
        if (input.exercises.some((exercise) => !ownedExerciseIds.has(exercise.exerciseId))) {
          return { ok: false, message: "La séance contient un exercice absent des données de ce compte." };
        }
        if (input.programId) {
          const programsState = await readUserState(client, userId, "pace.sport.programs");
          const programs = Array.isArray(programsState?.value) ? programsState.value as SportProgram[] : [];
          if (!programs.some((program) => program.id === input.programId)) {
            return { ok: false, message: "Le programme associé n’existe pas dans ce compte." };
          }
        }
        const result = await appendUserStateRecord(
          client, userId, "pace.sport.sessions", input,
          (existing) => existing.id === input.id,
          true,
        );
        await logAction(client, userId, conversationId, "coach", "create_sport_session", `Séance ${input.name} ${result.created ? "créée" : "déjà présente"}`, input, "executed");
        return { ok: true, message: result.created ? `Séance « ${input.name} » ajoutée dans Sport.` : `Séance « ${input.name} » déjà présente.` };
      }),
    }),
  };
}
function buildTools(client: Client, userId: string, conversationId: string) { return { create_development_task: tool({ description: "Créer un bug, une amélioration, une fonctionnalité ou une tâche dans le centre Développement de Pace.", inputSchema: z.object({ kind: z.enum(["bug", "improvement", "feature", "task"]), title: z.string(), description: z.string(), priority: z.enum(["low", "medium", "high", "critical"]) }), execute: withToolLogging("create_development_task", async (input) => { const { error } = await client.from("development_tasks").insert({ ...input, user_id: userId, conversation_id: conversationId }); if (error) { await logAction(client, userId, conversationId, "build", "create_development_task", "Création d’une tâche", input, "failed"); return { ok: false, message: "Erreur base de données lors de la création de la tâche." }; } await logAction(client, userId, conversationId, "build", "create_development_task", `${input.kind} créé : ${input.title}`, input, "executed"); return { ok: true, message: `${input.kind} créé dans Développement` }; }) }) }; }
async function rollingSummary(client: Client, userId: string, conversationId: string, gateway: AiGateway, model: string) { const { data: conversation } = await client.from("ai_conversations").select("summary,summarized_count").eq("id", conversationId).eq("user_id", userId).maybeSingle(); if (!conversation) return ""; const previous = conversation.summary ?? ""; const done = conversation.summarized_count ?? 0; const { count } = await client.from("ai_messages").select("id", { count: "exact", head: true }).eq("conversation_id", conversationId).eq("user_id", userId); const total = count ?? 0; const target = total - RECENT_WINDOW; if (target <= done) return previous; const { data: rows, error } = await client.from("ai_messages").select("role,plain_text").eq("conversation_id", conversationId).eq("user_id", userId).order("created_at").range(done, target - 1); if (error || !rows?.length) return previous; const transcript = rows.map((row) => `${row.role === "user" ? "Utilisateur" : "Assistant"} : ${(row.plain_text ?? "").slice(0, 4000)}`).join("\n").slice(0, 120_000); try { const result = streamText({ maxRetries: 0, model: gateway(model), messages: [{ role: "user", content: `Fusionne ce résumé et ces échanges en français, factuel et dense (800 mots maximum). Conserve objectifs, décisions, préférences, chiffres et actions. Réponds uniquement par le résumé.\n\n[RÉSUMÉ]\n${previous || "(aucun)"}\n\n[ÉCHANGES]\n${transcript}` }] }); const summary = (await result.text).trim(); if (!summary) return previous; await client.from("ai_conversations").update({ summary, summarized_count: target }).eq("id", conversationId).eq("user_id", userId); return summary; } catch (error) { console.error("[ai-chat] résumé impossible", error instanceof Error ? error.message : "unknown"); return previous; } }
function closeDanglingToolCalls(messages: UIMessage[]): UIMessage[] { const terminal = new Set(["output-available", "output-error", "output-denied"]); return messages.map((message) => { if (message.role !== "assistant") return message; let mutated = false; const parts = message.parts.map((part) => { const p = part as unknown as Record<string, unknown>; if (typeof p.type !== "string" || !p.type.startsWith("tool-")) return part; const state = typeof p.state === "string" ? p.state : ""; if (terminal.has(state) || state === "approval-responded") return part; mutated = true; return { ...p, state: "output-error", errorText: "Action annulée : la conversation a été interrompue avant confirmation." } as unknown as UIMessage["parts"][number]; }); return mutated ? { ...message, parts } : message; }); }
function describeProviderStreamError(error: unknown) { const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown; headers?: Headers }; cause?: { status?: unknown; statusCode?: unknown } } | null; const rawStatus = candidate && typeof candidate === "object" ? candidate.status ?? candidate.statusCode ?? candidate.response?.status ?? candidate.cause?.status ?? candidate.cause?.statusCode : undefined; const status = typeof rawStatus === "number" ? rawStatus : typeof rawStatus === "string" && /^\d+$/.test(rawStatus) ? Number(rawStatus) : 0; const message = error instanceof Error ? error.message : String(error ?? ""); if (status === 429 || /quota|rate limit|too many requests|free.?tier|resource.?exhausted/i.test(message)) return "Quota du fournisseur IA atteint (limite de débit ou quota journalier). Ce n’est pas un quota de votre conversation. Réessayez plus tard ou utilisez une autre source IA."; if (status === 401 || /api key|unauthorized|authentication/i.test(message)) return "Clé API invalide ou expirée. Vérifiez la configuration du fournisseur IA."; if (status === 403 || /forbidden|permission/i.test(message)) return "La clé IA n’a pas les permissions nécessaires."; if (status === 404 || /model.*not found|endpoint.*not found|not found/i.test(message)) return "Modèle ou endpoint introuvable. Vérifiez le fournisseur et le modèle sélectionné."; if (status >= 500) return "Le fournisseur IA est temporairement indisponible. Réessayez dans quelques instants."; return "Le fournisseur IA n’a pas pu traiter la demande. Réessayez ou changez de fournisseur."; }
async function persistAssistantMessage(client: Client, userId: string, conversationId: string, responseMessage: UIMessage) { const modelMessageId = responseMessage.id; if (!modelMessageId) return; const { data: existing, error: lookupError } = await client.from("ai_messages").select("id").eq("conversation_id", conversationId).eq("user_id", userId).eq("model_message_id", modelMessageId).maybeSingle(); if (lookupError) throw lookupError; if (existing) return; const { error } = await client.from("ai_messages").insert({ conversation_id: conversationId, user_id: userId, role: "assistant", parts: responseMessage.parts as unknown as Json, plain_text: textOf(responseMessage), model_message_id: modelMessageId }); if (error) throw error; }
export async function handleAiChat(request: Request) {
  const startedAt = Date.now(); try {
    let body: ChatBody; try { body = (await request.json()) as ChatBody; } catch { return fail(400, "invalid_json", "Requête illisible : le message n’a pas pu être transmis."); }
    if (!Array.isArray(body.messages) || body.messages.length === 0) fail(400, "no_messages", "Aucun message à envoyer."); if (typeof body.conversationId !== "string") fail(400, "no_conversation", "Conversation introuvable : ouvrez ou créez une conversation."); if (body.agentType !== "coach" && body.agentType !== "build") fail(400, "bad_agent", "Assistant inconnu.");
    const messages = body.messages as UIMessage[]; const agentType = body.agentType; const ephemeral = body.ephemeral === true; const nutritionLogMode = body.nutritionLogMode === true && agentType === "coach"; const conversationId = body.conversationId; const localDate = normalizeChatLocalDate(body.localDate) ?? new Date().toISOString().slice(0, 10); const newest = messages[messages.length - 1]; if (newest && textOf(newest).length > MAX_TEXT_CHARS) fail(413, "message_too_long", `Message trop long : réduisez-le sous ${Math.round(MAX_TEXT_CHARS / 1000)} 000 caractères.`);
    const { client, userId } = await authenticatedClient(request);
    let aiConsentGranted = false;
    try {
      aiConsentGranted = await hasCurrentAiProcessingConsent(client, userId);
    } catch (consentError) {
      console.error("[ai-chat] current AI consent lookup failed", consentError instanceof Error ? consentError.message : "unknown");
      fail(503, "consent_lookup_failed", "Impossible de vérifier le consentement IA.");
    }
    if (!aiConsentGranted) {
      fail(403, "ai_consent_required", "Activez le consentement « Traitement IA » dans Paramètres → Confidentialité.");
    }
    if (agentType === "build") { const { data: authUser } = await client.auth.getUser(); if (authUser.user?.email?.toLowerCase() !== "mathieu.lequint@gmail.com") fail(403, "build_forbidden", "Build IA est réservé au compte administrateur autorisé."); }
    if (!ephemeral) { const { data, error } = await client.from("ai_conversations").select("id").eq("id", conversationId).eq("user_id", userId).eq("agent_type", agentType).maybeSingle(); if (error) fail(503, "db_error", "Erreur base de données."); if (!data) fail(404, "conversation_not_found", "Cette conversation n’existe plus. Créez-en une nouvelle."); }
    const runtime = await getAiRuntimeConfig(client, userId, agentType); const preferences = await getPreferencesServer(client, userId);
    if (!ephemeral && newest?.role === "user") { const text = textOf(newest); const { data: exists } = await client.from("ai_messages").select("id").eq("conversation_id", conversationId).eq("user_id", userId).eq("model_message_id", newest.id).maybeSingle(); if (!exists) { const { error } = await client.from("ai_messages").insert({ conversation_id: conversationId, user_id: userId, role: "user", parts: newest.parts as unknown as Json, plain_text: text, model_message_id: newest.id }); if (error) fail(503, "db_write_error", "Votre message n’a pas pu être enregistré."); } }
    const [dataContext, summary] = await Promise.all([agentType === "coach" ? contextForCoach(client, userId, preferences.permissions, localDate) : Promise.resolve({}), !ephemeral && preferences.memory_level !== "none" ? rollingSummary(client, userId, conversationId, runtime.gateway, runtime.model) : Promise.resolve("")]);
    const tools: ToolSet = agentType === "coach"
      ? {
          ...coachTools(client, userId, conversationId, preferences.permissions, messages, localDate),
          ...canonicalSportTools(client, userId, preferences.permissions.sport, async (actionType, label, payload, status) => {
            await logAction(client, userId, conversationId, "coach", actionType, label, payload, status);
          }),
        }
      : buildTools(client, userId, conversationId);
    const memoryBlock = summary ? `\n\n[MÉMOIRE — résumé des échanges anciens]\n${summary}` : "";
    const instructions = agentType === "coach" ? `Tu es Coach IA, le coach personnel francophone de Pace. Utilise les données autorisées sans redemander ce qui est déjà connu. Réponds précisément et actionnablement. Tu as accès aux outils Profil, Nutrition et Sport. Pour Nutrition, les entrées du jour fournies dans [DONNÉES] contiennent les identifiants et, quand disponible, la composition détaillée du plat. RÈGLE D’ACTION OBLIGATOIRE : si l’utilisateur demande d’ajouter, enregistrer, noter, loguer ou consigner ce qu’il vient de manger, appelle add_food dans la même réponse ; ne te contente jamais de décrire le plat ou de dire qu’il sera ajouté plus tard. Après un succès add_food, confirme explicitement que l’entrée est visible dans Nutrition. RÈGLE DE SUPPRESSION JOURNALIÈRE : si l’utilisateur demande explicitement de retirer/effacer/supprimer tout ce qu’il a dans Nutrition aujourd’hui (ex. « retire tout pour aujourd’hui », « vide mon journal Nutrition du jour »), utilise add_food avec operation="delete_day" en une seule action ; ne demande pas un target_id par aliment et ne lance jamais un ajout. Cette opération ne concerne que la date locale transmise dans le contexte. RÈGLES NUTRITION STRICTES : 1) Si l’utilisateur demande de déplacer, retirer, enlever, sans, remplacer, corriger, modifier ou supprimer un plat existant, consulte d’abord [DONNÉES], identifie l’id exact et utilise add_food avec l’opération appropriée et target_id. Ne crée jamais un doublon pour modifier une entrée existante. 2) Si l’utilisateur demande une variante d’un plat composé, réutilise les ai_components enregistrés et retire exactement les composants demandés ; utilise remove_ingredients. Ne mets pas seulement le nom du plat sans recalculer ses macros. Si la composition n’est pas enregistrée et que les données disponibles ne permettent pas un calcul fiable, demande les quantités/macros manquantes. 3) Pour un repas composé de plusieurs ingrédients, crée UN SEUL objet food_log par plat, avec les macros totales et components détaillés. Ne crée pas un objet séparé pour chaque ingrédient. 4) Chaque demande d’ajout est append-only : crée une nouvelle entrée distincte dans food_log. Ne fusionne jamais un nouvel ajout avec une entrée existante et ne modifie/supprime aucune autre entrée. L’idempotence ne concerne que la répétition exacte du même appel outil ; agrège seulement les composants du plat dans cet appel. 5) Après chaque mutation Nutrition réussie, confirme explicitement ce qui a été fait, avec le repas et les macros utiles. Ne dis jamais simplement « GLACE ». Pour Sport, utilise les outils Sport : n'affirme jamais que tu n'as pas accès à Sport. Si un programme demande un exercice inexistant, crée d'abord l'exercice puis le programme. Si une permission est désactivée, explique-le et n'affirme jamais que l'action a été effectuée. Après chaque outil, confirme clairement la modification exacte. Données autorisées : ${JSON.stringify(dataContext)}. Niveau mémoire : ${preferences.memory_level}. Ne parle jamais du développement de Pace; redirige ces demandes vers BUILD IA.${memoryBlock}${nutritionLogMode ? "\n\nMODE JOURNAL NUTRITION : l’utilisateur décrit ici un repas pour l’ajouter au journal. Pour chaque description de nourriture consommée, appelle add_food immédiatement avec un seul plat et les macros totales ; ne te contente pas de commenter ou d’estimer sans enregistrer. N’utilise jamais une opération de modification ou de suppression pour un nouvel ajout." : ""}` : `Tu es BUILD IA, l'assistant de développement francophone de Pace. Transforme les signalements en bugs, améliorations, fonctionnalités ou tâches structurées. Tu ne prétends jamais modifier le code source; tu peux analyser, cadrer et créer des éléments dans Développement. Pour la santé, redirige vers Coach IA.${memoryBlock}`;
    const windowed = messages.length > RECENT_WINDOW ? messages.slice(-RECENT_WINDOW) : messages;
    const canonicalSportToolNames = new Set(["create_exercise", "update_exercise", "delete_exercise", "create_program", "update_program", "add_exercise_to_program", "remove_exercise_from_program", "start_workout", "add_workout_exercise", "add_workout_set", "update_workout_set", "finish_workout", "get_workout_history", "get_exercise_progress"]);
    const requestsNutritionDayDelete = explicitlyDeletesNutritionDay(messages);
    const mustDeleteNutritionDay = agentType === "coach" && preferences.permissions.nutrition && requestsNutritionDayDelete;
    const mustLogNutrition = agentType === "coach" && preferences.permissions.nutrition && !mustDeleteNutritionDay && (requestsNutritionAdd(messages) || (nutritionLogMode && describesNutritionMeal(messages)));
    const toolApproval = Object.fromEntries(Object.keys(tools).map((name) => { const permissionEnabled = name === "add_food" ? preferences.permissions.nutrition : ["update_profile", "add_health_sample"].includes(name) ? preferences.permissions.profile : ["create_sport_exercise", "create_sport_program", "create_sport_session"].includes(name) || canonicalSportToolNames.has(name) ? preferences.permissions.sport : true; const explicitNutritionAdd = mustLogNutrition && name === "add_food"; return [name, permissionEnabled && preferences.confirm_actions && !explicitNutritionAdd ? "user-approval" : "not-applicable"]; }));
    const safeWindowed = closeDanglingToolCalls(windowed);
    const result = streamText({
      maxRetries: 4,
      model: runtime.gateway(runtime.model),
      system: instructions,
      messages: await convertToModelMessages(safeWindowed),
      tools,
      toolApproval: toolApproval as any,
      toolChoice: "auto",
      // A food request must trigger an add, but the model must not be forced
      // to call add_food on every subsequent reasoning step.
      prepareStep: ({ stepNumber }) => stepNumber === 0 && (mustLogNutrition || mustDeleteNutritionDay)
        ? { toolChoice: { type: "tool", toolName: "add_food" } }
        : {},
      stopWhen: [
        stepCountIs(50),
        ({ steps }) => steps.some((step) => step.toolResults.some((result) => {
          if (result.toolName !== "add_food" || !result.output || typeof result.output !== "object") return false;
          const output = result.output as { idempotent?: unknown; terminal?: unknown };
          return output.idempotent === true || output.terminal === true;
        })),
      ],
      onError: ({ error }) => console.error("[ai-chat] erreur de streaming", error instanceof Error ? error.message : error),
    });
    return result.toUIMessageStreamResponse({ headers: { "X-Pace-AI-Model": runtime.model, "X-Pace-AI-Provider": PROVIDER_LABELS[runtime.provider] ?? runtime.provider }, onFinish: async ({ responseMessage, isAborted }) => { if (ephemeral) return; if (!responseMessage?.id || responseMessage.parts.length === 0) return; try { await persistAssistantMessage(client, userId, conversationId, responseMessage); if (isAborted) console.warn("[ai-chat] réponse assistant persistée après déconnexion client"); } catch (error) { console.error("[ai-chat] persistance assistant impossible", error instanceof Error ? error.message : "unknown"); } }, consumeSseStream: consumeStream, onError: describeProviderStreamError });
  } catch (error) { return errorResponse(error, startedAt); }
}

