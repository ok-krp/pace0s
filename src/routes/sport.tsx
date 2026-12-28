import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dumbbell, Plus, Trash2, Play, Square, Check, Pencil, Calendar as CalIcon, History, Archive, ArchiveRestore } from "lucide-react";
import { PageHeader, StatCard } from "@/components/Stat";
import { useLocalState, todayKey, lastNDays } from "@/lib/storage";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SportExercisePicker } from "@/components/SportExercisePicker";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { createPrivateRealtimeChannel, supabase } from "@/integrations/supabase/client";
import { isLegalCategoryAllowed, LEGAL_VERSIONS } from "@/lib/legal";
import { generateSportProgression } from "@/lib/sport-progression.functions";
import { isLocalAiEnabled } from "@/lib/local-ai";
import { enqueueSportNormalizedOperation, readSportNormalizedOutbox, removeSportNormalizedOperation, type SportNormalizedOperation } from "@/lib/sport-normalized-outbox";

export const Route = createFileRoute("/sport")({
  head: () => ({ meta: [{ title: "Sport — Pace" }, { name: "description", content: "Exercices, programmes, séances : votre suivi sportif tout-en-un." }] }),
  component: SportPage,
});

type Exercise = { id: string; name: string; muscle: string; equipment?: string; notes?: string; defaultSets?: number; defaultReps?: number; defaultWeight?: number; restSec?: number };
type ProgramItem = { exerciseId: string; sets: number; reps: number; weight?: number; restSec?: number };
type Program = { id: string; name: string; emoji: string; days: number[]; items: ProgramItem[]; isArchived?: boolean };
async function requireCurrentSportCloudConsent(userId: string): Promise<void> {
  const { data, error } = await supabase.from("legal_consent")
    .select("opts")
    .eq("user_id", userId)
    .eq("eula_version", LEGAL_VERSIONS.eula)
    .eq("privacy_version", LEGAL_VERSIONS.privacy)
    .order("consented_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const opts = data?.opts && typeof data.opts === "object"
    ? data.opts as Record<string, unknown>
    : {};
  if (opts.sync_cloud !== true) {
    throw new Error("Le consentement « Synchronisation entre appareils » n’est plus actif sur ce compte. La modification reste locale.");
  }
}

type SportNormalizedOperationInput =
  | { kind: "save_program"; program: Program; baseSnapshot: Program | null }
  | { kind: "delete_program"; programId: string }
  | { kind: "save_exercise"; exercise: Exercise; baseSnapshot: Exercise | null }
  | { kind: "delete_exercise"; exerciseId: string }
  | { kind: "save_workout_session"; session: WorkoutSession; availableExercises: Exercise[] };
type SessionSet = { reps: number; weight: number; done: boolean };
type SessionExercise = { exerciseId: string; sets: SessionSet[]; note?: string };
type WorkoutSession = { id: string; date: string; programId?: string; name: string; startedAt: number; endedAt?: number; durationMin?: number; exercises: SessionExercise[]; notes?: string; isTemporary?: boolean; updatedAt?: string; cloudSynced?: boolean; ownerUserId?: string };
type ProgressionTarget = { exerciseId: string; targetSets: number; targetReps: number; targetWeight: number; strategy: string; rationale: string; basedOnSessionId: string };
const MUSCLES = ["Pectoraux", "Dos", "Épaules", "Biceps", "Triceps", "Jambes", "Quadriceps", "Ischios", "Fessiers", "Mollets", "Abdos", "Cardio", "Autre"];
const DAYS_LABELS = ["Dim", "Lun", "Mar", "Mer", "Jeu", "Ven", "Sam"];

function getWorkingSets(sets: SessionSet[]) {
  const done = sets.filter((set) => set.done);
  if (done.length < 3) return done;
  const maxWeight = Math.max(...done.map((set) => set.weight));
  if (maxWeight <= 0) return done;
  const last = done[done.length - 1];
  const isDropSet = last.weight > 0 && last.weight <= maxWeight * 0.85 && done.length >= 4;
  return isDropSet ? done.slice(0, -1) : done;
}

async function stableUuidFromKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function SportPage() {
  const [exs, setExs] = useLocalState<Exercise[]>("pace.sport.exercises", []);
  const [progs, setProgs] = useLocalState<Program[]>("pace.sport.programs", []);
  const [sessions, setSessions] = useLocalState<WorkoutSession[]>("pace.sport.sessions", []);
  const [active, setActive] = useLocalState<WorkoutSession | null>("pace.sport.active", null);
  const [targets, setTargets] = useState<Record<string, ProgressionTarget>>({});
  const [cloudHistoryReady, setCloudHistoryReady] = useState(false);
  const [cloudSessionIds, setCloudSessionIds] = useState<Set<string>>(new Set());
  const cloudSessionIdsRef = useRef<Set<string>>(new Set());
  const [legacyImporting, setLegacyImporting] = useState(false);
  const [cloudSaveState, setCloudSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [cloudSaveError, setCloudSaveError] = useState("");
  const cloudActiveIdRef = useRef<string | null>(null);
  const cloudSaveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const cloudSaveRevisionRef = useRef(0);
  const sportOutboxFlushingRef = useRef(false);
  const persistCloudSessionRef = useRef<((session: WorkoutSession, availableExercises: Exercise[], isTemporary?: boolean) => Promise<boolean>) | null>(null);
  const autosaveErrorRef = useRef<string | null>(null);
  const [progressionLoading, setProgressionLoading] = useState(false);
  const generateProgression = useServerFn(generateSportProgression);
  const [tab, setTab] = useState("sessions");
  const [focusEx, setFocusEx] = useState<string | null>(null);
  const openOverload = useCallback((exerciseId: string) => { setFocusEx(exerciseId); setTab("overload"); }, []);
  const todayDow = new Date().getDay();
  const activePrograms = progs.filter((program) => !program.isArchived);
  useEffect(() => {
    if (tab.startsWith("session:")) {
      const sessionId = tab.slice("session:".length);
      if (!activePrograms.some((program) => program.id === sessionId)) setTab("sessions");
    }
  }, [tab, progs]);

  const persistProgramToCloud = useCallback(async (program: Program, expectedBaseSnapshot?: Program | null) => {
    if (!isLegalCategoryAllowed("sync_cloud")) return false;
    const { data: auth, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    if (!auth.user) throw new Error("Session utilisateur indisponible.");
    const userId = auth.user.id;
    await requireCurrentSportCloudConsent(userId);
    const cleanName = program.name.trim();
    if (!cleanName) throw new Error("Donne un nom à cette séance.");
    if (program.items.some((item) => !Number.isInteger(item.sets) || item.sets <= 0 || !Number.isInteger(item.reps) || item.reps <= 0 || !Number.isFinite(item.weight ?? 0) || (item.weight ?? 0) < 0)) {
      throw new Error("Une séance contient des séries, répétitions ou charges invalides.");
    }

    const referenced = [...new Set(program.items.map((item) => item.exerciseId))];
    const exerciseRows = exs.filter((exercise) => referenced.includes(exercise.id));
    if (exerciseRows.length !== referenced.length) {
      throw new Error("Un exercice de cette séance n’existe plus dans l’onglet Exercices.");
    }
    if (exerciseRows.length) {
      const { data: existingExercises, error: existingError } = await supabase.from("sport_exercises")
        .select("id")
        .eq("user_id", userId)
        .in("id", referenced);
      if (existingError) throw existingError;
      const existingIds = new Set((existingExercises ?? []).map((row) => String(row.id)));
      const missingExercises = exerciseRows
        .filter((exercise) => !existingIds.has(exercise.id))
        .map((exercise) => ({
          id: exercise.id,
          user_id: userId,
          name: exercise.name.trim(),
          muscle: exercise.muscle,
          equipment: exercise.equipment ?? null,
          notes: exercise.notes ?? null,
          default_sets: exercise.defaultSets ?? null,
          default_reps: exercise.defaultReps ?? null,
          default_weight: exercise.defaultWeight ?? null,
          rest_sec: exercise.restSec ?? null,
        }));
      if (missingExercises.length) {
        const { error: exerciseError } = await supabase.from("sport_exercises")
          .upsert(missingExercises, { onConflict: "id" });
        if (exerciseError) throw exerciseError;
      }
      const { data: confirmedExercises, error: confirmError } = await supabase.from("sport_exercises")
        .select("id")
        .eq("user_id", userId)
        .in("id", referenced);
      if (confirmError) throw confirmError;
      const confirmedIds = new Set((confirmedExercises ?? []).map((row) => String(row.id)));
      if (referenced.some((id) => !confirmedIds.has(id))) {
        throw new Error("Un exercice de cette séance n’existe plus dans Supabase. Vérifie l’onglet Exercices puis réessaie.");
      }
    }

    const { data: existingProgram, error: lookupError } = await supabase.from("sport_programs")
      .select("id,name,emoji,days")
      .eq("user_id", userId)
      .eq("id", program.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existingProgram) {
      const baseSnapshot = expectedBaseSnapshot === undefined
        ? progs.find((item) => item.id === program.id) ?? null
        : expectedBaseSnapshot;
      const baseProgram = baseSnapshot ?? program;
      const parentMatches = (candidate: Program) =>
        String(existingProgram.name ?? "").trim() === candidate.name.trim() &&
        String(existingProgram.emoji ?? "") === String(candidate.emoji ?? "🏋️") &&
        JSON.stringify(existingProgram.days ?? []) === JSON.stringify(candidate.days ?? []);
      const remoteMatchesBase = parentMatches(baseProgram);
      const remoteMatchesTarget = parentMatches(program);
      if (!remoteMatchesBase && !remoteMatchesTarget) {
        throw new Error("Cette séance a été modifiée sur un autre appareil. Actualise la page pour récupérer la dernière version avant de l’enregistrer.");
      }

      const { data: remoteItems, error: remoteItemsError } = await supabase.from("sport_program_items")
        .select("exercise_id,position,sets,reps,weight,rest_sec")
        .eq("program_id", program.id)
        .order("position", { ascending: true });
      if (remoteItemsError) throw remoteItemsError;
      const normalizeItems = (items: ProgramItem[]) => items.map((item, position) => ({
        exercise_id: item.exerciseId,
        position,
        sets: item.sets,
        reps: item.reps,
        weight: item.weight ?? null,
        rest_sec: item.restSec ?? null,
      }));
      const remoteItemsComparable = (remoteItems ?? []).map((item) => ({
        exercise_id: String(item.exercise_id),
        position: Number(item.position),
        sets: Number(item.sets),
        reps: Number(item.reps),
        weight: item.weight == null ? null : Number(item.weight),
        rest_sec: item.rest_sec == null ? null : Number(item.rest_sec),
      }));
      const baseItemsComparable = normalizeItems(baseSnapshot?.items ?? []);
      const targetItemsComparable = normalizeItems(program.items);
      const sameItems = (left: typeof remoteItemsComparable, right: typeof remoteItemsComparable) =>
        JSON.stringify(left) === JSON.stringify(right);
      const matchesBaseItems = sameItems(remoteItemsComparable, baseItemsComparable);
      const matchesTargetItems = sameItems(remoteItemsComparable, targetItemsComparable);
      const matchesPendingPrune = targetItemsComparable.length < baseItemsComparable.length &&
        sameItems(remoteItemsComparable.slice(0, targetItemsComparable.length), targetItemsComparable) &&
        sameItems(remoteItemsComparable.slice(targetItemsComparable.length), baseItemsComparable.slice(targetItemsComparable.length));
      if (!matchesBaseItems && !matchesTargetItems && !matchesPendingPrune) {
        throw new Error("Les exercices de cette séance ont été modifiés sur un autre appareil. Actualise la page avant de réessayer.");
      }

      // An earlier attempt may already have updated the parent and then
      // failed while writing/pruning child rows. Replaying the same target is
      // idempotent; only update the parent while it still matches the base.
      if (remoteMatchesBase && !remoteMatchesTarget) {
        const { data: updated, error: updateError } = await supabase.rpc("sport_update_program", {
          p_id: program.id,
          p_name: cleanName,
          p_emoji: program.emoji || "🏋️",
          p_days: program.days,
        });
        if (updateError) throw updateError;
        if (updated !== true) throw new Error("Supabase n’a pas confirmé la mise à jour de la séance.");
      }
    } else {
      const { error: createError } = await supabase.from("sport_programs").upsert({
        id: program.id,
        user_id: userId,
        name: cleanName,
        emoji: program.emoji || "🏋️",
        days: program.days,
      }, { onConflict: "id" });
      if (createError) throw createError;
    }

    if (program.items.length) {
      const items = program.items.map((item, position) => ({
        program_id: program.id,
        exercise_id: item.exerciseId,
        position,
        sets: item.sets,
        reps: item.reps,
        weight: item.weight ?? null,
        rest_sec: item.restSec ?? null,
      }));
      const { error: itemsError } = await supabase.from("sport_program_items")
        .upsert(items, { onConflict: "program_id,position" });
      if (itemsError) throw itemsError;
      const { error: pruneError } = await supabase.from("sport_program_items")
        .delete()
        .eq("program_id", program.id)
        .gte("position", program.items.length);
      if (pruneError) throw pruneError;
    } else {
      const { error: clearItemsError } = await supabase.from("sport_program_items")
        .delete()
        .eq("program_id", program.id);
      if (clearItemsError) throw clearItemsError;
    }
    return true;
  }, [exs, progs]);

  const persistExerciseToCloud = useCallback(async (exercise: Exercise, expectedBaseSnapshot?: Exercise | null) => {
    if (!isLegalCategoryAllowed("sync_cloud")) return false;
    const cleanName = exercise.name.trim();
    const cleanMuscle = exercise.muscle.trim();
    if (!cleanName || !cleanMuscle) throw new Error("Le nom et le groupe musculaire sont obligatoires.");
    const normalized: Exercise = { ...exercise, name: cleanName, muscle: cleanMuscle };
    const { data: auth, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    if (!auth.user) throw new Error("Session utilisateur indisponible.");
    await requireCurrentSportCloudConsent(auth.user.id);
    const { data: existing, error: lookupError } = await supabase.from("sport_exercises")
      .select("id,name,muscle,equipment,notes,default_sets,default_reps,default_weight,rest_sec")
      .eq("user_id", auth.user.id)
      .eq("id", exercise.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existing) {
      const baseSnapshot = expectedBaseSnapshot === undefined
        ? exs.find((item) => item.id === exercise.id) ?? null
        : expectedBaseSnapshot;
      const comparisonSnapshot = baseSnapshot ?? normalized;
      const optionalText = (value: string | null | undefined) => value?.trim() || null;
      const optionalNumber = (value: number | null | undefined) => value == null ? null : Number(value);
      const matchesSnapshot = (snapshot: Exercise) =>
        String(existing.name ?? "").trim() === snapshot.name.trim() &&
        String(existing.muscle ?? "").trim() === snapshot.muscle.trim() &&
        optionalText(existing.equipment) === optionalText(snapshot.equipment) &&
        optionalText(existing.notes) === optionalText(snapshot.notes) &&
        optionalNumber(existing.default_sets) === optionalNumber(snapshot.defaultSets) &&
        optionalNumber(existing.default_reps) === optionalNumber(snapshot.defaultReps) &&
        optionalNumber(existing.default_weight) === optionalNumber(snapshot.defaultWeight) &&
        optionalNumber(existing.rest_sec) === optionalNumber(snapshot.restSec);
      const matchesBase = matchesSnapshot(comparisonSnapshot);
      const matchesTarget = matchesSnapshot(normalized);
      if (!matchesBase && !matchesTarget) {
        throw new Error("Cet exercice a été modifié sur un autre appareil. Actualise la page pour récupérer la dernière version avant de l’enregistrer.");
      }
      // A retry after a successful RPC is already complete; never mistake its
      // own target state for a concurrent edit and never update it twice.
      if (matchesBase && !matchesTarget) {
        const { data, error } = await supabase.rpc("sport_update_exercise", {
          p_id: exercise.id,
          p_name: normalized.name,
          p_muscle: normalized.muscle,
          p_equipment: normalized.equipment ?? undefined,
          p_notes: normalized.notes ?? undefined,
          p_default_sets: normalized.defaultSets ?? undefined,
          p_default_reps: normalized.defaultReps ?? undefined,
          p_default_weight: normalized.defaultWeight ?? undefined,
          p_rest_sec: normalized.restSec ?? undefined,
        });
        if (error) throw error;
        if (data !== true) throw new Error("Supabase n’a pas confirmé la mise à jour de l’exercice.");
      }
    } else {
      const { error } = await supabase.from("sport_exercises").upsert({
        id: normalized.id,
        user_id: auth.user.id,
        name: normalized.name,
        muscle: normalized.muscle,
        equipment: normalized.equipment ?? null,
        notes: normalized.notes ?? null,
        default_sets: normalized.defaultSets ?? null,
        default_reps: normalized.defaultReps ?? null,
        default_weight: normalized.defaultWeight ?? null,
        rest_sec: normalized.restSec ?? null,
      }, { onConflict: "id" });
      if (error) throw error;
    }
    return true;
  }, [exs]);

  const deleteProgramFromCloud = useCallback(async (programId: string) => {
    const { data: auth, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    if (!auth.user) throw new Error("Session utilisateur indisponible.");
    await requireCurrentSportCloudConsent(auth.user.id);
    const { data, error } = await supabase.rpc("sport_delete_program", { p_id: programId });
    if (error) throw error;
    if (data !== true) {
      const { data: remaining, error: lookupError } = await supabase.from("sport_programs")
        .select("id").eq("user_id", auth.user.id).eq("id", programId).maybeSingle();
      if (lookupError) throw lookupError;
      if (remaining) throw new Error("Supabase n’a pas confirmé la suppression de la séance.");
    }
  }, []);

  const deleteExerciseFromCloud = useCallback(async (exerciseId: string) => {
    const { data: auth, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    if (!auth.user) throw new Error("Session utilisateur indisponible.");
    await requireCurrentSportCloudConsent(auth.user.id);
    const { data, error } = await supabase.rpc("sport_delete_exercise", { p_id: exerciseId });
    if (error) throw error;
    if (data !== true) {
      const { data: remaining, error: lookupError } = await supabase.from("sport_exercises")
        .select("id").eq("user_id", auth.user.id).eq("id", exerciseId).maybeSingle();
      if (lookupError) throw lookupError;
      if (remaining) throw new Error("Supabase n’a pas confirmé la suppression de l’exercice.");
    }
  }, []);

  const flushSportNormalizedOutbox = useCallback(async (requestedUserId?: string): Promise<boolean> => {
    if (sportOutboxFlushingRef.current || !navigator.onLine || !isLegalCategoryAllowed("sync_cloud")) return false;
    sportOutboxFlushingRef.current = true;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      const userId = sessionData.session?.user.id;
      if (!userId || (requestedUserId && requestedUserId !== userId)) return false;
      while (true) {
        if (!navigator.onLine || !isLegalCategoryAllowed("sync_cloud")) return false;
        const operation = readSportNormalizedOutbox(userId)[0];
        if (!operation) return true;
        const { data: currentSession, error: currentSessionError } = await supabase.auth.getSession();
        if (currentSessionError) throw currentSessionError;
        if (currentSession.session?.user.id !== userId) return false;
        try {
          switch (operation.kind) {
            case "save_program":
              await persistProgramToCloud(operation.program as Program, operation.baseSnapshot as Program | null);
              break;
            case "delete_program":
              await deleteProgramFromCloud(operation.programId);
              break;
            case "save_exercise":
              await persistExerciseToCloud(operation.exercise as Exercise, operation.baseSnapshot as Exercise | null);
              break;
            case "delete_exercise":
              await deleteExerciseFromCloud(operation.exerciseId);
              break;
            case "save_workout_session": {
              const persist = persistCloudSessionRef.current;
              if (!persist) throw new Error("Le moteur de sauvegarde Sport n’est pas encore initialisé.");
              const saved = await persist(
                operation.session as WorkoutSession,
                operation.availableExercises as Exercise[],
                false,
              );
              if (!saved) throw new Error("Le consentement cloud ne permet pas de synchroniser cette séance.");
              break;
            }
          }
        } catch (error) {
          console.warn("[sport] normalized outbox item remains pending", {
            kind: operation.kind,
            reason: error instanceof Error ? error.message : "unknown",
          });
          return false;
        }
        removeSportNormalizedOperation(userId, operation.id);
      }
    } catch (error) {
      console.warn("[sport] normalized outbox flush failed", error instanceof Error ? error.message : "unknown");
      return false;
    } finally {
      sportOutboxFlushingRef.current = false;
    }
  }, [deleteExerciseFromCloud, deleteProgramFromCloud, persistExerciseToCloud, persistProgramToCloud]);

  const enqueueSportOperation = useCallback(async (operation: SportNormalizedOperationInput): Promise<boolean> => {
    const { data: sessionData, error } = await supabase.auth.getSession();
    if (error) throw error;
    const userId = sessionData.session?.user.id;
    if (!userId) return false;
    enqueueSportNormalizedOperation(userId, {
      ...operation,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    } as SportNormalizedOperation);
    return flushSportNormalizedOutbox(userId);
  }, [flushSportNormalizedOutbox]);

  useEffect(() => {
    const flush = () => { void flushSportNormalizedOutbox(); };
    const onVisible = () => { if (document.visibilityState === "visible") flush(); };
    const auth = supabase.auth.onAuthStateChange(() => { queueMicrotask(flush); });
    window.addEventListener("online", flush);
    window.addEventListener("pageshow", flush);
    window.addEventListener("pace.legal.changed", flush);
    window.addEventListener("pace.account.scope.changed", flush);
    document.addEventListener("visibilitychange", onVisible);
    flush();
    return () => {
      auth.data.subscription.unsubscribe();
      window.removeEventListener("online", flush);
      window.removeEventListener("pageshow", flush);
      window.removeEventListener("pace.legal.changed", flush);
      window.removeEventListener("pace.account.scope.changed", flush);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [flushSportNormalizedOutbox]);

  const saveExerciseFromUi = useCallback(async (exercise: Exercise) => {
    const cleanName = exercise.name.trim();
    const cleanMuscle = exercise.muscle.trim();
    if (!cleanName || !cleanMuscle) throw new Error("Le nom et le groupe musculaire sont obligatoires.");
    const normalized: Exercise = { ...exercise, name: cleanName, muscle: cleanMuscle };
    const baseSnapshot = exs.find((item) => item.id === exercise.id) ?? null;
    setExs((previous) => {
      const index = previous.findIndex((item) => item.id === normalized.id);
      if (index >= 0) {
        const updated = [...previous];
        updated[index] = normalized;
        return updated;
      }
      return [...previous, normalized];
    });
    if (!isLegalCategoryAllowed("sync_cloud")) {
      toast.success("Exercice enregistré sur cet appareil.");
      return;
    }
    try {
      const synchronized = await enqueueSportOperation({ kind: "save_exercise", exercise: normalized, baseSnapshot });
      toast.success(synchronized ? "Exercice enregistré et synchronisé." : "Exercice enregistré localement ; synchronisation en attente de connexion.");
    } catch (error) {
      toast.error("Exercice conservé localement, synchronisation en attente.", {
        description: error instanceof Error ? error.message : "La file locale n’a pas pu être enregistrée.",
      });
    }
  }, [enqueueSportOperation, exs, setExs]);

  const deleteExerciseFromUi = useCallback(async (exercise: Exercise) => {
    const references = progs.filter((program) => program.items.some((item) => item.exerciseId === exercise.id));
    if (references.length) throw new Error("Cet exercice est utilisé dans " + references.map((program) => program.name).join(", ") + ". Retire-le d’abord de ces séances.");
    const historicalReferences = sessions.filter((session) => session.exercises.some((item) => item.exerciseId === exercise.id));
    if (historicalReferences.length) {
      throw new Error("Cet exercice apparaît dans l’historique de " + historicalReferences.length + " séance(s). Il ne peut pas être supprimé sans perdre les références de cet historique.");
    }
    if (isLegalCategoryAllowed("sync_cloud")) {
      if (!navigator.onLine) {
        throw new Error("Connecte-toi pour vérifier que cet exercice n’est plus utilisé dans un programme ou l’historique avant de le supprimer.");
      }
      const { data: auth, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      if (!auth.user) throw new Error("Session utilisateur indisponible.");
      await requireCurrentSportCloudConsent(auth.user.id);
      const [
        { data: programReferences, error: programReferencesError },
        { data: workoutReferences, error: workoutReferencesError },
      ] = await Promise.all([
        supabase.from("sport_program_items").select("program_id").eq("exercise_id", exercise.id).limit(1),
        supabase.from("sport_workout_exercises").select("session_id").eq("exercise_id", exercise.id).limit(1),
      ]);
      if (programReferencesError) throw programReferencesError;
      if (workoutReferencesError) throw workoutReferencesError;
      if (programReferences?.length) {
        throw new Error("Cet exercice est encore utilisé dans un programme enregistré sur un autre appareil. Retire-le d’abord de ce programme.");
      }
      if (workoutReferences?.length) {
        throw new Error("Cet exercice est encore référencé par l’historique d’entraînement synchronisé et ne peut pas être supprimé.");
      }
    }
    setExs((previous) => previous.filter((item) => item.id !== exercise.id));
    if (!isLegalCategoryAllowed("sync_cloud")) {
      toast.success("Exercice supprimé sur cet appareil.");
      return;
    }
    try {
      const synchronized = await enqueueSportOperation({ kind: "delete_exercise", exerciseId: exercise.id });
      toast.success(synchronized ? "Exercice supprimé et synchronisé." : "Exercice supprimé localement ; synchronisation en attente.");
    } catch (error) {
      toast.error("Exercice conservé localement ; synchronisation en attente.", {
        description: error instanceof Error ? error.message : "La file locale n’a pas pu être enregistrée.",
      });
    }
  }, [enqueueSportOperation, progs, sessions, setExs]);

  const saveProgramFromUi = useCallback(async (program: Program) => {
    const baseSnapshot = progs.find((item) => item.id === program.id) ?? null;
    const normalizedProgram: Program = {
      ...program,
      name: program.name.trim(),
      emoji: program.emoji || "🏋️",
      days: [...new Set(program.days)],
    };
    setProgs((previous) => {
      const index = previous.findIndex((item) => item.id === normalizedProgram.id);
      if (index >= 0) {
        const updated = [...previous];
        updated[index] = normalizedProgram;
        return updated;
      }
      return [...previous, normalizedProgram];
    });
    if (!isLegalCategoryAllowed("sync_cloud")) {
      toast.success("Séance enregistrée sur cet appareil. Active la synchronisation cloud pour la partager.");
      return;
    }
    try {
      const synchronized = await enqueueSportOperation({ kind: "save_program", program: normalizedProgram, baseSnapshot });
      toast.success(synchronized ? "Séance enregistrée et synchronisée." : "Séance enregistrée localement ; synchronisation en attente de connexion.");
    } catch (error) {
      toast.error("Séance conservée localement, synchronisation en attente.", {
        description: error instanceof Error ? error.message : "La file locale n’a pas pu être enregistrée.",
      });
    }
  }, [enqueueSportOperation, progs, setProgs]);

  const deleteProgramFromUi = useCallback(async (programId: string) => {
    setProgs((previous) => previous.filter((item) => item.id !== programId));
    if (!isLegalCategoryAllowed("sync_cloud")) {
      toast.success("Séance supprimée sur cet appareil.");
      return;
    }
    try {
      const synchronized = await enqueueSportOperation({ kind: "delete_program", programId });
      toast.success(synchronized ? "Séance supprimée et synchronisée." : "Séance supprimée localement ; synchronisation en attente.");
    } catch (error) {
      toast.error("Séance supprimée localement, synchronisation en attente.", {
        description: error instanceof Error ? error.message : "La file locale n’a pas pu être enregistrée.",
      });
    }
  }, [enqueueSportOperation, setProgs]);

  const loadCloudSportHistory = useCallback(async () => {
    const { data: userData, error: authError } = await supabase.auth.getUser();
    if (authError || !userData.user) return;

    const [{ data: cloudSessions, error: sessionError }, { data: cloudTargets, error: targetError }] = await Promise.all([
      supabase.from("sport_workout_sessions")
        .select("id,program_id,name,workout_date,started_at,ended_at,duration_min,notes,is_temporary,updated_at,sport_workout_exercises(id,exercise_id,position,note,sport_workout_sets(id,set_number,reps,weight,done))")
        .eq("user_id", userData.user.id)
        .order("workout_date", { ascending: false })
        .limit(200),
      supabase.from("sport_progression_targets")
        .select("exercise_id,target_sets,target_reps,target_weight,strategy,rationale,based_on_session_id")
        .eq("user_id", userData.user.id),
    ]);

    if (!sessionError && cloudSessions) {
      const mapped = (cloudSessions as unknown as Array<Record<string, unknown>>).map((row) => ({
        id: String(row.id),
        date: String(row.workout_date),
        programId: row.program_id ? String(row.program_id) : undefined,
        name: String(row.name),
        startedAt: Date.parse(String(row.started_at)),
        endedAt: row.ended_at ? Date.parse(String(row.ended_at)) : undefined,
        durationMin: row.duration_min == null ? undefined : Number(row.duration_min),
        notes: row.notes ? String(row.notes) : undefined,
        isTemporary: Boolean(row.is_temporary) && !row.ended_at,
        updatedAt: row.updated_at ? String(row.updated_at) : undefined,
        cloudSynced: true,
        exercises: (Array.isArray(row.sport_workout_exercises) ? row.sport_workout_exercises : []).map((exercise) => {
          const item = exercise as Record<string, unknown>;
          return {
            exerciseId: String(item.exercise_id),
            note: item.note ? String(item.note) : undefined,
            sets: (Array.isArray(item.sport_workout_sets) ? item.sport_workout_sets : [])
              .map((set) => {
                const value = set as Record<string, unknown>;
                return {
                  setNumber: Number(value.set_number ?? 0),
                  reps: Number(value.reps ?? 0),
                  weight: Number(value.weight ?? 0),
                  done: Boolean(value.done),
                };
              })
              .sort((a, b) => a.setNumber - b.setNumber)
              .map(({ reps, weight, done }) => ({ reps, weight, done })),
          };
        }),
      })).filter((session) => Number.isFinite(session.startedAt));

      const nextCloudSessionIds = new Set(mapped.map((session) => session.id));
      const previousCloudSessionIds = cloudSessionIdsRef.current;
      const completed = mapped.filter((session) => !session.isTemporary);
      setSessions((current) => {
        const byId = new Map<string, WorkoutSession>();
        // Keep legacy/local-only sessions, but do not retain a cloud-owned row
        // that disappeared from the latest canonical snapshot (remote delete).
        for (const session of current) {
          if (!session.isTemporary && !session.cloudSynced && !session.updatedAt && !previousCloudSessionIds.has(session.id)) {
            byId.set(session.id, session);
          }
        }
        for (const session of completed) byId.set(session.id, session);
        return [...byId.values()].sort((a, b) => b.date.localeCompare(a.date) || b.startedAt - a.startedAt);
      });
      cloudSessionIdsRef.current = nextCloudSessionIds;
      setCloudSessionIds(nextCloudSessionIds);

      const remoteActive = mapped
        .filter((session) => session.isTemporary && !session.endedAt)
        .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || b.startedAt - a.startedAt)[0];

      if (remoteActive) {
        cloudActiveIdRef.current = remoteActive.id;
        // Hydrate only an empty local slot. Never overwrite live edits on this device.
        setActive((current) => current ? current : remoteActive);
      } else if (cloudActiveIdRef.current) {
        const previousRemoteId = cloudActiveIdRef.current;
        cloudActiveIdRef.current = null;
        setActive((current) => current?.id === previousRemoteId ? null : current);
      }
    }

    if (!targetError && cloudTargets) {
      setTargets(Object.fromEntries((cloudTargets as Array<Record<string, unknown>>).map((row) => [String(row.exercise_id), {
        exerciseId: String(row.exercise_id),
        targetSets: Number(row.target_sets),
        targetReps: Number(row.target_reps),
        targetWeight: Number(row.target_weight),
        strategy: String(row.strategy),
        rationale: String(row.rationale ?? ""),
        basedOnSessionId: String(row.based_on_session_id ?? ""),
      }])));
    }
    setCloudHistoryReady(!sessionError);
  }, [setSessions, setActive]);

  useEffect(() => { void loadCloudSportHistory(); }, [loadCloudSportHistory]);

  useEffect(() => {
    let cancelled = false;
    let channel: ReturnType<typeof createPrivateRealtimeChannel> | null = null;
    let connecting = false;
    let generation = 0;
    let refreshTimer: number | null = null;
    let fallbackTimer: number | null = null;

    const clearRefresh = () => {
      if (refreshTimer) window.clearTimeout(refreshTimer);
      refreshTimer = null;
    };
    const ensureFallback = () => {
      if (fallbackTimer !== null || cancelled || !isLegalCategoryAllowed("sync_cloud")) return;
      // The private Broadcast is the primary signal. Keep a low-frequency
      // reconciliation while this route is open so missed events and older
      // clients still converge without the previous 15-second database poll.
      fallbackTimer = window.setInterval(() => {
        if (!cancelled && document.visibilityState === "visible") {
          void loadCloudSportHistory();
        }
      }, 60_000);
    };
    const stopRealtime = () => {
      generation += 1;
      connecting = false;
      const previous = channel;
      channel = null;
      if (previous) void supabase.removeChannel(previous);
      if (fallbackTimer !== null) window.clearInterval(fallbackTimer);
      fallbackTimer = null;
    };
    const scheduleRefresh = () => {
      if (cancelled || document.visibilityState !== "visible") return;
      clearRefresh();
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (!cancelled) void loadCloudSportHistory();
      }, 150);
    };
    const connect = async () => {
      if (
        cancelled ||
        connecting ||
        channel ||
        !navigator.onLine ||
        !isLegalCategoryAllowed("sync_cloud")
      ) {
        return;
      }

      connecting = true;
      const attempt = ++generation;
      try {
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        const session = sessionData.session;
        if (cancelled || attempt !== generation || sessionError || !session?.access_token) {
          connecting = false;
          ensureFallback();
          return;
        }

        const { data: userData, error: userError } = await supabase.auth.getUser();
        if (
          cancelled ||
          attempt !== generation ||
          userError ||
          !userData.user ||
          userData.user.id !== session.user.id
        ) {
          connecting = false;
          ensureFallback();
          return;
        }

        await supabase.realtime.setAuth(session.access_token);
        if (cancelled || attempt !== generation) {
          connecting = false;
          return;
        }

        const nextChannel = createPrivateRealtimeChannel(`pace-user-state:${userData.user.id}`);
        channel = nextChannel;
        connecting = false;
        nextChannel
          .on("broadcast", { event: "user_state_changed" }, (message) => {
            if (cancelled) return;
            const payload = message.payload as { key?: unknown } | undefined;
            const key = typeof payload?.key === "string"
              ? payload.key.startsWith("lt.") ? `pace.${payload.key.slice(3)}` : payload.key
              : "";
            if (key === "pace.sport.sessions") scheduleRefresh();
          })
          .on("broadcast", { event: "sport_data_changed" }, () => {
            scheduleRefresh();
          })
          .subscribe((status, error) => {
            if (cancelled || attempt !== generation || channel !== nextChannel) return;
            if (status === "SUBSCRIBED") {
              void loadCloudSportHistory();
              ensureFallback();
              return;
            }
            if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
              channel = null;
              void supabase.removeChannel(nextChannel);
              ensureFallback();
              console.warn("[sport] Realtime indisponible; reprise par rafraîchissement", {
                status,
                message: error instanceof Error ? error.message : undefined,
              });
            }
          });
      } catch (error) {
        connecting = false;
        ensureFallback();
        console.warn("[sport] connexion Realtime impossible", error);
      }
    };

    const onOnline = () => {
      scheduleRefresh();
      void connect();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        scheduleRefresh();
        void connect();
      }
    };
    const onLegalChanged = () => {
      if (isLegalCategoryAllowed("sync_cloud")) {
        ensureFallback();
        void connect();
        scheduleRefresh();
      } else {
        stopRealtime();
      }
    };
    const auth = supabase.auth.onAuthStateChange(() => {
      stopRealtime();
      queueMicrotask(() => {
        if (!cancelled) {
          ensureFallback();
          void connect();
        }
      });
    });

    ensureFallback();
    void connect();
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("pace.legal.changed", onLegalChanged);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearRefresh();
      stopRealtime();
      auth.data.subscription.unsubscribe();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("pace.legal.changed", onLegalChanged);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadCloudSportHistory]);

  // Exercises and programs are canonical user_state domains. The global
  // cloud-sync engine hydrates them with conflict handling and full-snapshot
  // replacement; a second route-level merge would resurrect remote deletions.

  const lastPerformance = useCallback((exerciseId: string) => {
    const previous = sessions.filter((session) => session.exercises.some((item) => item.exerciseId === exerciseId)).sort((a, b) => b.date.localeCompare(a.date))[0];
    const exercise = previous?.exercises.find((item) => item.exerciseId === exerciseId);
    const done = exercise?.sets.filter((set) => set.done) ?? [];
    return done.length ? { sets: done.map((set) => ({ ...set })), sessionId: previous!.id } : null;
  }, [sessions]);

  const persistCloudSession = useCallback(async (
    session: WorkoutSession,
    availableExercises: Exercise[],
    isTemporary = false,
  ) => {
    if (!isLegalCategoryAllowed("sync_cloud")) {
      return false;
    }
    const { data: userData, error: authError } = await supabase.auth.getUser();
    if (authError) throw authError;
    if (!userData.user) throw new Error("Aucun utilisateur Supabase connecté.");
    if (!session.ownerUserId) {
      throw new Error("Le propriétaire de cette séance n’est pas connu. Importe-la manuellement après avoir vérifié qu’elle appartient à ce compte.");
    }
    if (session.ownerUserId !== userData.user.id) {
      throw new Error("Cette séance appartient à un autre compte. Change de compte ou importe-la manuellement après vérification.");
    }

    const userId = userData.user.id;
    await requireCurrentSportCloudConsent(userId);
    const normalizedExercises = session.exercises.map((exercise) => ({
      ...exercise,
      sets: exercise.sets.map((set) => ({
        ...set,
        reps: Math.max(1, Math.trunc(Number(set.reps) || 1)),
        weight: Math.max(0, Number(set.weight) || 0),
      })),
    }));
    const normalizedSession: WorkoutSession = { ...session, exercises: normalizedExercises };
    const exerciseIds = [...new Set(normalizedExercises.map((exercise) => exercise.exerciseId))];

    if (exerciseIds.length) {
      const { data: existingExercises, error: existingExercisesError } = await supabase
        .from("sport_exercises")
        .select("id")
        .eq("user_id", userId)
        .in("id", exerciseIds);
      if (existingExercisesError) throw existingExercisesError;

      const existingIds = new Set((existingExercises ?? []).map((row) => String(row.id)));
      const missingExercises = availableExercises
        .filter((exercise) => exerciseIds.includes(exercise.id) && !existingIds.has(exercise.id))
        .map((exercise) => ({
          id: exercise.id,
          user_id: userId,
          name: exercise.name,
          muscle: exercise.muscle,
          equipment: exercise.equipment ?? null,
          notes: exercise.notes ?? null,
          default_sets: exercise.defaultSets ?? null,
          default_reps: exercise.defaultReps ?? null,
          default_weight: exercise.defaultWeight ?? null,
          rest_sec: exercise.restSec ?? null,
        }));

      if (missingExercises.length) {
        // Idempotent for parallel autosaves or concurrent first-time saves.
        const { error: exerciseSyncError } = await supabase
          .from("sport_exercises")
          .upsert(missingExercises, { onConflict: "id" });
        if (exerciseSyncError) throw exerciseSyncError;
      }

      const { data: confirmedExercises, error: confirmExercisesError } = await supabase
        .from("sport_exercises")
        .select("id")
        .eq("user_id", userId)
        .in("id", exerciseIds);
      if (confirmExercisesError) throw confirmExercisesError;
      const confirmedIds = new Set((confirmedExercises ?? []).map((row) => String(row.id)));
      const unresolved = exerciseIds.filter((id) => !confirmedIds.has(id));
      if (unresolved.length) {
        throw new Error("Un ou plusieurs exercices n'existent pas dans Supabase. Vérifie l'onglet Exercices puis réessaie.");
      }
    }

    let programId = normalizedSession.programId ?? null;
    if (programId) {
      const { data: program, error: programError } = await supabase
        .from("sport_programs")
        .select("id")
        .eq("user_id", userId)
        .eq("id", programId)
        .maybeSingle();
      if (programError) throw programError;
      if (!program) {
        // Legacy routines may have been stored only in user_state. Normalize
        // their parent and ordered items before linking the workout session.
        const localProgram = progs.find((item) => item.id === programId);
        if (localProgram) await persistProgramToCloud(localProgram);
        const { data: confirmedProgram, error: confirmProgramError } = await supabase
          .from("sport_programs")
          .select("id")
          .eq("user_id", userId)
          .eq("id", programId)
          .maybeSingle();
        if (confirmProgramError) throw confirmProgramError;
        if (!confirmedProgram) programId = null;
      }
    }

    const { data: savedSession, error: sessionError } = await supabase
      .from("sport_workout_sessions")
      .upsert({
        id: normalizedSession.id,
        user_id: userId,
        program_id: programId,
        name: normalizedSession.name,
        workout_date: normalizedSession.date,
        started_at: new Date(normalizedSession.startedAt).toISOString(),
        ended_at: isTemporary || !normalizedSession.endedAt ? null : new Date(normalizedSession.endedAt).toISOString(),
        duration_min: isTemporary ? null : normalizedSession.durationMin ?? null,
        notes: normalizedSession.notes ?? null,
        is_temporary: isTemporary,
      }, { onConflict: "id" })
      .select("id,is_temporary,updated_at")
      .single();
    if (sessionError) throw sessionError;
    if (!savedSession?.id || String(savedSession.id) !== normalizedSession.id) {
      throw new Error("Supabase n'a pas confirmé l'enregistrement de la séance.");
    }

    cloudActiveIdRef.current = isTemporary ? normalizedSession.id : null;

    try {
      const { data: previousWorkoutExercises, error: previousExercisesError } = await supabase
        .from("sport_workout_exercises")
        .select("id")
        .eq("session_id", normalizedSession.id);
      if (previousExercisesError) throw previousExercisesError;

      const workoutExercises = await Promise.all(normalizedExercises.map(async (exercise, position) => ({
        id: await stableUuidFromKey(`${normalizedSession.id}:exercise:${exercise.exerciseId}:position:${position}`),
        session_id: normalizedSession.id,
        exercise_id: exercise.exerciseId,
        position,
        note: exercise.note ?? null,
      })));

      if (workoutExercises.length) {
        const { data: savedExercises, error: exerciseError } = await supabase
          .from("sport_workout_exercises")
          .upsert(workoutExercises, { onConflict: "id" })
          .select("id");
        if (exerciseError) throw exerciseError;
        if ((savedExercises ?? []).length !== workoutExercises.length) {
          throw new Error("Supabase n'a pas confirmé tous les exercices de la séance.");
        }
      }

      const sets = (await Promise.all(normalizedExercises.map(async (exercise, exerciseIndex) => {
        const workoutExerciseId = workoutExercises[exerciseIndex].id;
        return Promise.all(exercise.sets.map(async (set, setIndex) => ({
          id: await stableUuidFromKey(`${normalizedSession.id}:exercise:${exercise.exerciseId}:position:${exerciseIndex}:set:${setIndex + 1}`),
          workout_exercise_id: workoutExerciseId,
          set_number: setIndex + 1,
          reps: set.reps,
          weight: set.weight,
          done: set.done,
        })));
      }))).flat();

      if (sets.length) {
        const { data: savedSets, error: setError } = await supabase
          .from("sport_workout_sets")
          .upsert(sets, { onConflict: "id" })
          .select("id");
        if (setError) throw setError;
        if ((savedSets ?? []).length !== sets.length) {
          throw new Error("Supabase n'a pas confirmé toutes les séries de la séance.");
        }
      }

      // Do not prune while the workout is temporary: another device may still
      // be editing its copy. Cleanup is performed only on finalization.
      if (!isTemporary) {
        const previousIds = (previousWorkoutExercises ?? []).map((row) => String(row.id));
        const allExerciseRowIds = [...new Set([...previousIds, ...workoutExercises.map((row) => row.id)])];
        if (allExerciseRowIds.length) {
          const { data: previousSets, error: previousSetsError } = await supabase
            .from("sport_workout_sets")
            .select("id")
            .in("workout_exercise_id", allExerciseRowIds);
          if (previousSetsError) throw previousSetsError;

          const desiredSetIds = new Set(sets.map((set) => set.id));
          const obsoleteSetIds = (previousSets ?? [])
            .map((row) => String(row.id))
            .filter((id) => !desiredSetIds.has(id));
          if (obsoleteSetIds.length) {
            const { error: removeSetsError } = await supabase
              .from("sport_workout_sets")
              .delete()
              .in("id", obsoleteSetIds);
            if (removeSetsError) throw removeSetsError;
          }
        }

        const desiredExerciseIds = new Set(workoutExercises.map((row) => row.id));
        const obsoleteExerciseIds = (previousWorkoutExercises ?? [])
          .map((row) => String(row.id))
          .filter((id) => !desiredExerciseIds.has(id));
        if (obsoleteExerciseIds.length) {
          const { error: removeExercisesError } = await supabase
            .from("sport_workout_exercises")
            .delete()
            .in("id", obsoleteExerciseIds);
          if (removeExercisesError) throw removeExercisesError;
        }
      }

      // Child rows are written after the parent session. Touch the parent only
      // once the complete snapshot is durable so the account-scoped Broadcast
      // cannot make another device read a half-written workout.
      const { data: confirmedTouch, error: touchError } = await supabase
        .from("sport_workout_sessions")
        .update({ updated_at: new Date().toISOString() })
        .eq("id", normalizedSession.id)
        .eq("user_id", userId)
        .select("id")
        .single();
      if (touchError) throw touchError;
      if (!confirmedTouch?.id || String(confirmedTouch.id) !== normalizedSession.id) {
        throw new Error("La séance n'a pas été confirmée après l'enregistrement de ses exercices et séries.");
      }
    } catch (error) {
      // Preserve a recoverable active record if finalization is only partially successful.
      if (!isTemporary) {
        await supabase.from("sport_workout_sessions")
          .update({ is_temporary: true, ended_at: null, duration_min: null })
          .eq("id", normalizedSession.id)
          .eq("user_id", userId);
        cloudActiveIdRef.current = normalizedSession.id;
      }
      throw error;
    }
    return true;
  }, [persistProgramToCloud, progs]);
  // The normalized outbox is declared before the session writer in this
  // component. Initialize its writer ref in an effect, then retry any durable
  // queued workout after the writer is available.
  useEffect(() => {
    persistCloudSessionRef.current = persistCloudSession;
    void flushSportNormalizedOutbox();
  }, [persistCloudSession, flushSportNormalizedOutbox]);

  // Older completed workouts may still exist only in this device's local state.
  // Never upload them silently: localStorage is not account-scoped, so the user
  // must explicitly confirm that these local records belong to the signed-in account.
  const localOnlySessions = useMemo(
    () => sessions.filter((session) => !session.isTemporary && !cloudSessionIds.has(session.id)),
    [sessions, cloudSessionIds],
  );

  const importLocalSessions = useCallback(async () => {
    if (legacyImporting || !localOnlySessions.length) return;
    if (!isLegalCategoryAllowed("sync_cloud")) {
      toast.error("Active d’abord « Synchronisation entre appareils » pour importer ces séances dans le compte cloud.");
      return;
    }
    const confirmed = window.confirm(
      "Importer " + localOnlySessions.length + " séance(s) présentes uniquement sur cet appareil vers le compte PaceOS actuellement connecté ? Vérifie que ces données appartiennent bien à ce compte. Les séances déjà présentes dans Supabase ne seront pas dupliquées.",
    );
    if (!confirmed) return;

    setLegacyImporting(true);
    let imported = 0;
    try {
      const { data: auth, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      if (!auth.user) throw new Error("Session utilisateur indisponible.");
      const confirmedOwnerUserId = auth.user.id;
      for (const session of localOnlySessions) {
        const cloudSaved = await persistCloudSession({ ...session, ownerUserId: confirmedOwnerUserId, isTemporary: false }, exs, false);
        if (!cloudSaved) throw new Error("Le consentement cloud a été désactivé pendant l’importation.");
        imported += 1;
        setCloudSessionIds((current) => new Set([...current, session.id]));
        cloudSessionIdsRef.current = new Set([...cloudSessionIdsRef.current, session.id]);
        setSessions((current) => current.map((item) => item.id === session.id ? { ...item, cloudSynced: true } : item));
      }
      await loadCloudSportHistory();
      toast.success(imported + " séance(s) importée(s) et confirmée(s) dans Supabase.");
    } catch (error) {
      toast.error("Import interrompu après " + imported + " séance(s).", {
        description: error instanceof Error ? error.message : "Erreur réseau inconnue.",
      });
    } finally {
      setLegacyImporting(false);
    }
  }, [legacyImporting, localOnlySessions, persistCloudSession, exs, loadCloudSportHistory]);

  const enqueueCloudSessionSave = useCallback((
    session: WorkoutSession,
    availableExercises: Exercise[],
    isTemporary: boolean,
  ) => {
    const operation = cloudSaveQueueRef.current
      .catch(() => undefined)
      .then(() => persistCloudSession(session, availableExercises, isTemporary));
    cloudSaveQueueRef.current = operation;
    return operation;
  }, [persistCloudSession]);

  const enqueueCompletedWorkoutRetry = useCallback(async (
    session: WorkoutSession,
    availableExercises: Exercise[],
  ): Promise<{ queued: boolean; synchronized: boolean }> => {
    if (!isLegalCategoryAllowed("sync_cloud")) return { queued: false, synchronized: false };
    const { data: sessionData, error } = await supabase.auth.getSession();
    if (error) throw error;
    const userId = sessionData.session?.user.id;
    if (!userId || !session.ownerUserId || session.ownerUserId !== userId) {
      return { queued: false, synchronized: false };
    }

    enqueueSportNormalizedOperation(userId, {
      id: crypto.randomUUID(),
      kind: "save_workout_session",
      session: { ...session, isTemporary: false },
      availableExercises: availableExercises.filter((exercise) =>
        session.exercises.some((item) => item.exerciseId === exercise.id)
      ),
      createdAt: new Date().toISOString(),
    });
    return { queued: true, synchronized: await flushSportNormalizedOutbox(userId) };
  }, [flushSportNormalizedOutbox]);

  useEffect(() => {
    if (!active) {
      cloudSaveRevisionRef.current += 1;
      return;
    }

    const snapshot = active;
    const revision = ++cloudSaveRevisionRef.current;
    const timer = window.setTimeout(() => {
      const operation = cloudSaveQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (revision !== cloudSaveRevisionRef.current) return;
          setCloudSaveState("saving");
          setCloudSaveError("");
          return await persistCloudSession(snapshot, exs, true);
        });
      cloudSaveQueueRef.current = operation;
      void operation.then((cloudSaved) => {
        if (revision !== cloudSaveRevisionRef.current) return;
        autosaveErrorRef.current = null;
        setCloudSaveState(cloudSaved ? "saved" : "idle");
        setCloudSaveError("");
      }).catch((error) => {
        if (revision !== cloudSaveRevisionRef.current) return;
        const message = error instanceof Error ? error.message : "Erreur réseau inconnue.";
        setCloudSaveState("error");
        setCloudSaveError(message);
        if (autosaveErrorRef.current !== message) {
          autosaveErrorRef.current = message;
          toast.error("Séance non synchronisée", { description: message });
        }
      });
    }, 650);

    return () => window.clearTimeout(timer);
  }, [active, exs, persistCloudSession]);


  useEffect(() => {
    if (!active || cloudSaveState !== "error") return;
    const retryActiveSave = () => {
      if (!navigator.onLine || !active) return;
      setCloudSaveState("saving");
      setCloudSaveError("");
      void enqueueCloudSessionSave(active, exs, true).then((cloudSaved) => {
        setCloudSaveState(cloudSaved ? "saved" : "idle");
        setCloudSaveError("");
        autosaveErrorRef.current = null;
      }).catch((error) => {
        const message = error instanceof Error ? error.message : "Erreur réseau inconnue.";
        setCloudSaveState("error");
        setCloudSaveError(message);
      });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retryActiveSave();
    };
    window.addEventListener("online", retryActiveSave);
    window.addEventListener("pageshow", retryActiveSave);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", retryActiveSave);
      window.removeEventListener("pageshow", retryActiveSave);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, cloudSaveState, exs, enqueueCloudSessionSave]);

  const todayPrograms = progs.filter((p) => !p.isArchived && p.days.includes(todayDow));
  const startSession = async (program?: Program) => {
    let ownerUserId: string | undefined;
    try {
      const { data: sessionData, error } = await supabase.auth.getSession();
      if (error) throw error;
      ownerUserId = sessionData.session?.user.id;
    } catch (error) {
      // Local workouts remain available when Auth cannot be read; they are
      // deliberately excluded from automatic cross-account upload retries.
      console.warn("[sport] impossible de déterminer le propriétaire de la séance", error);
    }
    const exercises: SessionExercise[] = program ? program.items.map((it) => {
      const last = lastPerformance(it.exerciseId);
      const source = last?.sets?.length ? last.sets : Array.from({ length: it.sets }, () => ({ reps: it.reps, weight: it.weight ?? 0, done: false }));
      return { exerciseId: it.exerciseId, sets: source.map((set) => ({ reps: set.reps, weight: set.weight, done: false })) };
    }) : [];
    const s: WorkoutSession = { id: crypto.randomUUID(), date: todayKey(), programId: program?.id, name: program?.name ?? "Séance libre", startedAt: Date.now(), exercises, isTemporary: true, ownerUserId };
    setActive(s);
    setCloudSaveState("saving");
    setCloudSaveError("");
    void enqueueCloudSessionSave(s, exs, true).then((cloudSaved) => {
      setCloudSaveState(cloudSaved ? "saved" : "idle");
      setCloudSaveError("");
    }).catch((error) => {
      const message = error instanceof Error ? error.message : "Erreur réseau inconnue.";
      setCloudSaveState("error");
      setCloudSaveError(message);
      toast.error("Séance non synchronisée", { description: message });
    });
    toast.success("Séance démarrée", { description: program ? "Les séries démarrent avec les performances de la dernière séance." : undefined });
  };
  const finishSession = async () => {
    if (!active || progressionLoading) return;
    const ended = Date.now();
    const final: WorkoutSession = { ...active, endedAt: ended, durationMin: Math.round((ended - active.startedAt) / 60000) };
    setProgressionLoading(true);
    setCloudSaveState("saving");
    setCloudSaveError("");
    cloudSaveRevisionRef.current += 1;
    let cloudSaved = false;
    try {
      cloudSaved = await enqueueCloudSessionSave({ ...final, isTemporary: false }, exs, false);
      setCloudSaveState(cloudSaved ? "saved" : "idle");
      setCloudSaveError("");
      toast.success(cloudSaved ? "Séance enregistrée et confirmée dans Supabase." : "Séance terminée et conservée sur cet appareil. La synchronisation cloud est désactivée.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erreur réseau inconnue.";
      let retryQueued = false;
      try {
        const retry = await enqueueCompletedWorkoutRetry({ ...final, isTemporary: false }, exs);
        retryQueued = retry.queued;
        cloudSaved = retry.synchronized;
      } catch (queueError) {
        console.error("[sport] impossible de conserver la séance terminée dans la file cloud", queueError);
      }
      setCloudSaveState(cloudSaved ? "saved" : "error");
      setCloudSaveError(cloudSaved ? "" : message);
      if (cloudSaved) {
        toast.success("Séance enregistrée et confirmée dans Supabase après une nouvelle tentative.");
      } else {
        toast.error(
          retryQueued
            ? "Séance conservée localement et mise en file de synchronisation automatique."
            : "Séance terminée et conservée localement ; synchronisation en attente.",
          { description: message },
        );
      }
    }
    final.isTemporary = false;
    final.cloudSynced = cloudSaved;
    setSessions((p) => [final, ...p.filter((item) => item.id !== final.id)]);
    if (cloudSaved) {
      cloudSessionIdsRef.current = new Set([...cloudSessionIdsRef.current, final.id]);
      setCloudSessionIds((current) => new Set([...current, final.id]));
    }
    setActive(null);
    const completedExerciseIds = final.exercises.filter((exercise) => exercise.sets.some((set) => set.done)).map((exercise) => exercise.exerciseId);
    if (completedExerciseIds.length && (cloudSaved || isLocalAiEnabled("coach"))) {
      try {
        const result = await generateProgression({ data: { sessionId: final.id, exerciseIds: [...new Set(completedExerciseIds)], localOnly: isLocalAiEnabled("coach") } });
        if (result.targets?.length) setTargets((current) => ({ ...current, ...Object.fromEntries(result.targets.map((target: ProgressionTarget) => [target.exerciseId, target])) }));
        const preview = (result.targets ?? []).slice(0, 4).map((target: ProgressionTarget) => String(target.targetSets) + " × " + String(target.targetReps) + (target.targetWeight > 0 ? " @ " + String(target.targetWeight) + " kg" : "")).join(" · ");

      } catch (error) {
        console.warn("[sport] progression IA indisponible", error);

      }
    }
    setProgressionLoading(false);
  };
  const cancelSession = async () => {
    if (!active || !confirm("Abandonner la séance en cours ?")) return;
    cloudSaveRevisionRef.current += 1;
    try {
      await cloudSaveQueueRef.current.catch(() => undefined);
      if (isLegalCategoryAllowed("sync_cloud")) {
        const { data: auth, error: authError } = await supabase.auth.getUser();
        if (authError) throw authError;
        if (!auth.user) throw new Error("Session utilisateur indisponible.");
        await requireCurrentSportCloudConsent(auth.user.id);
        const { error } = await supabase.rpc("sport_delete_workout", { p_id: active.id });
        if (error) throw error;
      }
      setActive(null);
      setCloudSaveState("idle");
    } catch (error) {
      toast.error("Impossible d'abandonner la séance dans Supabase", {
        description: error instanceof Error ? error.message : "Réessaie sans quitter la séance.",
      });
    }
  };
  const last7 = lastNDays(7); const sessionsThisWeek = sessions.filter((s) => last7.includes(s.date)); const daysActive = new Set(sessionsThisWeek.map((s) => s.date)).size;
  return <div>
    <PageHeader title="Sport" subtitle="Tes exercices, tes programmes, tes séances — à ton image." />
    {cloudHistoryReady && localOnlySessions.length > 0 && (
      <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 mb-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{localOnlySessions.length} séance(s) locale(s) non retrouvée(s) dans les tables cloud</div>
          <p className="text-xs text-muted-foreground mt-1">Elles peuvent provenir d'une ancienne version ou d'un autre compte utilisé sur cet appareil. Vérifie le compte connecté avant de les importer.</p>
        </div>
        <Button size="sm" variant="secondary" disabled={legacyImporting} onClick={() => void importLocalSessions()} className="shrink-0">
          {legacyImporting ? "Import en cours…" : "Importer vers ce compte"}
        </Button>
      </div>
    )}{!cloudHistoryReady && <div className="text-[11px] text-amber-600 dark:text-amber-300 mb-2">Synchronisation de l’historique Sport…</div>}
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3"><StatCard label="Séances des 7 derniers jours" value={sessionsThisWeek.length} unit={sessionsThisWeek.length > 1 ? "séances" : "séance"} icon={<Dumbbell className="size-4" />} /><StatCard label="Jours actifs (sur 7)" value={`${daysActive} / 7`} icon={<CalIcon className="size-4" />} /></div>
    {active ? <ActiveSession active={active} setActive={setActive} exs={exs} sessions={sessions} targets={targets} cloudSaveState={cloudSaveState} cloudSaveError={cloudSaveError} onFinish={finishSession} onCancel={cancelSession} /> : <div className="rounded-2xl glass-card p-4 sm:p-5 mb-3"><div className="flex items-center justify-between mb-3 gap-2 flex-wrap"><h2 className="font-display text-base sm:text-lg font-semibold flex items-center gap-2"><CalIcon className="size-4 text-muted-foreground" /> Aujourd'hui ({DAYS_LABELS[todayDow]})</h2><Button size="sm" variant="secondary" onClick={() => startSession()} className="rounded-lg"><Play className="size-3 mr-1" />Séance libre</Button></div>{todayPrograms.length === 0 ? <div className="text-sm text-muted-foreground">Aucun programme prévu aujourd'hui. Crée-en un dans l'onglet Programmes.</div> : <div className="grid sm:grid-cols-2 gap-2">{todayPrograms.map((p) => <div key={p.id} className="rounded-xl glass-thin p-3 flex items-center gap-3"><div className="text-2xl">{p.emoji}</div><div className="flex-1 min-w-0"><div className="font-medium truncate">{p.name}</div><div className="text-xs text-muted-foreground">{p.items.length} exercice{p.items.length === 1 ? "" : "s"}</div></div><Button size="sm" onClick={() => startSession(p)} className="rounded-lg"><Play className="size-3 mr-1" />Démarrer</Button></div>)}</div>}</div>}
    <Tabs value={tab} onValueChange={setTab} className="w-full"><div className="overflow-x-auto -mx-1 px-1 mb-2 scrollbar-hide"><TabsList className="inline-flex w-max min-w-full"><TabsTrigger value="sessions" className="text-xs sm:text-sm">Séances</TabsTrigger>{activePrograms.map((program) => <TabsTrigger key={program.id} value={`session:${program.id}`} className="text-xs sm:text-sm max-w-[170px]"><span className="mr-1">{program.emoji}</span><span className="truncate">{program.name}</span></TabsTrigger>)}<TabsTrigger value="archived" className="text-xs sm:text-sm"><Archive className="size-3 mr-1" />Archivées</TabsTrigger><TabsTrigger value="exercises" className="text-xs sm:text-sm">Exercices</TabsTrigger><TabsTrigger value="overload" className="text-xs sm:text-sm"><TrendingUp className="size-3 mr-1" />Surcharge</TabsTrigger><TabsTrigger value="history" className="text-xs sm:text-sm"><History className="size-3 mr-1" />Historique</TabsTrigger></TabsList></div><TabsContent value="sessions"><ProgramsTab progs={progs} setProgs={setProgs} exs={exs} onOpenExercise={openOverload} showArchived={false} onSaveProgram={saveProgramFromUi} onDeleteProgram={deleteProgramFromUi} onOpenProgram={(id) => setTab(`session:${id}`)} /></TabsContent>{activePrograms.map((program) => <TabsContent key={program.id} value={`session:${program.id}`}><ProgramDetailTab program={program} exs={exs} onOpenExercise={openOverload} onStart={() => startSession(program)} onUpdate={saveProgramFromUi} onArchive={() => { setProgs((current) => current.map((item) => item.id === program.id ? { ...item, isArchived: true } : item)); setTab("sessions"); }} onDelete={() => { void deleteProgramFromUi(program.id).then(() => setTab("sessions")).catch((error) => toast.error("Suppression de la séance impossible.", { description: error instanceof Error ? error.message : "Réessaie." })); }} /></TabsContent>)}<TabsContent value="archived"><ProgramsTab progs={progs} setProgs={setProgs} exs={exs} onOpenExercise={openOverload} showArchived onSaveProgram={saveProgramFromUi} onDeleteProgram={deleteProgramFromUi} /></TabsContent><TabsContent value="exercises"><ExercisesTab exs={exs} setExs={setExs} onSaveExercise={saveExerciseFromUi} onDeleteExercise={deleteExerciseFromUi} /></TabsContent><TabsContent value="overload"><OverloadTab exs={exs} setExs={setExs} progs={progs} setProgs={setProgs} sessions={sessions} targets={targets} focusExerciseId={focusEx} /></TabsContent><TabsContent value="history"><HistoryTab sessions={sessions} exs={exs} onDelete={async (id) => {
        try {
          if (isLegalCategoryAllowed("sync_cloud")) {
            const { data: auth, error: authError } = await supabase.auth.getUser();
            if (authError) throw authError;
            if (!auth.user) throw new Error("Session utilisateur indisponible.");
            await requireCurrentSportCloudConsent(auth.user.id);
            const { data, error } = await supabase.rpc("sport_delete_workout", { p_id: id });
            if (error) throw error;
            if (data !== true) {
              const { data: remaining, error: lookupError } = await supabase.from("sport_workout_sessions")
                .select("id").eq("user_id", auth.user.id).eq("id", id).maybeSingle();
              if (lookupError) throw lookupError;
              if (remaining) throw new Error("Supabase n’a pas confirmé la suppression de la séance.");
            }
          }
          setSessions((previous) => previous.filter((session) => session.id !== id));
          cloudSessionIdsRef.current.delete(id);
          setCloudSessionIds((current) => { const next = new Set(current); next.delete(id); return next; });
          toast.success(isLegalCategoryAllowed("sync_cloud") ? "Séance supprimée de l’historique." : "Séance supprimée sur cet appareil.");
        } catch (error) {
          toast.error("Suppression de la séance impossible.", { description: error instanceof Error ? error.message : "Réessaie." });
        }
      }} /></TabsContent></Tabs>
  </div>;
}

function ActiveSession({ active, setActive, exs, sessions, targets, cloudSaveState, cloudSaveError, onFinish, onCancel }: { active: WorkoutSession; setActive: (v: WorkoutSession | null) => void; exs: Exercise[]; sessions: WorkoutSession[]; targets: Record<string, ProgressionTarget>; cloudSaveState: "idle" | "saving" | "saved" | "error"; cloudSaveError: string; onFinish: () => void; onCancel: () => void }) {
  const updateSet = (exIdx: number, setIdx: number, patch: Partial<SessionSet>) => setActive({ ...active, exercises: active.exercises.map((e, i) => i !== exIdx ? e : { ...e, sets: e.sets.map((s, j) => j !== setIdx ? s : { ...s, ...patch }) }) });
  const addSet = (exIdx: number) => { const last = active.exercises[exIdx].sets.slice(-1)[0]; setActive({ ...active, exercises: active.exercises.map((e, i) => i !== exIdx ? e : { ...e, sets: [...e.sets, { reps: last?.reps ?? 8, weight: last?.weight ?? 0, done: false }] }) }); };
  const addExercise = (id: string) => {
    const previous = sessions
      .filter((session) => session.exercises.some((exercise) => exercise.exerciseId === id))
      .sort((a, b) => b.date.localeCompare(a.date) || b.startedAt - a.startedAt)[0];
    const previousExercise = previous?.exercises.find((exercise) => exercise.exerciseId === id);
    const previousSets = previousExercise?.sets.filter((set) => set.done);
    const sourceSets = previousSets?.length ? previousSets : [{ reps: 8, weight: 0, done: false }];
    setActive({
      ...active,
      exercises: [...active.exercises, {
        exerciseId: id,
        sets: sourceSets.map((set) => ({ reps: set.reps, weight: set.weight, done: false })),
      }],
    });
  };
  const removeExercise = (idx: number) => setActive({ ...active, exercises: active.exercises.filter((_, i) => i !== idx) });
  return <div className="rounded-2xl glass-card p-5 mb-4"><div className="flex items-center justify-between mb-3 flex-wrap gap-2"><div><div className="text-xs text-primary font-medium uppercase tracking-wider">Séance en cours</div><h2 className="font-display text-xl font-semibold">{active.name}</h2></div><div className="flex gap-2"><Button variant="ghost" size="sm" onClick={onCancel}>Annuler</Button><Button onClick={onFinish} className="rounded-xl"><Square className="size-3 mr-1" />Terminer</Button></div></div><div aria-live="polite" className={`mb-3 text-xs ${cloudSaveState === "error" ? "text-destructive" : cloudSaveState === "saved" ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`}>{cloudSaveState === "saving" ? "Enregistrement de la séance dans Supabase…" : cloudSaveState === "saved" ? "Séance synchronisée avec Supabase" : cloudSaveState === "error" ? `Échec de synchronisation : ${cloudSaveError}` : "Synchronisation en attente…"}</div><div className="space-y-3">{active.exercises.map((e, exIdx) => { const meta = exs.find((x) => x.id === e.exerciseId); return <div key={exIdx} className="rounded-xl glass-thin p-3"><div className="flex items-center justify-between mb-2"><div className="font-medium">{meta?.name ?? "Exercice"} <span className="text-xs text-muted-foreground">{meta?.muscle}</span>{targets[e.exerciseId] && <span className="ml-2 text-[11px] text-primary">(cible : {targets[e.exerciseId].targetSets} × {targets[e.exerciseId].targetReps}{targets[e.exerciseId].targetWeight > 0 ? ` @ ${targets[e.exerciseId].targetWeight} kg` : ""})</span>}</div><button onClick={() => removeExercise(exIdx)} aria-label="Retirer cet exercice" className="text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div><div className="space-y-1.5">{e.sets.map((s, j) => <div key={j} className="flex items-center gap-2"><span className="text-xs text-muted-foreground w-6">{j + 1}.</span><Input type="number" value={s.weight || ""} onChange={(ev) => updateSet(exIdx, j, { weight: +ev.target.value || 0 })} placeholder="kg" className="h-8 w-20 text-sm" /><span className="text-xs text-muted-foreground">×</span><Input type="number" value={s.reps || ""} onChange={(ev) => updateSet(exIdx, j, { reps: Math.max(1, +ev.target.value || 1) })} placeholder="reps" className="h-8 w-20 text-sm" /><button onClick={() => updateSet(exIdx, j, { done: !s.done })} className={`size-7 rounded-md grid place-items-center ${s.done ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}><Check className="size-3.5" /></button></div>)}<Button variant="ghost" size="sm" onClick={() => addSet(exIdx)} className="h-7 text-xs"><Plus className="size-3 mr-1" />Série</Button></div></div>; })}<SportExercisePicker exercises={exs} onChange={addExercise} /></div></div>;
}

const ExercisesTab = memo(function ExercisesTab({ exs, setExs, onSaveExercise, onDeleteExercise }: { exs: Exercise[]; setExs: (v: Exercise[] | ((p: Exercise[]) => Exercise[])) => void; onSaveExercise?: (exercise: Exercise) => Promise<void>; onDeleteExercise?: (exercise: Exercise) => Promise<void> }) {
  const [editing, setEditing] = useState<Exercise | null>(null); const [open, setOpen] = useState(false);
  const save = async (e: Exercise) => { if (onSaveExercise) await onSaveExercise(e); else setExs((p) => { const i = p.findIndex((x) => x.id === e.id); if (i >= 0) { const n = [...p]; n[i] = e; return n; } return [...p, e]; }); setEditing(null); setOpen(false); };
  return <div className="space-y-3"><Button onClick={() => { setEditing({ id: crypto.randomUUID(), name: "", muscle: MUSCLES[0] }); setOpen(true); }} className="rounded-xl"><Plus className="size-4 mr-1" />Nouvel exercice</Button><Dialog open={open} onOpenChange={(v) => { setOpen(v); if (!v) setEditing(null); }}>{editing && <ExerciseForm key={editing.id} ex={editing} onSave={save} onCancel={() => { setEditing(null); setOpen(false); }} />}</Dialog>{exs.length === 0 ? <div className="text-sm text-muted-foreground text-center py-8">Aucun exercice. Crée-en un pour commencer.</div> : <div className="grid sm:grid-cols-2 gap-2">{exs.map((e) => <div key={e.id} className="rounded-xl glass-thin p-3 flex items-start justify-between gap-2"><div className="min-w-0"><div className="font-medium">{e.name}</div><div className="text-xs text-muted-foreground">{e.muscle}{e.equipment ? ` · ${e.equipment}` : ""}</div>{e.notes && <div className="text-xs text-muted-foreground mt-1 line-clamp-2">{e.notes}</div>}</div><div className="flex gap-1 shrink-0"><button onClick={() => { setEditing(e); setOpen(true); }} className="text-muted-foreground hover:text-foreground"><Pencil className="size-3.5" /></button><button onClick={() => void (onDeleteExercise ? onDeleteExercise(e) : Promise.resolve(setExs((p) => p.filter((x) => x.id !== e.id)))).catch((error) => toast.error("Suppression de l’exercice impossible.", { description: error instanceof Error ? error.message : "Réessaie." }))} aria-label={`Supprimer l’exercice ${e.name}`} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div></div>)}</div>}</div>;
});

function ExerciseForm({ ex, onSave, onCancel }: { ex: Exercise | null; onSave: (e: Exercise) => void | Promise<void>; onCancel: () => void }) { const [e, setE] = useState<Exercise | null>(ex); const [saving, setSaving] = useState(false); if (!e) return null; const save = async () => { if (!e.name.trim() || saving) return; setSaving(true); try { await onSave(e); } catch (error) { toast.error("Enregistrement de l’exercice impossible.", { description: error instanceof Error ? error.message : "Réessaie." }); } finally { setSaving(false); } }; const up = <K extends keyof Exercise>(k: K, v: Exercise[K]) => setE({ ...e, [k]: v }); return <DialogContent><DialogHeader><DialogTitle>{ex?.name ? "Modifier" : "Nouvel exercice"}</DialogTitle></DialogHeader><div className="space-y-3"><Input placeholder="Nom (ex: Développé couché)" value={e.name} onChange={(ev) => up("name", ev.target.value)} /><Select value={e.muscle} onValueChange={(v) => up("muscle", v)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent>{MUSCLES.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select><Input placeholder="Matériel (haltères, barre…)" value={e.equipment ?? ""} onChange={(ev) => up("equipment", ev.target.value)} /><Textarea placeholder="Notes perso (technique, ressenti…)" value={e.notes ?? ""} onChange={(ev) => up("notes", ev.target.value)} rows={3} /><div className="flex justify-end gap-2"><Button variant="ghost" onClick={onCancel}>Annuler</Button><Button onClick={() => void save()} disabled={saving || !e.name.trim()}>{saving ? "Enregistrement…" : "Enregistrer"}</Button></div></div></DialogContent>; }

const ProgramsTab = memo(function ProgramsTab({ progs, setProgs, exs, onOpenExercise, showArchived, onOpenProgram, onSaveProgram, onDeleteProgram }: { progs: Program[]; setProgs: (v: Program[] | ((p: Program[]) => Program[])) => void; exs: Exercise[]; onOpenExercise: (exerciseId: string) => void; showArchived: boolean; onOpenProgram?: (id: string) => void; onSaveProgram?: (program: Program) => Promise<void>; onDeleteProgram?: (id: string) => Promise<void> }) {
  const [editing, setEditing] = useState<Program | null>(null); const [open, setOpen] = useState(false); const [openedId, setOpenedId] = useState<string | null>(null);
  const save = async (p: Program) => { if (onSaveProgram) await onSaveProgram(p); else setProgs((prev) => { const i = prev.findIndex((x) => x.id === p.id); if (i >= 0) { const n = [...prev]; n[i] = p; return n; } return [...prev, p]; }); setEditing(null); setOpen(false); };
  const visibleProgs = progs.filter((p) => Boolean(p.isArchived) === showArchived);
  const opened = visibleProgs.find((p) => p.id === openedId) ?? null;
  if (opened) { const groups = new Map<string, { item: ProgramItem; ex: Exercise }[]>(); opened.items.forEach((item) => { const ex = exs.find((x) => x.id === item.exerciseId); if (!ex) return; const arr = groups.get(ex.muscle) ?? []; arr.push({ item, ex }); groups.set(ex.muscle, arr); }); return <div className="space-y-3"><button onClick={() => setOpenedId(null)} className="text-sm text-muted-foreground hover:text-foreground">← Séances</button><div className="rounded-2xl glass-card p-4"><div className="flex items-center gap-2 mb-1"><span className="text-2xl">{opened.emoji}</span><div><h2 className="font-display text-lg font-semibold">{opened.name}</h2><div className="text-xs text-muted-foreground">{opened.items.length} exercice{opened.items.length === 1 ? "" : "s"} · {opened.days.map((d) => DAYS_LABELS[d]).join(" · ") || "Aucun jour"}</div></div></div></div>{groups.size === 0 ? <div className="text-sm text-muted-foreground text-center py-8">Aucun exercice dans ce programme.</div> : [...groups.entries()].map(([muscle, list]) => <div key={muscle} className="space-y-1.5"><div className="text-[11px] uppercase tracking-wider text-muted-foreground px-1">{muscle}</div>{list.map(({ item, ex }) => <button key={ex.id + item.exerciseId} onClick={() => onOpenExercise(ex.id)} className="w-full text-left rounded-xl glass-thin p-3 flex items-center justify-between gap-3 hover:bg-[rgb(var(--glass-tint)/0.08)]"><div className="min-w-0"><div className="font-medium truncate">{ex.name}</div><div className="text-xs text-muted-foreground">{item.sets} × {item.reps}{item.weight ? ` · ${item.weight} kg` : ""}{ex.equipment ? ` · ${ex.equipment}` : ""}</div></div><span className="text-[11px] text-muted-foreground shrink-0 flex items-center gap-1"><TrendingUp className="size-3" />Surcharge →</span></button>)}</div>)}</div>; }
  return <div className="space-y-3"><Button onClick={() => { setEditing({ id: crypto.randomUUID(), name: "", emoji: "💪", days: [], items: [] }); setOpen(true); }} className="rounded-xl" disabled={exs.length === 0}><Plus className="size-4 mr-1" />Nouvelle séance</Button><Dialog open={open} onOpenChange={(v) => { setOpen(v); if (!v) setEditing(null); }}>{editing && <ProgramForm key={editing.id} prog={editing} exs={exs} onSave={save} onCancel={() => { setEditing(null); setOpen(false); }} />}</Dialog>{exs.length === 0 && <div className="text-xs text-muted-foreground">Crée d'abord des exercices.</div>}{visibleProgs.length === 0 ? <div className="text-sm text-muted-foreground text-center py-8">{showArchived ? "Aucune séance archivée." : "Aucune séance créée."}</div> : <div className="grid sm:grid-cols-2 gap-2">{visibleProgs.map((p) => <div key={p.id} className="rounded-xl glass-thin p-3"><div className="flex items-start justify-between gap-2"><button onClick={() => onOpenProgram ? onOpenProgram(p.id) : setOpenedId(p.id)} className="flex items-center gap-2 min-w-0 text-left flex-1"><div className="text-2xl">{p.emoji}</div><div className="min-w-0"><div className="font-medium truncate">{p.name}</div><div className="text-xs text-muted-foreground">{p.items.length} exercices · {p.items.reduce((total, item) => total + item.sets, 0)} séries · {Math.round(p.items.reduce((total, item) => total + item.sets * item.reps * (item.weight ?? 0), 0))} kg · {p.days.map((d) => DAYS_LABELS[d]).join(" · ") || "Aucun jour"}</div></div></button><div className="flex gap-1 shrink-0"><button onClick={() => { setEditing(p); setOpen(true); }} className="text-muted-foreground hover:text-foreground"><Pencil className="size-3.5" /></button><button onClick={() => setProgs((prev) => prev.map((x) => x.id === p.id ? { ...x, isArchived: !x.isArchived } : x))} aria-label={p.isArchived ? `Restaurer le programme ${p.name}` : `Archiver le programme ${p.name}`} className="text-muted-foreground hover:text-foreground">{p.isArchived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}</button><button onClick={() => { if (window.confirm(`Supprimer la séance « ${p.name} » ?`)) void (onDeleteProgram ? onDeleteProgram(p.id) : Promise.resolve(setProgs((prev) => prev.filter((x) => x.id !== p.id)))).catch((error) => toast.error("Suppression de la séance impossible.", { description: error instanceof Error ? error.message : "Réessaie." })); }} aria-label={`Supprimer la séance ${p.name}`} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div></div></div>)}</div>}</div>;
});

function ProgramForm({ prog, exs, onSave, onCancel }: { prog: Program | null; exs: Exercise[]; onSave: (p: Program) => void | Promise<void>; onCancel: () => void }) { const [p, setP] = useState<Program | null>(prog); const [saving, setSaving] = useState(false); if (!p) return null; const save = async () => { if (!p.name.trim() || saving) return; setSaving(true); try { await onSave(p); } catch (error) { toast.error("Enregistrement de la séance impossible.", { description: error instanceof Error ? error.message : "Réessaie." }); } finally { setSaving(false); } }; const up = <K extends keyof Program>(k: K, v: Program[K]) => setP({ ...p, [k]: v }); const toggleDay = (d: number) => up("days", p.days.includes(d) ? p.days.filter((x) => x !== d) : [...p.days, d]); const addItem = (id: string) => up("items", [...p.items, { exerciseId: id, sets: 3, reps: 10 }]); const updateItem = (i: number, patch: Partial<ProgramItem>) => up("items", p.items.map((it, idx) => idx !== i ? it : { ...it, ...patch })); const removeItem = (i: number) => up("items", p.items.filter((_, idx) => idx !== i)); return <DialogContent className="max-w-lg overflow-hidden"><DialogHeader><DialogTitle>{prog?.name ? "Modifier la séance" : "Nouvelle séance"}</DialogTitle></DialogHeader><div className="min-h-0 max-h-[min(70dvh,calc(85vh-6rem))] space-y-3 overflow-y-auto overscroll-contain touch-pan-y [-webkit-overflow-scrolling:touch]"><div className="flex gap-2"><Input value={p.emoji} onChange={(e) => up("emoji", e.target.value)} className="w-16 text-center" maxLength={2} /><Input placeholder="Nom de la séance (Push, Pull, Legs…)" value={p.name} onChange={(e) => up("name", e.target.value)} className="flex-1" /></div><div><div className="text-xs text-muted-foreground mb-1">Jours de la semaine</div><div className="flex gap-1 flex-wrap">{DAYS_LABELS.map((d, i) => <button key={i} onClick={() => toggleDay(i)} className={`px-3 py-1.5 rounded-lg text-xs ${p.days.includes(i) ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{d}</button>)}</div></div><div><div className="text-xs text-muted-foreground mb-1">Exercices</div><div className="space-y-2">{p.items.map((it, i) => { const meta = exs.find((x) => x.id === it.exerciseId); return <div key={i} className="flex items-center gap-1.5 text-sm"><span className="flex-1 truncate">{meta?.name ?? "?"}</span><Input type="number" value={it.sets} onChange={(e) => updateItem(i, { sets: +e.target.value || 1 })} className="h-8 w-14" /><span className="text-xs text-muted-foreground">×</span><Input type="number" value={it.reps} onChange={(e) => updateItem(i, { reps: +e.target.value || 1 })} className="h-8 w-14" /><Input type="number" placeholder="kg" value={it.weight ?? ""} onChange={(e) => updateItem(i, { weight: +e.target.value || 0 })} className="h-8 w-16" /><button onClick={() => removeItem(i)} aria-label="Retirer cet exercice du programme" className="text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div>; })}<SportExercisePicker exercises={exs} onChange={addItem} /></div></div><div className="flex justify-end gap-2"><Button variant="ghost" onClick={onCancel}>Annuler</Button><Button onClick={() => void save()} disabled={saving || !p.name.trim()}>{saving ? "Enregistrement…" : "Enregistrer"}</Button></div></div></DialogContent>; }

function ProgramDetailTab({ program, exs, onOpenExercise, onStart, onUpdate, onArchive, onDelete }: {
  program: Program;
  exs: Exercise[];
  onOpenExercise: (exerciseId: string) => void;
  onStart: () => void;
  onUpdate: (program: Program) => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const groups = new Map<string, { item: ProgramItem; exercise: Exercise }[]>();
  for (const item of program.items) {
    const exercise = exs.find((entry) => entry.id === item.exerciseId);
    if (!exercise) continue;
    const list = groups.get(exercise.muscle) ?? [];
    list.push({ item, exercise });
    groups.set(exercise.muscle, list);
  }
  const setCount = program.items.reduce((total, item) => total + item.sets, 0);
  const volume = program.items.reduce((total, item) => total + item.sets * item.reps * (item.weight ?? 0), 0);
  return <div className="space-y-3">
    <div className="rounded-2xl glass-card p-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-3xl">{program.emoji}</span>
          <div className="min-w-0">
            <h2 className="font-display text-lg font-semibold truncate">{program.name}</h2>
            <div className="text-xs text-muted-foreground">{program.days.map((day) => DAYS_LABELS[day]).join(" · ") || "Aucun jour"}</div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={onStart} disabled={!program.items.length}><Play className="size-3 mr-1" />Démarrer</Button>
          <Button size="sm" variant="secondary" onClick={() => setEditing(true)}><Pencil className="size-3 mr-1" />Modifier</Button>
          <Button size="sm" variant="ghost" onClick={onArchive}><Archive className="size-3 mr-1" />Archiver</Button>
          <Button size="sm" variant="ghost" className="text-destructive" onClick={() => { if (window.confirm(`Supprimer la séance « ${program.name} » ?`)) onDelete(); }}><Trash2 className="size-3 mr-1" />Supprimer</Button>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2 mt-4">
        <div className="rounded-xl glass-thin p-2"><div className="text-lg font-semibold tabular-nums">{program.items.length}</div><div className="text-[11px] text-muted-foreground">Exercices</div></div>
        <div className="rounded-xl glass-thin p-2"><div className="text-lg font-semibold tabular-nums">{setCount}</div><div className="text-[11px] text-muted-foreground">Séries prévues</div></div>
        <div className="rounded-xl glass-thin p-2"><div className="text-lg font-semibold tabular-nums">{Math.round(volume)} kg</div><div className="text-[11px] text-muted-foreground">Volume théorique</div></div>
      </div>
    </div>
    {groups.size === 0 ? <div className="text-sm text-muted-foreground text-center py-8">Aucun exercice dans cette séance.</div> : [...groups.entries()].map(([muscle, list]) => <section key={muscle} className="space-y-1.5">
      <div className="text-[11px] uppercase tracking-wider text-muted-foreground px-1">{muscle}</div>
      {list.map(({ item, exercise }) => <button key={exercise.id + item.exerciseId} onClick={() => onOpenExercise(exercise.id)} className="w-full text-left rounded-xl glass-thin p-3 flex items-center justify-between gap-3 hover:bg-[rgb(var(--glass-tint)/0.08)]">
        <div className="min-w-0"><div className="font-medium truncate">{exercise.name}</div><div className="text-xs text-muted-foreground">{item.sets} × {item.reps}{item.weight ? ` · ${item.weight} kg` : ""}{exercise.equipment ? ` · ${exercise.equipment}` : ""}</div></div>
        <span className="text-[11px] text-muted-foreground shrink-0 flex items-center gap-1"><TrendingUp className="size-3" />Surcharge →</span>
      </button>)}
    </section>)}
    <Dialog open={editing} onOpenChange={setEditing}>
      {editing && <ProgramForm prog={program} exs={exs} onSave={async (updated) => { await onUpdate(updated); setEditing(false); }} onCancel={() => setEditing(false)} />}
    </Dialog>
  </div>;
}

const HistoryTab = memo(function HistoryTab({ sessions, exs, onDelete }: { sessions: WorkoutSession[]; exs: Exercise[]; onDelete: (id: string) => void }) { const grouped = useMemo(() => { const map: Record<string, WorkoutSession[]> = {}; sessions.forEach((s) => { (map[s.date] ??= []).push(s); }); return Object.entries(map).sort((a, b) => b[0].localeCompare(a[0])); }, [sessions]); if (sessions.length === 0) return <div className="text-sm text-muted-foreground text-center py-8">Aucune séance terminée.</div>; return <div className="space-y-4">{grouped.map(([date, list]) => <div key={date}><div className="text-xs text-muted-foreground uppercase tracking-wider mb-2">{new Date(date).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}</div><div className="space-y-2">{list.map((s) => { const vol = s.exercises.reduce((a, e) => a + e.sets.filter((x) => x.done).reduce((b, x) => b + x.reps * x.weight, 0), 0); return <div key={s.id} className="rounded-xl glass-thin p-3"><div className="flex items-start justify-between gap-2"><div className="min-w-0"><div className="font-medium">{s.name}</div><div className="text-xs text-muted-foreground">{s.durationMin ?? 0} min · {Math.round(vol)} kg volume · {s.exercises.length} exercices</div></div><button onClick={() => onDelete(s.id)} aria-label="Supprimer cette séance" className="text-muted-foreground hover:text-destructive shrink-0"><Trash2 className="size-3.5" /></button></div><div className="text-xs text-muted-foreground mt-1.5 line-clamp-2">{s.exercises.map((e) => { const m = exs.find((x) => x.id === e.exerciseId); const done = e.sets.filter((x) => x.done).length; return `${m?.name ?? "?"} (${done}/${e.sets.length})`; }).join(" · ")}</div></div>; })}</div></div>)}</div>; });

type OverloadRow = { id: string; date: string; weight: number; reps: number; sets: number; repSeries?: number[]; weightSeries?: number[]; note?: string; source: "session" | "manual" };
type OverloadStore = Record<string, OverloadRow[]>;

function deriveSessionRows(sessions: WorkoutSession[], exerciseId: string): OverloadRow[] {
  const rows: OverloadRow[] = [];
  for (const s of sessions) {
    const se = s.exercises.find((e) => e.exerciseId === exerciseId); if (!se) continue;
    const done = se.sets.filter((x) => x.done); if (!done.length) continue;
    const best = done.reduce((a, b) => (b.weight > a.weight ? b : a));
    rows.push({ id: `sess-${s.id}`, date: s.date, weight: best.weight, reps: best.reps, sets: done.length, repSeries: done.map((x) => x.reps), weightSeries: done.map((x) => x.weight), note: se.note, source: "session" });
  }
  return rows;
}

const OverloadTab = memo(function OverloadTab({ exs, setExs, progs, setProgs, sessions, targets: aiTargets, focusExerciseId }: { exs: Exercise[]; setExs: (v: Exercise[] | ((p: Exercise[]) => Exercise[])) => void; progs: Program[]; setProgs: (v: Program[] | ((p: Program[]) => Program[])) => void; sessions: WorkoutSession[]; targets: Record<string, ProgressionTarget>; focusExerciseId?: string | null }) {
  const [manualStore, setManualStore] = useLocalState<OverloadStore>("pace.sport.overload", {});
  const rowsByExercise = useMemo(() => { const map: Record<string, OverloadRow[]> = {}; exs.forEach((e) => { const sessionRows = deriveSessionRows(sessions, e.id); const manualRows = manualStore[e.id] ?? []; map[e.id] = [...sessionRows, ...manualRows].sort((a, b) => b.date.localeCompare(a.date) || (a.source === "manual" ? -1 : 1)); }); return map; }, [exs, sessions, manualStore]);
  const muscles = useMemo(() => Array.from(new Set(exs.map((e) => e.muscle))), [exs]); const [muscle, setMuscle] = useState(""); const currentMuscle = muscle || muscles[0] || ""; const muscleExs = useMemo(() => exs.filter((e) => e.muscle === currentMuscle), [exs, currentMuscle]);
  const targets = useMemo(() => { const map: Record<string, { sets: number; reps: number; weight: number }> = {}; exs.forEach((e) => { map[e.id] = { sets: e.defaultSets ?? 3, reps: e.defaultReps ?? 10, weight: e.defaultWeight ?? 0 }; }); progs.forEach((p) => p.items.forEach((it) => { map[it.exerciseId] = { sets: it.sets, reps: it.reps, weight: it.weight ?? map[it.exerciseId]?.weight ?? 0 }; })); return map; }, [exs, progs]);
  useEffect(() => { if (!focusExerciseId) return; const target = exs.find((e) => e.id === focusExerciseId); if (!target) return; setMuscle(target.muscle); const id = requestAnimationFrame(() => document.getElementById(`ov-${focusExerciseId}`)?.scrollIntoView({ block: "start", behavior: "smooth" })); return () => cancelAnimationFrame(id); }, [focusExerciseId, exs]);
  const syncExerciseFromRow = (exerciseId: string, r: OverloadRow) => { setExs((p) => p.map((e) => e.id === exerciseId ? { ...e, defaultWeight: r.weight, defaultReps: r.reps, defaultSets: r.sets } : e)); setProgs((p) => p.map((prog) => ({ ...prog, items: prog.items.map((it) => it.exerciseId === exerciseId ? { ...it, weight: r.weight, reps: r.reps, sets: r.sets } : it) }))); };
  const addRow = (exerciseId: string) => { const tgt = targets[exerciseId] ?? { sets: 3, reps: 10, weight: 0 }; const prev = (rowsByExercise[exerciseId] ?? [])[0]; const r: OverloadRow = { id: crypto.randomUUID(), date: todayKey(), weight: prev?.weight ?? tgt.weight, reps: tgt.reps, sets: tgt.sets, repSeries: Array.from({ length: tgt.sets }, () => tgt.reps), weightSeries: Array.from({ length: tgt.sets }, () => prev?.weight ?? tgt.weight), source: "manual" }; setManualStore((p) => ({ ...p, [exerciseId]: [r, ...(p[exerciseId] ?? [])] })); syncExerciseFromRow(exerciseId, r); };
  const updateRow = (exerciseId: string, id: string, patch: Partial<OverloadRow>) => { const current = (manualStore[exerciseId] ?? []).find((r) => r.id === id); if (!current) return; const updatedRow = { ...current, ...patch }; setManualStore((p) => ({ ...p, [exerciseId]: (p[exerciseId] ?? []).map((r) => r.id === id ? updatedRow : r) })); const rows = rowsByExercise[exerciseId] ?? []; const mostRecentDate = rows.reduce((max, r) => r.date > max ? r.date : max, ""); if (updatedRow.date >= mostRecentDate) syncExerciseFromRow(exerciseId, updatedRow); };
  const parseSeries = (value: string) => value.split("/").map((v) => Number(v.trim())).filter((v) => Number.isFinite(v) && v >= 0);
  const removeRow = (exerciseId: string, id: string) => setManualStore((p) => ({ ...p, [exerciseId]: (p[exerciseId] ?? []).filter((r) => r.id !== id) }));
  const guardSession = (row: OverloadRow) => { if (row.source === "session") { toast.info("Cette ligne vient d'une séance réelle — modifie-la dans l'onglet Historique."); return true; } return false; };
  if (!exs.length) return <div className="text-sm text-muted-foreground text-center py-8">Crée d'abord un exercice pour suivre ta surcharge progressive.</div>;
  return <div className="space-y-4"><div><div className="text-xs text-muted-foreground mb-1.5 uppercase tracking-wider">Groupe musculaire</div><div className="flex gap-1.5 flex-wrap">{muscles.map((m) => <button key={m} onClick={() => setMuscle(m)} className={`px-3 py-1.5 rounded-lg text-xs ${currentMuscle === m ? "glass-thin text-foreground font-medium" : "text-muted-foreground hover:text-foreground"}`}>{m}</button>)}</div></div>{!muscleExs.length ? <div className="text-sm text-muted-foreground text-center py-8">Aucun exercice dans ce groupe.</div> : <div className="space-y-4">{muscleExs.map((ex) => { const rows = rowsByExercise[ex.id] ?? []; const tgt = targets[ex.id]; const lastW = rows[0]?.weight ?? 0; const prevW = rows[1]?.weight ?? 0; const delta = lastW - prevW; return <div key={ex.id} id={`ov-${ex.id}`} className="rounded-2xl glass-card overflow-hidden scroll-mt-24"><div className="flex items-center justify-between gap-2 p-3 border-b border-border/50 flex-wrap"><div className="min-w-0"><div className="font-medium truncate">{ex.name}</div>{ex.equipment && <div className="text-[11px] text-muted-foreground">{ex.equipment}</div>}</div><div className="flex items-center gap-1.5 flex-wrap text-[11px]">{aiTargets[ex.id] ? <span className="px-2 py-0.5 rounded-md glass-thin text-primary">(cible : <b>{aiTargets[ex.id].targetSets} × {aiTargets[ex.id].targetReps}{aiTargets[ex.id].targetWeight > 0 ? " @ " + aiTargets[ex.id].targetWeight + " kg" : ""}</b>)</span> : tgt && <span className="px-2 py-0.5 rounded-md glass-thin">Base <b>{tgt.sets} × {tgt.reps}</b></span>}{rows.length >= 2 && <span className={`px-2 py-0.5 rounded-md ${delta > 0 ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : delta < 0 ? "bg-rose-500/15 text-rose-700 dark:text-rose-300" : "bg-muted"}`}>{delta > 0 ? "↑" : delta < 0 ? "↓" : "="} {Math.abs(delta)} kg</span>}<Button size="sm" variant="secondary" onClick={() => addRow(ex.id)} className="rounded-lg h-7 text-xs"><Plus className="size-3 mr-0.5" />Ligne manuelle</Button></div></div>{!rows.length ? <div className="text-xs text-muted-foreground text-center py-4">Aucune entrée. Termine une séance avec cet exercice, ou ajoute une ligne manuelle.</div> : <div className="overflow-x-auto"><div className="min-w-[700px]"><div className="grid grid-cols-[110px_1fr_1fr_1fr_1fr_36px] gap-px bg-border text-[11px] uppercase tracking-wider text-muted-foreground"><div className="bg-card px-2 py-1.5">Date</div><div className="bg-card px-2 py-1.5 text-center">Reps / série</div><div className="bg-card px-2 py-1.5 text-center">Kg / série</div><div className="bg-card px-2 py-1.5 text-center">Séries</div><div className="bg-card px-2 py-1.5">Note</div><div className="bg-card px-2 py-1.5" /></div>{rows.map((r) => { const locked = r.source === "session"; const repsSeries = r.repSeries?.length ? r.repSeries : [r.reps]; const weightSeries = r.weightSeries?.length ? r.weightSeries : [r.weight]; const repsText = repsSeries.join(" / "); const weightText = weightSeries.join(" / "); return <div key={r.id} className="grid grid-cols-[110px_1fr_1fr_1fr_1fr_36px] gap-px bg-border text-sm"><div className="bg-card px-1 py-1 flex items-center gap-1"><Input type="date" value={r.date} disabled={locked} onChange={(e) => updateRow(ex.id, r.id, { date: e.target.value })} className="h-8 text-xs" />{locked && <span title="Issue d'une séance réelle" className="text-[10px] text-primary shrink-0">●</span>}</div><div className="bg-card px-1 py-1"><Input value={repsText} disabled={locked} onChange={(e) => { const series = parseSeries(e.target.value); updateRow(ex.id, r.id, { repSeries: series, reps: series[0] ?? 0, sets: series.length }); }} placeholder="9 / 7 / 7" className="h-8 text-center text-xs" /></div><div className="bg-card px-1 py-1"><Input value={weightText} disabled={locked} onChange={(e) => { const series = parseSeries(e.target.value); updateRow(ex.id, r.id, { weightSeries: series, weight: series[0] ?? 0 }); }} placeholder="40 / 42 / 42" className="h-8 text-center text-xs" /></div><div className="bg-card px-1 py-1"><Input type="number" value={r.sets || ""} disabled={locked} onChange={(e) => updateRow(ex.id, r.id, { sets: +e.target.value || 0 })} className="h-8 text-center" /></div><div className="bg-card px-1 py-1"><Input value={r.note ?? ""} disabled={locked} onChange={(e) => updateRow(ex.id, r.id, { note: e.target.value })} placeholder="Ressenti…" className="h-8 text-xs" /></div><button onClick={() => locked ? guardSession(r) : removeRow(ex.id, r.id)} aria-label="Supprimer cette ligne de surcharge" className="bg-card grid place-items-center text-muted-foreground hover:text-destructive"><Trash2 className="size-3.5" /></button></div>; })}</div></div>}</div>; })}</div>}</div>;
});
