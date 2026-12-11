import { generateText } from "ai";
import { z } from "zod";
import { getAiRuntimeConfig } from "./ai-provider.server";
import type { Json } from "@/integrations/supabase/types";
import { hasAiProcessingConsent } from "./ai-consent.server";
import { consumeCloudAiAction } from "./ai-quota.server";

const inputSchema = z.object({
  sessionId: z.string().uuid(),
  exerciseIds: z.array(z.string().uuid()).min(1).max(100),
});

type ProgressionTarget = {
  exerciseId: string;
  targetSets: number;
  targetReps: number;
  targetWeight: number;
  strategy: string;
  rationale: string;
  basedOnSessionId: string;
};

type WorkoutSet = { reps: number; weight: number; done: boolean };

function getWorkingSets(sets: WorkoutSet[]) {
  const done = sets.filter((set) => set.done);
  if (done.length < 3) return done;
  const maxWeight = Math.max(...done.map((set) => set.weight));
  if (maxWeight <= 0) return done;
  const last = done[done.length - 1];
  const isDropSet = last.weight > 0 && last.weight <= maxWeight * 0.85 && done.length >= 4;
  return isDropSet ? done.slice(0, -1) : done;
}
type WorkoutExercise = { exercise_id: string; session_id: string; position: number; sets: WorkoutSet[] };
type WorkoutSession = { id: string; program_id?: string | null; workout_date: string; name: string; duration_min: number | null; workout_exercises: WorkoutExercise[] };
type ExerciseRow = { id: string; name: string; muscle: string; equipment: string | null; default_sets: number | null; default_reps: number | null; default_weight: number | null };

function roundWeight(value: number) {
  return Math.round(value * 2) / 2;
}


function fallbackTarget(
  exerciseId: string,
  sessions: WorkoutSession[],
  exercise: { default_sets: number | null; default_reps: number | null; default_weight: number | null; equipment: string | null },
  repRange: { min: number; max: number; sets?: number },
): ProgressionTarget | null {
  const history = sessions
    .map((session) => ({ session, exercise: session.workout_exercises.find((item) => item.exercise_id === exerciseId) }))
    .filter((item): item is { session: WorkoutSession; exercise: WorkoutExercise } => Boolean(item.exercise))
    .map(({ session, exercise: workoutExercise }) => ({ session, done: getWorkingSets(workoutExercise.sets) }))
    .filter((item) => item.done.length > 0)
    .slice(0, 4);
  if (!history.length) return null;
  const latest = history[0];
  const latestWeight = Math.max(...latest.done.map((set) => set.weight));
  const latestReps = Math.max(...latest.done.map((set) => set.reps));
  const latestSets = latest.done.length;
  const averageReps = latest.done.reduce((sum, set) => sum + set.reps, 0) / latest.done.length;
  const bodyweight = /poids du corps|sans matériel|bodyweight|traction|dips/i.test(exercise.equipment ?? "");
  const minReps = Math.max(1, Math.min(repRange.min, repRange.max));
  const maxReps = Math.max(minReps, repRange.max);
  const baseSets = Math.max(1, repRange.sets ?? exercise.default_sets ?? latestSets);
  const canLoad = !bodyweight && latestWeight > 0;
  const completedAllSets = latestSets >= baseSets;
  const allSetsAtTop = completedAllSets && latest.done.every((set) => set.reps >= maxReps);
  if (allSetsAtTop && canLoad) {
    const increment = /haltère|dumbbell/i.test(exercise.equipment ?? "") ? 1 : 2.5;
    return {
      exerciseId, targetSets: baseSets, targetReps: minReps,
      targetWeight: roundWeight(latestWeight + increment), strategy: "load_increase",
      rationale: `Toutes les séries de travail ont atteint ${maxReps} reps : hausse d'un incrément de ${increment} kg et retour à ${minReps} reps.`,
      basedOnSessionId: latest.session.id,
    };
  }
  if (allSetsAtTop && !canLoad) {
    return {
      exerciseId, targetSets: baseSets, targetReps: maxReps + 1, targetWeight: latestWeight,
      strategy: "rep_progression",
      rationale: "Le haut de plage est atteint ; pour cet exercice sans charge externe, continue à progresser par les répétitions.",
      basedOnSessionId: latest.session.id,
    };
  }
  if (averageReps >= minReps && completedAllSets) {
    return {
      exerciseId, targetSets: baseSets,
      targetReps: Math.min(maxReps, Math.max(minReps, Math.floor(averageReps) + 1)),
      targetWeight: latestWeight, strategy: "rep_progression",
      rationale: `La charge reste stable ; ajoute progressivement des répétitions dans la plage ${minReps}–${maxReps}.`,
      basedOnSessionId: latest.session.id,
    };
  }
  return {
    exerciseId, targetSets: Math.max(1, latestSets),
    targetReps: Math.max(minReps, Math.min(maxReps, latestReps)),
    targetWeight: latestWeight, strategy: "repeat_and_consolidate",
    rationale: "La performance n'a pas encore atteint le haut de plage sur toutes les séries ; conserve la charge et consolide.",
    basedOnSessionId: latest.session.id,
  };
}

function parseAiJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("Réponse IA de progression invalide.");
  return JSON.parse(cleaned.slice(start, end + 1));
}

export async function generateSportProgressionServer(context: { supabase: any; userId: string }, data: z.infer<typeof inputSchema>) {
    const { sessionId, exerciseIds } = data;

    const { data: exercises, error: exerciseError } = await context.supabase
      .from("sport_exercises")
      .select("id,name,muscle,equipment,default_sets,default_reps,default_weight")
      .eq("user_id", context.userId)
      .in("id", exerciseIds);

    if (exerciseError) throw new Error("Impossible de charger les exercices Sport.");

    const { data: sessions, error: sessionError } = await context.supabase
      .from("sport_workout_sessions")
      .select("id,program_id,workout_date,name,duration_min,sport_workout_exercises(exercise_id,session_id,position,sport_workout_sets(reps,weight,done))")
      .eq("user_id", context.userId)
      .order("workout_date", { ascending: false })
      .limit(200);

    if (sessionError) throw new Error("Impossible de charger l'historique Sport.");

    const normalizedSessions = (sessions ?? []) as unknown as WorkoutSession[];
    const recentSessions = normalizedSessions.filter((session) =>
      session.workout_exercises?.some((item) => exerciseIds.includes(item.exercise_id)),
    ).sort((a, b) => Number(b.id === sessionId) - Number(a.id === sessionId));

    const typedExercises = (exercises ?? []) as ExerciseRow[];

    const completedProgramId = normalizedSessions.find((session) => session.id === sessionId)?.program_id ?? null;
    const [{ data: savedPrograms }, { data: canonicalProgramItems }] = await Promise.all([
      context.supabase.from("user_state").select("value").eq("user_id", context.userId).eq("key", "pace.sport.programs").maybeSingle(),
      completedProgramId
        ? context.supabase.from("sport_program_items").select("exercise_id,sets").eq("program_id", completedProgramId)
        : Promise.resolve({ data: [] }),
    ]);
    const completedProgram = Array.isArray(savedPrograms?.value)
      ? (savedPrograms.value as Array<{ id?: string; items?: Array<{ exerciseId?: string; sets?: number; repRangeMin?: number; repRangeMax?: number }> }>).find((program) => program.id === completedProgramId)
      : undefined;
    const storedItems = new Map((completedProgram?.items ?? []).map((item) => [String(item.exerciseId), item]));
    const normalizedItems = new Map<string, { exercise_id: string; sets: number }>();
    for (const item of (canonicalProgramItems ?? []) as Array<{ exercise_id: string; sets: number }>) normalizedItems.set(item.exercise_id, item);
    const repRanges = new Map<string, { min: number; max: number; sets?: number }>();
    for (const exercise of typedExercises) {
      const item = storedItems.get(exercise.id);
      const normalizedItem = normalizedItems.get(exercise.id);
      const min = Math.max(1, Math.trunc(Number(item?.repRangeMin ?? 6)));
      const max = Math.max(min, Math.trunc(Number(item?.repRangeMax ?? 12)));
      repRanges.set(exercise.id, { min, max, sets: item?.sets ?? normalizedItem?.sets });
    }
    const fallback = typedExercises
      .map((exercise) => fallbackTarget(exercise.id, recentSessions, exercise, repRanges.get(exercise.id) ?? { min: 6, max: 12 }))
      .filter((target): target is ProgressionTarget => Boolean(target));

    if (!fallback.length) return { targets: [], source: "none" as const };

    // Keep deterministic local progression available, but never send workout
    // history to a cloud model without a current AI-processing grant.
    try {
      const aiConsentAllowed = await hasAiProcessingConsent(context.supabase, context.userId);
      if (!aiConsentAllowed) return { targets: fallback, source: "fallback" as const };
    } catch {
      return { targets: fallback, source: "fallback" as const };
    }


    try {
      const runtime = await getAiRuntimeConfig(context.supabase, context.userId, "coach");
      if (runtime.source === "pace") {
        const quota = await consumeCloudAiAction(context.supabase);
        if (!quota.allowed) {
          throw new Error(quota.monthly_limit > 0
            ? `Quota IA cloud mensuel atteint (${quota.used}/${quota.monthly_limit}).`
            : "Un abonnement actif est nécessaire pour utiliser l’IA cloud Pace.");
        }
      }
      const exercisePayload = typedExercises.map((exercise) => ({
        id: exercise.id,
        name: exercise.name,
        muscle: exercise.muscle,
        equipment: exercise.equipment,
        default: {
          sets: exercise.default_sets,
          reps: exercise.default_reps,
          weight: Number(exercise.default_weight ?? 0),
        },
        repRange: repRanges.get(exercise.id) ?? { min: 6, max: 12 },
        history: recentSessions
          .filter((session) => session.workout_exercises?.some((item) => item.exercise_id === exercise.id))
          .slice(0, 5)
          .map((session) => {
            const item = session.workout_exercises.find((candidate) => candidate.exercise_id === exercise.id)!;
            return {
              sessionId: session.id,
              date: session.workout_date,
              name: session.name,
              durationMin: session.duration_min,
              sets: getWorkingSets(item.sets).map((set) => ({ reps: set.reps, weight: Number(set.weight), done: set.done })),
            };
          }),
      }));

      const prompt = [
        "Tu es le moteur de surcharge progressive de Pace. Tu dois choisir la cible de la prochaine séance à partir des performances réelles.",
        "Ne demande jamais une validation à l'utilisateur. Réponds uniquement par un tableau JSON.",
        "Priorités: sécurité et progression soutenable > volume inutile. Utilise la double progression, la progression de charge par petits incréments, la progression des reps, l'ajout/retrait d'une série, la consolidation et le deload si les performances régressent.",
        "N'augmente pas la charge si la performance récente est instable, si le volume chute, ou pour un exercice au poids du corps. Pour un poids du corps, augmente d'abord les reps puis les séries.",
        "Évite de modifier simultanément poids + reps + séries sauf si l'historique justifie clairement un micro-cycle. Une cible doit être concrète, réalisable à la prochaine séance.",
        "Si toutes les séries de travail prescrites de la dernière séance atteignent le maximum de la plage de reps, augmente dès la prochaine séance d’un seul incrément : +1 kg pour les haltères ou +2,5 kg pour les autres charges externes, puis repars au minimum de la plage.",
        "Si les séries n’atteignent pas toutes le maximum, conserve la charge et ajoute 1 répétition sans dépasser le maximum. Pour le poids du corps, n’ajoute pas de charge externe et progresse d’abord en répétitions.",
        "Respecte strictement repRange.min et repRange.max transmis dans chaque objet ; ne déduis pas la plage du seul nombre de reps par défaut.",
        "Si la charge est stable mais que les reps montent, augmente les reps de 1 à 2 avant la charge.",
        "Si la récupération semble insuffisante d'après les performances et le volume, conserve ou réduis légèrement le volume plutôt que de forcer.",
        "Les valeurs doivent être des entiers pour séries/reps et un poids arrondi au 0.5 kg.",
        "Une série finale nettement plus légère (drop set/finisher) sert à terminer l'effort mais ne compte pas comme série de travail pour targetSets, targetWeight ou targetReps. Elle reste néanmoins conservée dans l'historique brut.",
        "Chaque objet doit contenir: exerciseId, targetSets, targetReps, targetWeight, strategy, rationale, basedOnSessionId.",
        "strategy doit être l'une de: load_increase, rep_progression, set_progression, deload, repeat_and_consolidate.",
        JSON.stringify(exercisePayload),
      ].join("\n");

      const result = await generateText({
        model: runtime.gateway(runtime.model),
        prompt,
        maxRetries: 1,
        maxOutputTokens: 3000,
      });

      const schema = z.array(z.object({
        exerciseId: z.string().uuid(),
        targetSets: z.number().int().min(1).max(20),
        targetReps: z.number().int().min(1).max(100),
        targetWeight: z.number().min(0).max(2000),
        strategy: z.enum(["load_increase", "rep_progression", "set_progression", "deload", "repeat_and_consolidate"]),
        rationale: z.string().min(1).max(500),
        basedOnSessionId: z.string().uuid(),
      })).max(100);

      const aiTargets = schema.parse(parseAiJson(result.text));
      const validIds = new Set(exerciseIds);
      const validSessionIds = new Set(recentSessions.map((session) => session.id));
      const fallbackById = new Map(fallback.map((target) => [target.exerciseId, target]));
      const safeTargets = aiTargets.filter((target) => validIds.has(target.exerciseId) && validSessionIds.has(target.basedOnSessionId)).map((target) => fallbackById.get(target.exerciseId) ?? target);
      if (!safeTargets.length) throw new Error("LIA n’a pas fourni de cibles valides.");

      for (const target of safeTargets) {
        await context.supabase.from("sport_progression_targets").upsert({
          user_id: context.userId,
          exercise_id: target.exerciseId,
          target_sets: target.targetSets,
          target_reps: target.targetReps,
          target_weight: Math.round(target.targetWeight * 2) / 2,
          strategy: target.strategy,
          rationale: target.rationale,
          based_on_session_id: target.basedOnSessionId,
          generated_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,exercise_id" });
      }

      if (safeTargets.length) {
        await context.supabase.from("ai_action_log").insert({
          user_id: context.userId,
          agent_type: "coach",
          action_type: "sport_progression",
          label: "Surcharge progressive automatique",
          payload: safeTargets as unknown as Json,
          status: "executed",
          executed_at: new Date().toISOString(),
        });
      }

      return { targets: safeTargets, source: "ai" as const };
    } catch (error) {
      console.warn("[sport-progression] IA indisponible, fallback déterministe", error instanceof Error ? error.message : "unknown");

      for (const target of fallback) {
        await context.supabase.from("sport_progression_targets").upsert({
          user_id: context.userId,
          exercise_id: target.exerciseId,
          target_sets: target.targetSets,
          target_reps: target.targetReps,
          target_weight: target.targetWeight,
          strategy: target.strategy,
          rationale: target.rationale,
          based_on_session_id: target.basedOnSessionId,
          generated_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,exercise_id" });
      }

      return { targets: fallback, source: "fallback" as const };
    }
}
