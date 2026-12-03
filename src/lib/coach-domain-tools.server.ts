import { tool, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AiPermissions } from "./ai-history.types";

type Client = SupabaseClient<any>;
type LogAction = (actionType: string, label: string, payload: unknown, status: "executed" | "failed") => Promise<void>;
type ToolResult = { ok: boolean; message: string };

async function readState(client: Client, userId: string, key: string): Promise<unknown> {
  const { data, error } = await client.from("user_state").select("value").eq("user_id", userId).eq("key", key).maybeSingle();
  if (error) throw error;
  return data?.value;
}
async function writeState(client: Client, userId: string, key: string, value: unknown) {
  const { data, error: readError } = await client.from("user_state").select("id").eq("user_id", userId).eq("key", key).maybeSingle();
  if (readError) throw readError;
  const patch = { value, updated_at: new Date().toISOString(), updated_by: "coach_ai" };
  const result = data
    ? await client.from("user_state").update(patch).eq("user_id", userId).eq("key", key)
    : await client.from("user_state").insert({ user_id: userId, key, ...patch });
  if (result.error) throw result.error;
}
function unwrap(value: unknown): unknown {
  let current = value;
  for (let i = 0; i < 6; i++) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return current;
    const candidate = current as Record<string, unknown>;
    if (candidate.version !== 1 || !("value" in candidate)) return current;
    current = candidate.value;
  }
  return current;
}
function getLatestUserText(messages: readonly unknown[]) {
  const last = [...messages].reverse().find((entry) => entry && typeof entry === "object" && (entry as Record<string, unknown>).role === "user") as Record<string, unknown> | undefined;
  const parts = Array.isArray(last?.parts) ? last.parts as Array<Record<string, unknown>> : [];
  return parts.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => String(part.text)).join("\n").toLocaleLowerCase("fr-FR");
}
function logged(execute: (input: any, options: ToolExecutionOptions<unknown>) => Promise<ToolResult>) {
  return async (input: any, options: ToolExecutionOptions<unknown>) => {
    try { return await execute(input, options); }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : "Action impossible à enregistrer." }; }
  };
}

