import { tool, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";

type Client = SupabaseClient<any>;
type LogAction = (actionType: string, label: string, payload: unknown, status: "executed" | "failed") => Promise<void>;
type Output = { ok: boolean; message: string; id?: string; data?: unknown };

function logged(name: string, execute: (input: any, options: ToolExecutionOptions<unknown>) => Promise<Output>) {
  return async (input: any, options: ToolExecutionOptions<unknown>) => {
    const startedAt = Date.now();
    console.info("[ai-tool] appelé", { name, toolCallId: options.toolCallId });
    try {
      const output = await execute(input, options);
      console.info("[ai-tool] terminé", { name, toolCallId: options.toolCallId, ms: Date.now() - startedAt, ok: output.ok });
      return output;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erreur inattendue";
      console.error("[ai-tool] échec inattendu", { name, toolCallId: options.toolCallId, ms: Date.now() - startedAt, error: message });
      return { ok: false, message: `Action interrompue par une erreur inattendue : ${message}` };
    }
  };
}

function uuid() { return crypto.randomUUID(); }

export function canonicalSportTools(client: Client, userId: string, permissionsEnabled: boolean, logAction: LogAction) {
  const guard = (name: string, execute: (input: any, options: ToolExecutionOptions<unknown>) => Promise<Output>) =>
    logged(name, async (input, options) => permissionsEnabled ? execute(input, options) : { ok: false, message: "Permission Sport désactivée." });

  const mutateSportStateArray = async (
    key: "pace.sport.exercises" | "pace.sport.programs" | "pace.sport.sessions",
    mutate: (items: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  ) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { data: row, error: readError } = await client.from("user_state")
        .select("value,updated_at")
        .eq("user_id", userId)
        .eq("key", key)
        .maybeSingle();
      if (readError) throw readError;
      const current = Array.isArray(row?.value)
        ? row.value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
        : [];
      const next = mutate(current);
      const { data, error } = await client.rpc("upsert_user_state_cas", {
        p_user_id: userId,
        p_key: key,
        p_value: next as never,
        p_expected_updated_at: row?.updated_at ?? null,
        p_updated_by: "coach_ai",
      });
      if (error) throw error;
      const accepted = data === true || (
        !!data && typeof data === "object" && (data as { accepted?: unknown }).accepted === true
      );
      if (accepted) return;
    }
    throw new Error("La synchronisation de l'état Sport a été rejetée après plusieurs conflits. Réessayez.");
  };

  // The native Flutter client consumes the account-scoped user_state stream.
  // Mirror AI-created normalized workouts into that canonical snapshot after
  // each durable mutation so native devices and the web client converge.
  const syncWorkoutSnapshot = async (sessionId: string) => {
    const { data, error } = await client.from("sport_workout_sessions")
      .select("id,program_id,name,workout_date,started_at,ended_at,duration_min,notes,is_temporary,sport_workout_exercises(id,exercise_id,position,note,sport_workout_sets(set_number,reps,weight,done))")
      .eq("id", sessionId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;

    const snapshot = data ? {
      id: String(data.id),
      date: String(data.workout_date),
      programId: data.program_id ? String(data.program_id) : undefined,
      name: String(data.name),
      startedAt: Date.parse(String(data.started_at)),
      endedAt: data.ended_at ? Date.parse(String(data.ended_at)) : undefined,
      durationMin: data.duration_min == null ? undefined : Number(data.duration_min),
      notes: data.notes == null ? undefined : String(data.notes),
      isTemporary: Boolean(data.is_temporary) && !data.ended_at,
      exercises: (Array.isArray(data.sport_workout_exercises) ? data.sport_workout_exercises : [])
        .slice()
        .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
        .map((exercise) => ({
          exerciseId: String(exercise.exercise_id),
          ...(exercise.note == null ? {} : { note: String(exercise.note) }),
          sets: (Array.isArray(exercise.sport_workout_sets) ? exercise.sport_workout_sets : [])
            .slice()
            .sort((a, b) => Number(a.set_number ?? 0) - Number(b.set_number ?? 0))
            .map((set) => ({
              reps: Number(set.reps ?? 0),
              weight: Number(set.weight ?? 0),
              done: Boolean(set.done),
            })),
        })),
    } : null;

    if (snapshot && !Number.isFinite(snapshot.startedAt)) {
      throw new Error("La date de début de la séance Sport est invalide.");
    }

    await mutateSportStateArray("pace.sport.sessions", (items) => {
      const previous = items.find((item) => item.id === sessionId);
      const without = items.filter((item) => item.id !== sessionId);
      return snapshot ? [...without, { ...previous, ...snapshot }] : without;
    });
  };

  // Child workout rows do not emit their own Realtime event. Touch the
  // account-owned parent after each child write, then mirror the complete
  // normalized snapshot for native user_state consumers.
  const touchWorkoutSession = async (sessionId: string) => {
    const { data, error } = await client.from("sport_workout_sessions")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", sessionId)
      .eq("user_id", userId)
      .select("id")
      .single();
    if (error || !data?.id) {
      throw error ?? new Error("La séance n'a pas été confirmée après la modification.");
    }
    await syncWorkoutSnapshot(sessionId);
  };

  const syncExerciseSnapshot = async (exerciseId: string) => {
    const { data, error } = await client.from("sport_exercises")
      .select("id,name,muscle,equipment,notes,default_sets,default_reps,default_weight,rest_sec")
      .eq("id", exerciseId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    await mutateSportStateArray("pace.sport.exercises", (items) => {
      const without = items.filter((item) => item.id !== exerciseId);
      if (!data) return without;
      return [...without, {
        id: String(data.id),
        name: String(data.name),
        muscle: String(data.muscle),
        ...(data.equipment == null ? {} : { equipment: String(data.equipment) }),
        ...(data.notes == null ? {} : { notes: String(data.notes) }),
        ...(data.default_sets == null ? {} : { defaultSets: Number(data.default_sets) }),
        ...(data.default_reps == null ? {} : { defaultReps: Number(data.default_reps) }),
        ...(data.default_weight == null ? {} : { defaultWeight: Number(data.default_weight) }),
        ...(data.rest_sec == null ? {} : { restSec: Number(data.rest_sec) }),
      }];
    });
  };

  const syncProgramSnapshot = async (programId: string) => {
    const { data, error } = await client.from("sport_programs")
      .select("id,name,emoji,days,sport_program_items(exercise_id,position,sets,reps,weight,rest_sec)")
      .eq("id", programId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    await mutateSportStateArray("pace.sport.programs", (items) => {
      const previous = items.find((item) => item.id === programId);
      const without = items.filter((item) => item.id !== programId);
      if (!data) return without;
      const rows = Array.isArray(data.sport_program_items) ? data.sport_program_items : [];
      const programItems = rows
        .slice()
        .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
        .map((item) => ({
          exerciseId: String(item.exercise_id),
          sets: Number(item.sets),
          reps: Number(item.reps),
          ...(item.weight == null ? {} : { weight: Number(item.weight) }),
          ...(item.rest_sec == null ? {} : { restSec: Number(item.rest_sec) }),
        }));
      return [...without, {
        id: String(data.id),
        name: String(data.name),
        emoji: String(data.emoji),
        days: Array.isArray(data.days) ? data.days.map(Number) : [],
        items: programItems,
        ...(previous?.isArchived === true ? { isArchived: true } : {}),
      }];
    });
  };

  const exerciseSchema = z.object({
    id: z.string().uuid().optional(), name: z.string().min(1), muscle: z.string().min(1), equipment: z.string().optional(), notes: z.string().optional(),
    defaultSets: z.number().int().positive().optional(), defaultReps: z.number().int().positive().optional(), defaultWeight: z.number().nonnegative().optional(), restSec: z.number().int().nonnegative().optional(),
  });

  const createExercise = tool({ description: "Créer un exercice Sport dans la base normalisée Pace.", inputSchema: exerciseSchema,
    execute: guard("create_exercise", async (input) => {
      const id = input.id ?? uuid();
      const { data: existing } = await client.from("sport_exercises").select("id,name").eq("user_id", userId).ilike("name", input.name.trim()).maybeSingle();
      if (existing) { await syncExerciseSnapshot(existing.id); return { ok: true, id: existing.id, message: `Exercice « ${existing.name} » déjà présent dans Sport.` }; }
      const { error } = await client.from("sport_exercises").insert({ id, user_id: userId, name: input.name.trim(), muscle: input.muscle.trim(), equipment: input.equipment ?? null, notes: input.notes ?? null, default_sets: input.defaultSets ?? null, default_reps: input.defaultReps ?? null, default_weight: input.defaultWeight ?? null, rest_sec: input.restSec ?? null });
      if (error) { await logAction("create_exercise", `Échec création exercice ${input.name}`, input, "failed"); return { ok: false, message: "Création de l’exercice impossible." }; }
      await syncExerciseSnapshot(id);
      await logAction("create_exercise", `Exercice ${input.name} créé`, { ...input, id }, "executed");
      return { ok: true, id, message: `Exercice « ${input.name} » créé dans Sport.` };
    }) });

  const updateExercise = tool({ description: "Modifier un exercice Sport existant appartenant à l'utilisateur.", inputSchema: exerciseSchema.extend({ id: z.string().uuid() }),
    execute: guard("update_exercise", async (input) => {
      const { data, error } = await client.rpc("sport_update_exercise", { p_id: input.id, p_name: input.name, p_muscle: input.muscle, p_equipment: input.equipment ?? null, p_notes: input.notes ?? null, p_default_sets: input.defaultSets ?? null, p_default_reps: input.defaultReps ?? null, p_default_weight: input.defaultWeight ?? null, p_rest_sec: input.restSec ?? null });
      if (error || data !== true) { await logAction("update_exercise", "Échec modification exercice", input, "failed"); return { ok: false, message: "Exercice introuvable ou modification refusée." }; }
      await syncExerciseSnapshot(input.id);
      await logAction("update_exercise", `Exercice ${input.name} modifié`, input, "executed");
      return { ok: true, id: input.id, message: `Exercice « ${input.name} » modifié.` };
    }) });

  const deleteExercise = tool({ description: "Supprimer un exercice Sport existant. Refuser si la base empêche la suppression par des dépendances.", inputSchema: z.object({ id: z.string().uuid() }),
    execute: guard("delete_exercise", async (input) => {
      const { data, error } = await client.rpc("sport_delete_exercise", { p_id: input.id });
      if (error || data !== true) { await logAction("delete_exercise", "Échec suppression exercice", input, "failed"); return { ok: false, message: "Exercice introuvable ou suppression refusée." }; }
      await syncExerciseSnapshot(input.id);
      await mutateSportStateArray("pace.sport.programs", (items) => items.map((program) => ({ ...program, items: Array.isArray(program.items) ? (program.items as Array<Record<string, unknown>>).filter((item) => item.exerciseId !== input.id) : [] })));
      await logAction("delete_exercise", "Exercice supprimé", input, "executed");
      return { ok: true, id: input.id, message: "Exercice supprimé de Sport." };
    }) });

  const createProgram = tool({ description: "Créer un programme Sport avec ses exercices et objectifs.", inputSchema: z.object({ id: z.string().uuid().optional(), name: z.string().min(1), emoji: z.string().min(1).max(8).optional(), days: z.array(z.number().int().min(0).max(6)).default([]), items: z.array(z.object({ exerciseId: z.string().uuid(), sets: z.number().int().positive(), reps: z.number().int().positive(), weight: z.number().nonnegative().optional(), restSec: z.number().int().nonnegative().optional(), position: z.number().int().nonnegative().optional() })).default([]) }),
    execute: guard("create_program", async (input) => {
      const id = input.id ?? uuid();
      const { data: existing, error: existingError } = await client.from("sport_programs").select("id,name").eq("user_id", userId).ilike("name", input.name.trim()).maybeSingle();
      if (existingError) return { ok: false, message: "Impossible de vérifier les programmes existants." };
      if (existing) { await syncProgramSnapshot(existing.id); return { ok: true, id: existing.id, message: `Programme « ${existing.name} » déjà présent.` }; }
      const exerciseIds: string[] = [...new Set<string>(input.items.map((item: { exerciseId: string }) => item.exerciseId))];
      if (exerciseIds.length) {
        const { data: ownedExercises, error: exerciseLookupError } = await client.from("sport_exercises")
          .select("id").eq("user_id", userId).in("id", exerciseIds);
        if (exerciseLookupError) return { ok: false, message: "Impossible de vérifier les exercices de ce programme." };
        const ownedIds = new Set((ownedExercises ?? []).map((exercise) => String(exercise.id)));
        if (exerciseIds.some((exerciseId: string) => !ownedIds.has(exerciseId))) {
          return { ok: false, message: "Le programme contient un exercice absent du compte connecté." };
        }
      }
      const { error } = await client.from("sport_programs").insert({ id, user_id: userId, name: input.name.trim(), emoji: input.emoji ?? "🏋️", days: input.days });
      if (error) { await logAction("create_program", "Échec création programme", input, "failed"); return { ok: false, message: "Création du programme impossible." }; }
      if (input.items.length) {
        const positions = input.items.map((item: any, index: number) => item.position ?? index);
        if (new Set(positions).size !== positions.length) {
          await client.from("sport_programs").delete().eq("id", id).eq("user_id", userId);
          await logAction("create_program", "Positions d’exercices dupliquées", input, "failed");
          return { ok: false, message: "Le programme contient des positions d’exercices dupliquées. Réessaie avec un ordre unique." };
        }
        const { error: itemError } = await client.from("sport_program_items").insert(input.items.map((item: any, index: number) => ({ program_id: id, exercise_id: item.exerciseId, position: positions[index], sets: item.sets, reps: item.reps, weight: item.weight ?? null, rest_sec: item.restSec ?? null })));
        if (itemError) { await client.from("sport_programs").delete().eq("id", id).eq("user_id", userId); await logAction("create_program", "Échec ajout exercices au programme", input, "failed"); return { ok: false, message: "Programme créé mais ses exercices n’ont pas pu être enregistrés; opération annulée." }; }
      }
      await syncProgramSnapshot(id);
      await logAction("create_program", `Programme ${input.name} créé`, { ...input, id }, "executed");
      return { ok: true, id, message: `Programme « ${input.name} » créé dans Sport.` };
    }) });

  const updateProgram = tool({ description: "Modifier le nom, l'emoji ou les jours d'un programme Sport.", inputSchema: z.object({ id: z.string().uuid(), name: z.string().min(1).optional(), emoji: z.string().min(1).max(8).optional(), days: z.array(z.number().int().min(0).max(6)).optional() }),
    execute: guard("update_program", async (input) => {
      const { data, error } = await client.rpc("sport_update_program", { p_id: input.id, p_name: input.name ?? null, p_emoji: input.emoji ?? null, p_days: input.days ?? null });
      if (error || data !== true) { await logAction("update_program", "Échec modification programme", input, "failed"); return { ok: false, message: "Programme introuvable ou modification refusée." }; }
      await syncProgramSnapshot(input.id);
      await logAction("update_program", "Programme modifié", input, "executed"); return { ok: true, id: input.id, message: "Programme Sport modifié." };
    }) });

  const deleteProgram = tool({ description: "Supprimer un programme Sport appartenant à l'utilisateur.", inputSchema: z.object({ id: z.string().uuid() }),
    execute: guard("delete_program", async (input) => {
      const { data, error } = await client.rpc("sport_delete_program", { p_id: input.id });
      if (error || data !== true) { await logAction("delete_program", "Échec suppression programme", input, "failed"); return { ok: false, message: "Programme introuvable ou suppression refusée." }; }
      await mutateSportStateArray("pace.sport.programs", (items) => items.filter((item) => item.id !== input.id));
      await logAction("delete_program", "Programme supprimé", input, "executed"); return { ok: true, id: input.id, message: "Programme supprimé de Sport." };
    }) });

  const programItemSchema = z.object({ operation: z.enum(["add", "remove"]), programId: z.string().uuid(), exerciseId: z.string().uuid(), sets: z.number().int().positive().optional(), reps: z.number().int().positive().optional(), weight: z.number().nonnegative().optional(), restSec: z.number().int().nonnegative().optional(), position: z.number().int().nonnegative().optional() });
  const programItem = tool({ description: "Ajouter un exercice à un programme Sport, ou le retirer avec operation=remove.", inputSchema: programItemSchema,
    execute: guard("program_item", async (input) => {
      if (input.operation === "remove") {
        const { data: ownedProgram, error: programError } = await client.from("sport_programs")
          .select("id").eq("id", input.programId).eq("user_id", userId).maybeSingle();
        if (programError) return { ok: false, message: "Impossible de vérifier le propriétaire du programme." };
        if (!ownedProgram) return { ok: false, message: "Programme introuvable ou non autorisé." };
        const { data: ownedExercise, error: exerciseError } = await client.from("sport_exercises")
          .select("id").eq("id", input.exerciseId).eq("user_id", userId).maybeSingle();
        if (exerciseError) return { ok: false, message: "Impossible de vérifier le propriétaire de l’exercice." };
        if (!ownedExercise) return { ok: false, message: "Exercice introuvable ou non autorisé." };
        const { error } = await client.from("sport_program_items").delete()
          .eq("program_id", input.programId).eq("exercise_id", input.exerciseId);
        if (error) { await logAction("remove_exercise_from_program", "Échec retrait exercice", input, "failed"); return { ok: false, message: "Retrait de l’exercice impossible." }; }
        await syncProgramSnapshot(input.programId);
        await logAction("remove_exercise_from_program", "Exercice retiré du programme", input, "executed"); return { ok: true, message: "Exercice retiré du programme." };
      }
      const { data: program, error: programError } = await client.from("sport_programs")
        .select("id").eq("id", input.programId).eq("user_id", userId).maybeSingle();
      const { data: exercise, error: exerciseError } = await client.from("sport_exercises")
        .select("id").eq("id", input.exerciseId).eq("user_id", userId).maybeSingle();
      if (programError || exerciseError) return { ok: false, message: "Impossible de vérifier le programme ou l’exercice." };
      if (!program || !exercise) return { ok: false, message: "Programme ou exercice introuvable." };
      const { data: existing, error: existingError } = await client.from("sport_program_items")
        .select("id").eq("program_id", input.programId).eq("exercise_id", input.exerciseId).maybeSingle();
      if (existingError) return { ok: false, message: "Impossible de vérifier si l’exercice est déjà dans ce programme." };
      if (existing) { await syncProgramSnapshot(input.programId); return { ok: true, id: existing.id, message: "Exercice déjà présent dans le programme." }; }
      let item: { id: string } | null = null;
      let insertError: { code?: string } | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { data: duplicateItem, error: duplicateLookupError } = await client.from("sport_program_items")
          .select("id").eq("program_id", input.programId).eq("exercise_id", input.exerciseId).maybeSingle();
        if (duplicateLookupError) return { ok: false, message: "Impossible de vérifier cet exercice dans le programme." };
        if (duplicateItem) { item = duplicateItem; insertError = null; break; }
        let position = input.position;
        if (position === undefined) {
          const { data: lastItem, error: positionError } = await client.from("sport_program_items")
            .select("position").eq("program_id", input.programId)
            .order("position", { ascending: false }).limit(1).maybeSingle();
          if (positionError) return { ok: false, message: "Impossible de déterminer l’ordre des exercices du programme." };
          position = Number(lastItem?.position ?? -1) + 1;
        }
        const result = await client.from("sport_program_items").insert({
          program_id: input.programId, exercise_id: input.exerciseId, position,
          sets: input.sets ?? 3, reps: input.reps ?? 8,
          weight: input.weight ?? null, rest_sec: input.restSec ?? null,
        }).select("id").single();
        if (!result.error && result.data) { item = result.data; insertError = null; break; }
        insertError = result.error;
        if (input.position !== undefined || result.error?.code !== "23505") break;
        const { data: concurrentItem } = await client.from("sport_program_items")
          .select("id").eq("program_id", input.programId).eq("exercise_id", input.exerciseId).maybeSingle();
        if (concurrentItem) { item = concurrentItem; insertError = null; break; }
      }
      if (!item) {
        await logAction("add_exercise_to_program", "Échec ajout exercice", { ...input, error: insertError?.code }, "failed");
        return { ok: false, message: insertError?.code === "23505"
          ? "Une autre modification a occupé cette position. Réessaie l’ajout de l’exercice."
          : "Ajout de l’exercice au programme impossible." };
      }
      await syncProgramSnapshot(input.programId);
      await logAction("add_exercise_to_program", "Exercice ajouté au programme", { ...input, id: item.id }, "executed"); return { ok: true, id: item.id, message: "Exercice ajouté au programme." };
    }) });

  const addExerciseToProgram = tool({ description: "Ajouter un exercice à un programme Sport.", inputSchema: programItemSchema.pick({ programId: true, exerciseId: true, sets: true, reps: true, weight: true, restSec: true, position: true }),
    execute: guard("add_exercise_to_program", async (input) => programItem.execute!({ operation: "add", ...input }, {} as ToolExecutionOptions<any>) as Promise<Output>) });

  const removeExerciseFromProgram = tool({ description: "Retirer un exercice d'un programme Sport.", inputSchema: z.object({ programId: z.string().uuid(), exerciseId: z.string().uuid() }),
    execute: guard("remove_exercise_from_program", async (input) => programItem.execute!({ operation: "remove", ...input }, {} as ToolExecutionOptions<any>) as Promise<Output>) });

  const startWorkout = tool({ description: "Démarrer et persister une séance Sport.", inputSchema: z.object({ id: z.string().uuid().optional(), programId: z.string().uuid().optional(), name: z.string().min(1), workoutDate: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(), startedAt: z.string().datetime().optional(), notes: z.string().optional() }),
    execute: guard("start_workout", async (input) => {
      const id = input.id ?? uuid();
      let programId: string | null = null;
      if (input.programId) {
        const { data: program, error: programError } = await client.from("sport_programs")
          .select("id").eq("id", input.programId).eq("user_id", userId).maybeSingle();
        if (programError || !program) return { ok: false, message: "Ce programme n’existe pas dans le compte connecté." };
        programId = program.id;
      }
      // AI-created workouts are durable user sessions, not disposable temporary AI previews.
      const { error } = await client.from("sport_workout_sessions").insert({ id, user_id: userId, program_id: programId, name: input.name.trim(), workout_date: input.workoutDate ?? new Date().toISOString().slice(0, 10), started_at: input.startedAt ?? new Date().toISOString(), notes: input.notes ?? null, is_temporary: false });
      if (error) { await logAction("start_workout", "Échec démarrage séance", input, "failed"); return { ok: false, message: "Démarrage de la séance impossible." }; }
      await syncWorkoutSnapshot(id);
      await logAction("start_workout", `Séance ${input.name} démarrée`, { ...input, id }, "executed"); return { ok: true, id, message: `Séance « ${input.name} » démarrée.` };
    }) });

  const addWorkoutExercise = tool({ description: "Ajouter un exercice à une séance Sport persistée.", inputSchema: z.object({ sessionId: z.string().uuid(), exerciseId: z.string().uuid(), note: z.string().optional(), position: z.number().int().nonnegative().optional() }),
    execute: guard("add_workout_exercise", async (input) => {
      const { data: session, error: sessionError } = await client.from("sport_workout_sessions")
        .select("id").eq("id", input.sessionId).eq("user_id", userId).maybeSingle();
      const { data: exercise, error: exerciseError } = await client.from("sport_exercises")
        .select("id").eq("id", input.exerciseId).eq("user_id", userId).maybeSingle();
      if (sessionError || exerciseError) return { ok: false, message: "Impossible de vérifier la séance ou l’exercice." };
      if (!session || !exercise) return { ok: false, message: "Séance ou exercice introuvable." };
      const { data: existing, error: existingError } = await client.from("sport_workout_exercises")
        .select("id").eq("session_id", input.sessionId).eq("exercise_id", input.exerciseId).maybeSingle();
      if (existingError) return { ok: false, message: "Impossible de vérifier si l’exercice est déjà dans cette séance." };
      if (existing) return { ok: true, id: existing.id, message: "Exercice déjà présent dans la séance." };
      let data: { id: string } | null = null;
      let insertError: { code?: string } | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let position = input.position;
        if (position === undefined) {
          const { data: lastExercise, error: positionError } = await client.from("sport_workout_exercises")
            .select("position").eq("session_id", input.sessionId)
            .order("position", { ascending: false }).limit(1).maybeSingle();
          if (positionError) return { ok: false, message: "Impossible de déterminer l’ordre des exercices de la séance." };
          position = Number(lastExercise?.position ?? -1) + 1;
        }
        const result = await client.from("sport_workout_exercises").insert({
          session_id: input.sessionId, exercise_id: input.exerciseId, position, note: input.note ?? null,
        }).select("id").single();
        if (!result.error && result.data) { data = result.data; insertError = null; break; }
        insertError = result.error;
        if (input.position !== undefined || result.error?.code !== "23505") break;
        const { data: concurrentExercise } = await client.from("sport_workout_exercises")
          .select("id").eq("session_id", input.sessionId).eq("exercise_id", input.exerciseId).maybeSingle();
        if (concurrentExercise) { data = concurrentExercise; insertError = null; break; }
      }
      if (!data) {
        await logAction("add_workout_exercise", "Échec ajout exercice séance", { ...input, error: insertError?.code }, "failed");
        return { ok: false, message: insertError?.code === "23505"
          ? "Une autre modification a occupé cette position. Réessaie l’ajout de l’exercice."
          : "Ajout de l’exercice à la séance impossible." };
      }
      await touchWorkoutSession(input.sessionId);
      await logAction("add_workout_exercise", "Exercice ajouté à la séance", { ...input, id: data.id }, "executed"); return { ok: true, id: data.id, message: "Exercice ajouté à la séance." };
    }) });

  const addWorkoutSet = tool({ description: "Ajouter ou modifier une série dans une séance Sport.", inputSchema: z.object({ workoutExerciseId: z.string().uuid(), setNumber: z.number().int().positive(), weight: z.number().nonnegative(), reps: z.number().int().positive(), done: z.boolean().optional() }),
    execute: guard("add_workout_set", async (input) => {
      const { data: workoutExercise, error: workoutExerciseError } = await client.from("sport_workout_exercises")
        .select("id,session_id").eq("id", input.workoutExerciseId).maybeSingle();
      if (workoutExerciseError) return { ok: false, message: "Impossible de vérifier l’exercice de séance." };
      if (!workoutExercise) return { ok: false, message: "Exercice de séance introuvable." };
      const { data: session, error: sessionError } = await client.from("sport_workout_sessions")
        .select("id").eq("id", workoutExercise.session_id).eq("user_id", userId).maybeSingle();
      if (sessionError) return { ok: false, message: "Impossible de vérifier le propriétaire de la séance." };
      if (!session) return { ok: false, message: "Séance introuvable ou non autorisée." };
      const { data: existing, error: existingError } = await client.from("sport_workout_sets")
        .select("id").eq("workout_exercise_id", input.workoutExerciseId).eq("set_number", input.setNumber).maybeSingle();
      if (existingError) return { ok: false, message: "Impossible de vérifier si cette série existe déjà." };
      if (existing) {
        const { error } = await client.from("sport_workout_sets").update({ weight: input.weight, reps: input.reps, done: input.done ?? true }).eq("id", existing.id);
        if (error) return { ok: false, message: "Mise à jour de la série impossible." };
        await touchWorkoutSession(workoutExercise.session_id);
        await logAction("add_workout_set", "Série mise à jour", input, "executed"); return { ok: true, id: existing.id, message: "Série mise à jour." };
      }
      // Atomic pair upsert prevents two concurrent AI calls from racing the
      // UNIQUE(workout_exercise_id, set_number) constraint into a lost action.
      const { data, error } = await client.from("sport_workout_sets").upsert({
        workout_exercise_id: input.workoutExerciseId,
        set_number: input.setNumber,
        weight: input.weight,
        reps: input.reps,
        done: input.done ?? true,
      }, { onConflict: "workout_exercise_id,set_number" }).select("id").single();
      if (error || !data) { await logAction("add_workout_set", "Échec ajout série", input, "failed"); return { ok: false, message: "Ajout ou mise à jour de la série impossible." }; }
      await touchWorkoutSession(workoutExercise.session_id);
      await logAction("add_workout_set", "Série enregistrée", { ...input, id: data.id }, "executed"); return { ok: true, id: data.id, message: "Série enregistrée." };
    }) });

  const updateWorkoutSet = tool({ description: "Modifier une série existante dans une séance Sport.", inputSchema: z.object({ id: z.string().uuid(), weight: z.number().nonnegative().optional(), reps: z.number().int().positive().optional(), done: z.boolean().optional() }),
    execute: guard("update_workout_set", async (input) => {
      const { data: existing } = await client.from("sport_workout_sets").select("id,workout_exercise_id").eq("id", input.id).maybeSingle();
      if (!existing) return { ok: false, message: "Série introuvable." };
      const { data: workoutExercise } = await client.from("sport_workout_exercises").select("id,session_id").eq("id", existing.workout_exercise_id).maybeSingle();
      if (!workoutExercise) return { ok: false, message: "Exercice de séance introuvable." };
      const { data: session } = await client.from("sport_workout_sessions").select("id").eq("id", workoutExercise.session_id).eq("user_id", userId).maybeSingle();
      if (!session) return { ok: false, message: "Séance introuvable ou non autorisée." };
      const { error } = await client.from("sport_workout_sets").update({ ...(input.weight !== undefined ? { weight: input.weight } : {}), ...(input.reps !== undefined ? { reps: input.reps } : {}), ...(input.done !== undefined ? { done: input.done } : {}) }).eq("id", input.id);
      if (error) { await logAction("update_workout_set", "Échec modification série", input, "failed"); return { ok: false, message: "Modification de la série impossible." }; }
      await touchWorkoutSession(workoutExercise.session_id);
      await logAction("update_workout_set", "Série modifiée", input, "executed"); return { ok: true, id: input.id, message: "Série modifiée." };
    }) });

  const finishWorkout = tool({ description: "Terminer une séance Sport et calculer sa durée.", inputSchema: z.object({ id: z.string().uuid(), endedAt: z.string().datetime().optional(), durationMin: z.number().int().nonnegative().optional(), notes: z.string().optional() }),
    execute: guard("finish_workout", async (input) => {
      const { data, error } = await client.rpc("sport_finish_workout", { p_id: input.id, p_ended_at: input.endedAt ?? new Date().toISOString(), p_duration_min: input.durationMin ?? null, p_notes: input.notes ?? null });
      if (error || data !== true) { await logAction("finish_workout", "Échec fin de séance", input, "failed"); return { ok: false, message: "Séance introuvable ou fin de séance refusée." }; }
      await syncWorkoutSnapshot(input.id);
      await logAction("finish_workout", "Séance terminée", input, "executed"); return { ok: true, id: input.id, message: "Séance Sport terminée." };
    }) });

  const getHistory = tool({ description: "Lire l'historique des séances Sport de l'utilisateur, avec exercices et séries.", inputSchema: z.object({ limit: z.number().int().positive().max(100).default(20), fromDate: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional(), toDate: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional() }),
    execute: guard("get_workout_history", async (input) => {
      let query = client.from("sport_workout_sessions").select("id,program_id,name,workout_date,started_at,ended_at,duration_min,notes,sport_workout_exercises(id,exercise_id,position,note,sport_workout_sets(id,set_number,reps,weight,done))").eq("user_id", userId).order("workout_date", { ascending: false }).limit(input.limit);
      if (input.fromDate) query = query.gte("workout_date", input.fromDate);
      if (input.toDate) query = query.lte("workout_date", input.toDate);
      const { data, error } = await query;
      if (error) { await logAction("get_workout_history", "Échec lecture historique", input, "failed"); return { ok: false, message: "Lecture de l’historique Sport impossible." }; }
      return { ok: true, data: data ?? [], message: `${(data ?? []).length} séance(s) trouvée(s).` };
    }) });

  const getProgress = tool({ description: "Lire la progression d'un exercice Sport: dernières séries et meilleur poids/répétitions.", inputSchema: z.object({ exerciseId: z.string().uuid(), limit: z.number().int().positive().max(100).default(20) }),
    execute: guard("get_exercise_progress", async (input) => {
      const { data, error } = await client.from("sport_workout_sets").select("id,set_number,reps,weight,done,created_at,sport_workout_exercises!inner(exercise_id,session_id,sport_workout_sessions!inner(id,name,workout_date,user_id))").eq("sport_workout_exercises.exercise_id", input.exerciseId).eq("sport_workout_exercises.sport_workout_sessions.user_id", userId).order("created_at", { ascending: false }).limit(input.limit);
      if (error) { await logAction("get_exercise_progress", "Échec lecture progression", input, "failed"); return { ok: false, message: "Lecture de la progression impossible." }; }
      const rows = data ?? [];
      const bestWeight = rows.reduce((max, row) => Math.max(max, Number(row.weight ?? 0)), 0);
      const bestRepsAtWeight = rows.reduce((best, row) => Number(row.weight ?? 0) > Number(best.weight ?? 0) || (Number(row.weight ?? 0) === Number(best.weight ?? 0) && Number(row.reps ?? 0) > Number(best.reps ?? 0)) ? row : best, rows[0] ?? null);
      return { ok: true, data: { sets: rows, bestWeight, bestRepsAtWeight }, message: `${rows.length} série(s) de progression trouvée(s).` };
    }) });

  const legacySportTool = (name: string, canonicalName: string) => tool({
    description: `Outil Sport legacy ${name} désactivé. Utiliser exclusivement ${canonicalName}, qui écrit dans les tables Sport normalisées.`,
    inputSchema: z.record(z.string(), z.unknown()),
    execute: guard(name, async () => ({ ok: false, message: `L’outil Sport legacy « ${name} » est désactivé. Utilisez ${canonicalName}.` })),
  });

  return {
    create_exercise: createExercise,
    update_exercise: updateExercise,
    delete_exercise: deleteExercise,
    create_program: createProgram,
    update_program: updateProgram,
    delete_program: deleteProgram,
    add_exercise_to_program: addExerciseToProgram,
    remove_exercise_from_program: removeExerciseFromProgram,
    start_workout: startWorkout,
    add_workout_exercise: addWorkoutExercise,
    add_workout_set: addWorkoutSet,
    update_workout_set: updateWorkoutSet,
    finish_workout: finishWorkout,
    get_workout_history: getHistory,
    get_exercise_progress: getProgress,
    create_sport_exercise: legacySportTool("create_sport_exercise", "create_exercise"),
    create_sport_program: legacySportTool("create_sport_program", "create_program"),
    create_sport_session: legacySportTool("create_sport_session", "start_workout"),
  };
}