export function coachDomainTools(
  client: Client,
  userId: string,
  conversationId: string,
  permissions: AiPermissions,
  requestMessages: readonly unknown[],
  logAction: LogAction,
) {
  const intent = getLatestUserText(requestMessages);
  const explicitDelete = /\b(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(intent)
    && !/\bne\s+(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\b/i.test(intent);
  return {
    manage_habit: tool({
      description: "Ajouter, renommer, supprimer explicitement ou valider une habitude dans Routine. Les identifiants exacts sont disponibles dans [DONNÉES] habits. Pour modifier/supprimer/valider, utiliser l'identifiant exact.",
      inputSchema: z.object({ operation: z.enum(["add", "update", "delete", "mark_done", "mark_undone"]), habitId: z.string().min(1).optional(), name: z.string().trim().min(1).max(80).optional(), emoji: z.string().trim().min(1).max(8).optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }),
      execute: logged(async (input, options) => {
        if (!permissions.habits) return { ok: false, message: "Permission Habitudes désactivée." };
        if (input.operation === "delete" && (!explicitDelete || !input.habitId)) return { ok: false, message: "Suppression refusée : demande explicite et identifiant exact requis." };
        const defaults = [{ id: "h1", name: "Sport", emoji: "🏋️" }, { id: "h2", name: "Lecture", emoji: "📖" }, { id: "h3", name: "Méditation", emoji: "🧘" }, { id: "h4", name: "Douche froide", emoji: "❄️" }];
        const rawHabits = unwrap(await readState(client, userId, "pace.routine.list"));
        const habits = Array.isArray(rawHabits) ? rawHabits as Array<{ id: string; name: string; emoji: string }> : defaults;
        const rawDone = unwrap(await readState(client, userId, "pace.routine.done"));
        const done = rawDone && typeof rawDone === "object" && !Array.isArray(rawDone) ? rawDone as Record<string, string[]> : {};
        let nextHabits = habits;
        let nextDone = done;
        let label = "Habitudes mises à jour";
        if (input.operation === "add") {
          if (!input.name?.trim()) return { ok: false, message: "Nom d'habitude manquant." };
          if (habits.some((item) => item.name.trim().toLocaleLowerCase("fr-FR") === input.name.trim().toLocaleLowerCase("fr-FR"))) return { ok: true, message: "Cette habitude existe déjà." };
          const id = options.toolCallId || crypto.randomUUID();
          if (!habits.some((item) => item.id === id)) nextHabits = [...habits, { id, name: input.name.trim(), emoji: input.emoji ?? "✨" }];
          label = "Habitude ajoutée : " + input.name.trim();
          await writeState(client, userId, "pace.routine.list", nextHabits);
        } else {
          if (!input.habitId) return { ok: false, message: "Identifiant d'habitude manquant." };
          const index = habits.findIndex((item) => item.id === input.habitId);
          if (index < 0) return { ok: false, message: "Habitude introuvable." };
          if (input.operation === "update") {
            if (!input.name && !input.emoji) return { ok: false, message: "Nom ou emoji manquant." };
            nextHabits = habits.map((item) => item.id === input.habitId ? { ...item, ...(input.name ? { name: input.name.trim() } : {}), ...(input.emoji ? { emoji: input.emoji } : {}) } : item);
            label = "Habitude mise à jour : " + nextHabits[index].name;
            await writeState(client, userId, "pace.routine.list", nextHabits);
          } else if (input.operation === "delete") {
            nextHabits = habits.filter((item) => item.id !== input.habitId);
            nextDone = Object.fromEntries(Object.entries(done).map(([day, ids]) => [day, ids.filter((id) => id !== input.habitId)]));
            label = "Habitude supprimée : " + habits[index].name;
            await writeState(client, userId, "pace.routine.list", nextHabits);
            await writeState(client, userId, "pace.routine.done", nextDone);
          } else {
            const date = input.date ?? new Date().toISOString().slice(0, 10);
            const dayIds = Array.isArray(done[date]) ? done[date] : [];
            const isDone = dayIds.includes(input.habitId);
            const markDone = input.operation === "mark_done";
            nextDone = { ...done, [date]: markDone ? (isDone ? dayIds : [...dayIds, input.habitId]) : dayIds.filter((id) => id !== input.habitId) };
            label = "Habitude " + (markDone ? "validée" : "marquée non faite") + " : " + habits[index].name + " (" + date + ")";
            await writeState(client, userId, "pace.routine.done", nextDone);
          }
        }
        await logAction("manage_habit", label, input, "executed");
        return { ok: true, message: label + " dans Routine." };
      }),
    }),
    manage_water: tool({
      description: "Mettre à jour le total d'eau consommée pour une date dans Hydratation. Lis [DONNÉES] water. Pour ajouter X ml, calcule le nouveau total absolu en ajoutant X à la valeur actuelle puis fournis ce total afin que les reprises n'ajoutent pas deux fois.",
      inputSchema: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), totalMl: z.number().int().min(0).max(15000) }),
      execute: logged(async (input) => {
        if (!permissions.water) return { ok: false, message: "Permission Hydratation désactivée." };
        const date = input.date ?? new Date().toISOString().slice(0, 10);
        const raw = unwrap(await readState(client, userId, "pace.water"));
        const values = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, number> : {};
        await writeState(client, userId, "pace.water", { ...values, [date]: input.totalMl });
        const message = "Hydratation du " + date + " mise à " + input.totalMl + " ml.";
        await logAction("manage_water", message, input, "executed");
        return { ok: true, message };
      }),
    }),
    manage_sleep: tool({
      description: "Enregistrer, corriger ou supprimer une nuit dans Sommeil. Utilise [DONNÉES] sleep et conserve les autres dates. La suppression exige un verbe explicite et la date exacte.",
      inputSchema: z.object({ operation: z.enum(["set", "delete"]), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), hours: z.number().min(0.25).max(24).optional(), start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(), end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(), quality: z.number().int().min(1).max(10).optional() }),
      execute: logged(async (input) => {
        if (!permissions.sleep) return { ok: false, message: "Permission Sommeil désactivée." };
        if (input.operation === "delete" && !explicitDelete) return { ok: false, message: "Suppression de sommeil refusée : demande explicite requise." };
        const raw = unwrap(await readState(client, userId, "pace.sleep"));
        const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, { start?: string; end?: string; hours: number; quality?: number }> : {};
        if (input.operation === "delete") {
          if (!entries[input.date]) return { ok: false, message: "Aucune nuit à cette date." };
          const next = { ...entries }; delete next[input.date];
          await writeState(client, userId, "pace.sleep", next);
          const message = "Nuit du " + input.date + " supprimée.";
          await logAction("manage_sleep", message, input, "executed");
          return { ok: true, message };
        }
        let hours = input.hours;
        if (hours == null && input.start && input.end) {
          const toMinutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));
          const begin = toMinutes(input.start); let finish = toMinutes(input.end); if (finish < begin) finish += 1440;
          hours = (finish - begin) / 60;
        }
        if (hours == null || hours <= 0 || hours > 24) return { ok: false, message: "Indique une durée ou des horaires valides." };
        await writeState(client, userId, "pace.sleep", { ...entries, [input.date]: { ...(input.start ? { start: input.start } : {}), ...(input.end ? { end: input.end } : {}), hours, ...(input.quality != null ? { quality: input.quality } : {}) } });
        const message = "Sommeil du " + input.date + " enregistré : " + hours.toFixed(1) + " h.";
        await logAction("manage_sleep", message, input, "executed");
        return { ok: true, message };
      }),
    }),
    manage_work_time: tool({
      description: "Enregistrer une session de travail. Lis [DONNÉES] work.minutes et calcule le total journalier absolu après ajout de sessionMinutes. La durée est en minutes.",
      inputSchema: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), category: z.enum(["École", "Business", "Sport", "Projets"]), sessionMinutes: z.number().int().min(1).max(1440), totalMinutes: z.number().int().min(0).max(1440) }),
      execute: logged(async (input, options) => {
        if (!permissions.work) return { ok: false, message: "Permission Travail désactivée." };
        const date = input.date ?? new Date().toISOString().slice(0, 10);
        const id = options.toolCallId || crypto.randomUUID();
        const rawMinutes = unwrap(await readState(client, userId, "pace.work.minutes"));
        const rawSessions = unwrap(await readState(client, userId, "pace.work.sessions"));
        const minutes = rawMinutes && typeof rawMinutes === "object" && !Array.isArray(rawMinutes) ? rawMinutes as Record<string, number> : {};
        const sessions = Array.isArray(rawSessions) ? rawSessions as Array<{ id: string; date: string; cat: string; minutes: number }> : [];
        const exists = sessions.some((item) => item.id === id);
        if (!exists) await writeState(client, userId, "pace.work.sessions", [{ id, date, cat: input.category, minutes: input.sessionMinutes }, ...sessions].slice(0, 100));
        await writeState(client, userId, "pace.work.minutes", { ...minutes, [date]: input.totalMinutes });
        const message = exists ? "Session déjà enregistrée ; total mis à jour." : input.sessionMinutes + " min ajoutées à Travail (" + input.category + ").";
        await logAction("manage_work_time", message, input, "executed");
        return { ok: true, message };
      }),
    }),
    manage_finance: tool({
      description: "Enregistrer, modifier ou supprimer les transactions et actifs dans Finance. Les données existantes sont fournies sous finance. Une dépense doit être négative et un revenu positif. Toute suppression exige une demande explicite et l'identifiant exact. Cet outil enregistre des données ; il ne donne pas de conseil en investissement.",
      inputSchema: z.object({
        operation: z.enum(["add_transaction", "update_transaction", "delete_transaction", "add_asset", "update_asset", "delete_asset"]),
        transactionId: z.string().min(1).optional(),
        assetId: z.string().min(1).optional(),
        date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
        amount: z.number().positive().max(100000000).optional(),
        direction: z.enum(["expense", "income"]).optional(),
        category: z.enum(["Vêtements", "Alimentation", "Transport", "Loisirs", "Santé", "Logement", "Salaire", "Investissement", "Autre"]).optional(),
        note: z.string().max(300).optional(),
        shipping: z.number().min(0).max(1000000).optional(),
        assetType: z.enum(["Crypto", "Action", "ETF", "Immobilier", "Business", "Épargne"]).optional(),
        name: z.string().trim().min(1).max(120).optional(),
        invested: z.number().min(0).max(100000000).optional(),
        current: z.number().min(0).max(100000000).optional(),
      }),
      execute: logged(async (input, options) => {
        if (!permissions.finance) return { ok: false, message: "Permission Finance désactivée dans les réglages IA." };
        const intent = getLatestUserText(requestMessages);
        const explicitDelete = /\\b(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\\b/i.test(intent)
          && !/\\bne\\s+(?:supprime|supprimer|efface|effacer|retire|retirer|enlève|enlever)\\b/i.test(intent);
        if (input.operation.startsWith("delete_") && !explicitDelete) return { ok: false, message: "Suppression financière refusée : demande explicite requise." };
        const txRaw = unwrap(await readState(client, userId, "pace.tx"));
        const assetRaw = unwrap(await readState(client, userId, "pace.assets"));
        const transactions = Array.isArray(txRaw) ? txRaw as Array<{ id: string; date: string; amount: number; cat: string; note?: string; shipping?: number }> : [];
        const assets = Array.isArray(assetRaw) ? assetRaw as Array<{ id: string; type: string; name: string; invested: number; current: number }> : [];
        if (input.operation.endsWith("transaction")) {
          if (input.operation === "add_transaction") {
            if (input.amount == null || !input.direction || !input.category) return { ok: false, message: "Montant, sens et catégorie obligatoires." };
            const id = options.toolCallId || crypto.randomUUID();
            if (!transactions.some((item) => item.id === id)) {
              const amount = input.direction === "expense" ? -Math.abs(input.amount) : Math.abs(input.amount);
              await writeState(client, userId, "pace.tx", [{ id, date: input.date ?? new Date().toISOString().slice(0, 10), amount, cat: input.category, ...(input.note ? { note: input.note } : {}), ...(input.shipping != null ? { shipping: input.shipping } : {}) }, ...transactions]);
            }
            const message = (input.direction === "expense" ? "Dépense" : "Revenu") + " enregistré : " + input.amount + " €.";
            await logAction("manage_finance", message, input, "executed");
            return { ok: true, message };
          }
          if (!input.transactionId) return { ok: false, message: "Identifiant exact de transaction requis." };
          const index = transactions.findIndex((item) => item.id === input.transactionId);
          if (index < 0) return { ok: false, message: "Transaction introuvable." };
          if (input.operation === "delete_transaction") {
            await writeState(client, userId, "pace.tx", transactions.filter((item) => item.id !== input.transactionId));
            const message = "Transaction supprimée de Finance.";
            await logAction("manage_finance", message, input, "executed");
            return { ok: true, message };
          }
          const previous = transactions[index];
          const signed = input.amount == null ? previous.amount : input.direction === "income" || (input.direction == null && previous.amount > 0) ? Math.abs(input.amount) : -Math.abs(input.amount);
          const next = transactions.map((item) => item.id === input.transactionId ? { ...item, ...(input.date ? { date: input.date } : {}), amount: signed, ...(input.category ? { cat: input.category } : {}), ...(input.note !== undefined ? { note: input.note } : {}), ...(input.shipping !== undefined ? { shipping: input.shipping } : {}) } : item);
          await writeState(client, userId, "pace.tx", next);
          const message = "Transaction mise à jour dans Finance.";
          await logAction("manage_finance", message, input, "executed");
          return { ok: true, message };
        }
        if (input.operation === "add_asset") {
          if (!input.assetType || !input.name || input.invested == null || input.current == null) return { ok: false, message: "Type, nom, capital investi et valeur actuelle requis." };
          const id = options.toolCallId || crypto.randomUUID();
          if (!assets.some((item) => item.id === id)) await writeState(client, userId, "pace.assets", [...assets, { id, type: input.assetType, name: input.name, invested: input.invested, current: input.current }]);
          const message = "Actif ajouté au portefeuille : " + input.name + ".";
          await logAction("manage_finance", message, input, "executed");
          return { ok: true, message };
        }
        if (!input.assetId) return { ok: false, message: "Identifiant exact d'actif requis." };
        const index = assets.findIndex((item) => item.id === input.assetId);
        if (index < 0) return { ok: false, message: "Actif introuvable." };
        if (input.operation === "delete_asset") {
          await writeState(client, userId, "pace.assets", assets.filter((item) => item.id !== input.assetId));
          const message = "Actif supprimé de Finance.";
          await logAction("manage_finance", message, input, "executed");
          return { ok: true, message };
        }
        const next = assets.map((item) => item.id === input.assetId ? { ...item, ...(input.assetType ? { type: input.assetType } : {}), ...(input.name ? { name: input.name } : {}), ...(input.invested != null ? { invested: input.invested } : {}), ...(input.current != null ? { current: input.current } : {}) } : item);
        await writeState(client, userId, "pace.assets", next);
        const message = "Actif mis à jour dans Finance.";
        await logAction("manage_finance", message, input, "executed");
        return { ok: true, message };
      }),
    }),
    manage_body_metrics: tool({
      description: "Enregistrer ou corriger des mesures corporelles dans le calendrier : poids en kg, muscle et graisse en pourcentage. Les valeurs existantes sont fournies sous bodyMetrics. Pour supprimer une mesure, il faut une demande explicite et une date précise.",
      inputSchema: z.object({
        operation: z.enum(["set", "delete"]),
        date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(),
        weightKg: z.number().min(20).max(400).optional(),
        musclePct: z.number().min(0).max(100).optional(),
        fatPct: z.number().min(0).max(100).optional(),
      }).refine((value) => value.operation === "delete" || value.weightKg != null || value.musclePct != null || value.fatPct != null, "Au moins une mesure est requise."),
      execute: logged(async (input) => {
        if (!permissions.profile) return { ok: false, message: "Permission Profil désactivée." };
        const date = input.date ?? new Date().toISOString().slice(0, 10);
        const intent = getLatestUserText(requestMessages);
        const explicitDelete = /\\b(?:supprime|supprimer|efface|effacer|retire|retirer)\\b/i.test(intent)
          && !/\\bne\\s+(?:supprime|supprimer|efface|effacer|retire|retirer)\\b/i.test(intent);
        if (input.operation === "delete" && (!explicitDelete || !input.date)) return { ok: false, message: "Suppression d'une mesure refusée : demande explicite et date exacte requises." };
        const raw = unwrap(await readState(client, userId, "pace.weight"));
        const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, { w?: number; muscle?: number; fat?: number }> : {};
        if (input.operation === "delete") {
          if (!entries[date]) return { ok: false, message: "Aucune mesure trouvée à cette date." };
          const next = { ...entries }; delete next[date];
          await writeState(client, userId, "pace.weight", next);
          const message = "Mesure corporelle du " + date + " supprimée.";
          await logAction("manage_body_metrics", message, input, "executed");
          return { ok: true, message };
        }
        await writeState(client, userId, "pace.weight", { ...entries, [date]: { ...entries[date], ...(input.weightKg != null ? { w: input.weightKg } : {}), ...(input.musclePct != null ? { muscle: input.musclePct } : {}), ...(input.fatPct != null ? { fat: input.fatPct } : {}) } });
        const message = "Mesures corporelles du " + date + " enregistrées.";
        await logAction("manage_body_metrics", message, input, "executed");
        return { ok: true, message };
      }),
    }),
    manage_note: tool({
      description: "Créer, modifier ou supprimer une note dans Travail · Notes. Les notes existantes sont fournies sous work.notes. Modification/suppression exigent l'identifiant exact ; suppression uniquement sur demande explicite. Contenu texte uniquement.",
      inputSchema: z.object({ operation: z.enum(["add", "update", "delete"]), noteId: z.string().min(1).optional(), title: z.string().max(120).optional(), content: z.string().max(12000).optional(), pinned: z.boolean().optional(), color: z.enum(["default", "amber", "rose", "emerald", "sky", "violet"]).optional() }),
      execute: logged(async (input, options) => {
        if (!permissions.work) return { ok: false, message: "Permission Travail désactivée." };
        if (input.operation === "delete" && (!explicitDelete || !input.noteId)) return { ok: false, message: "Suppression refusée : demande explicite et identifiant exact requis." };
        const raw = unwrap(await readState(client, userId, "pace.notes.list"));
        const notes = Array.isArray(raw) ? raw as Array<{ id: string; title: string; html: string; pinned: boolean; color: string; createdAt: number; updatedAt: number }> : [];
        const now = Date.now();
        const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
        const html = input.content == null ? undefined : input.content.split(/\r?\n/).map((line: string) => "<p>" + escapeHtml(line) + "</p>").join("");
        let next = notes; let message = "";
        if (input.operation === "add") {
          if (!input.title?.trim() && !input.content?.trim()) return { ok: false, message: "Titre ou contenu manquant." };
          const id = options.toolCallId || crypto.randomUUID();
          if (!notes.some((item) => item.id === id)) next = [{ id, title: input.title?.trim() || "Note IA", html: html ?? "", pinned: input.pinned ?? false, color: input.color ?? "default", createdAt: now, updatedAt: now }, ...notes];
          message = "Note créée dans Travail.";
        } else {
          if (!input.noteId) return { ok: false, message: "Identifiant de note manquant." };
          const index = notes.findIndex((item) => item.id === input.noteId);
          if (index < 0) return { ok: false, message: "Note introuvable." };
          if (input.operation === "delete") { next = notes.filter((item) => item.id !== input.noteId); message = "Note supprimée de Travail."; }
          else { next = notes.map((item) => item.id === input.noteId ? { ...item, ...(input.title !== undefined ? { title: input.title } : {}), ...(html !== undefined ? { html } : {}), ...(input.pinned !== undefined ? { pinned: input.pinned } : {}), ...(input.color ? { color: input.color } : {}), updatedAt: now } : item); message = "Note modifiée dans Travail."; }
        }
        await writeState(client, userId, "pace.notes.list", next);
        await logAction("manage_note", message, input, "executed");
        return { ok: true, message };
      }),
    }),
  };
}
