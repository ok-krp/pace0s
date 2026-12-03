import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

const EXPORT_USER_TABLES = [
  "profiles",
  "food_log",
  "food_scans",
  "health_samples",
  "health_samples_e2ee",
  "health_e2ee_devices",
  "health_e2ee_key_envelopes",
  "health_e2ee_key_versions",
  "health_e2ee_pairing_sessions",
  "health_e2ee_recovery_envelopes",
  "user_biometrics_e2ee",
  "legal_consent",
  "consent_records",
  "data_deletion_requests",
  "nutrition_calibration_feedback",
  "notification_log",
  "push_subscriptions",
  "reminder_settings",
  "reminder_debug_log",
  "user_state",
  "audit_log",
  "ai_action_log",
  "ai_conversations",
  "ai_messages",
  "ai_preferences",
  "development_tasks",
  "billing_customers",
  "billing_subscriptions",
  "billing_trials",
  "sport_exercises",
  "sport_programs",
  "sport_progression_targets",
  "sport_workout_sessions",
] as const;

const DELETE_TABLES = [
  "ai_messages",
  "development_tasks",
  "ai_action_log",
  "ai_conversations",
  "ai_preferences",
  "ai_provider_secrets",
  "ai_tool_idempotency",
  "sport_progression_targets",
  "sport_workout_sessions",
  "sport_programs",
  "sport_exercises",
  "food_log",
  "food_scans",
  "health_samples",
  "health_samples_e2ee",
  "health_e2ee_key_envelopes",
  "health_e2ee_devices",
  "nutrition_calibration_feedback",
  "notification_log",
  "push_subscriptions",
  "reminder_debug_log",
  "reminder_settings",
  "user_state",
  "billing_subscriptions",
  "billing_trials",
  "billing_customers",
  "legal_consent",
  "consent_records",
  "profiles",
] as const;

const PAGE_SIZE = 500;
const ID_BATCH_SIZE = 200;

async function readAllRows(
  label: string,
  queryFactory: () => any,
): Promise<Record<string, any>[]> {
  const rows: Record<string, any>[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await queryFactory().range(offset, offset + PAGE_SIZE - 1);
    if (error) {
      console.error("privacy data query failed", { table: label, error: error.message });
      throw new Error("Impossible de traiter toutes vos données.");
    }
    const page = (data ?? []) as Record<string, any>[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

async function readRowsForIds(
  label: string,
  rawIds: unknown[],
  queryFactory: (ids: string[]) => any,
): Promise<Record<string, any>[]> {
  const ids = [...new Set(rawIds.filter((value): value is string => typeof value === "string" && value.length > 0))];
  const rows: Record<string, any>[] = [];
  for (let offset = 0; offset < ids.length; offset += ID_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + ID_BATCH_SIZE);
    rows.push(...await readAllRows(label, () => queryFactory(batch)));
  }
  return rows;
}

async function readOwnedIds(adminDb: any, table: string, userId: string): Promise<string[]> {
  const rows = await readAllRows(
    "account_deletion:" + table,
    () => adminDb.from(table).select("id").eq("user_id", userId).order("id", { ascending: true }),
  );
  return rows.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
}

/**
 * Fail before deleting any user-owned rows if a user-owned sport catalogue
 * is still referenced by another account. RESTRICT foreign keys would otherwise
 * fail late in the deletion sequence, after partial erasure.
 */
async function assertNoSharedSportReferences(
  adminDb: any,
  userId: string,
  programIds: string[],
  exerciseIds: string[],
): Promise<void> {
  const blockers: string[] = [];

  for (let offset = 0; offset < programIds.length; offset += ID_BATCH_SIZE) {
    const batch = programIds.slice(offset, offset + ID_BATCH_SIZE);
    const { data, error } = await adminDb
      .from("sport_workout_sessions")
      .select("id")
      .in("program_id", batch)
      .neq("user_id", userId)
      .limit(1);
    if (error) throw new Error("cleanup:shared_sport_programs:check");
    if (data?.length) blockers.push("programmes references par des seances dautres comptes");
  }

  for (let offset = 0; offset < exerciseIds.length; offset += ID_BATCH_SIZE) {
    const batch = exerciseIds.slice(offset, offset + ID_BATCH_SIZE);
    const [programItems, workoutExercises, progressionTargets] = await Promise.all([
      adminDb
        .from("sport_program_items")
        .select("id,sport_programs!inner(user_id)")
        .in("exercise_id", batch)
        .neq("sport_programs.user_id", userId)
        .limit(1),
      adminDb
        .from("sport_workout_exercises")
        .select("id,sport_workout_sessions!inner(user_id)")
        .in("exercise_id", batch)
        .neq("sport_workout_sessions.user_id", userId)
        .limit(1),
      adminDb
        .from("sport_progression_targets")
        .select("id")
        .in("exercise_id", batch)
        .neq("user_id", userId)
        .limit(1),
    ]);

    for (const result of [programItems, workoutExercises, progressionTargets]) {
      if (result.error) throw new Error("cleanup:shared_sport_exercises:check");
      if (result.data?.length) blockers.push("exercices personnels utilises par un autre compte");
    }
  }

  if (blockers.length) {
    throw new Error(
      "Resolve shared sport references before deleting the account: " +
        [...new Set(blockers)].join(", ") + ".",
    );
  }
}

async function deleteRowsByIds(adminDb: any, table: string, column: string, ids: string[]): Promise<void> {
  for (let offset = 0; offset < ids.length; offset += ID_BATCH_SIZE) {
    const { error } = await adminDb
      .from(table)
      .delete()
      .in(column, ids.slice(offset, offset + ID_BATCH_SIZE));
    if (error) throw new Error("cleanup:" + table);
  }
}

async function deleteOwnedSportChildren(
  adminDb: any,
  programIds: string[],
  sessionIds: string[],
): Promise<void> {
  const workoutExercises = sessionIds.length
    ? await readRowsForIds(
        "sport_workout_exercises",
        sessionIds,
        (ids) => adminDb
          .from("sport_workout_exercises")
          .select("id")
          .in("session_id", ids)
          .order("id", { ascending: true }),
      )
    : [];
  const workoutExerciseIds = workoutExercises.flatMap((row) =>
    typeof row.id === "string" ? [row.id] : [],
  );

  await deleteRowsByIds(adminDb, "sport_workout_sets", "workout_exercise_id", workoutExerciseIds);
  await deleteRowsByIds(adminDb, "sport_workout_exercises", "session_id", sessionIds);
  await deleteRowsByIds(adminDb, "sport_program_items", "program_id", programIds);
}


async function removeOwnedStorageObjects(adminDb: any, userId: string): Promise<void> {
  const objects = await readAllRows(
    "list_account_storage_objects",
    () => adminDb.rpc("list_account_storage_objects", { p_user_id: userId }),
  );

  const byBucket = new Map<string, string[]>();
  for (const object of objects) {
    if (typeof object.bucket_id !== "string" || typeof object.name !== "string" || !object.name) continue;
    const paths = byBucket.get(object.bucket_id) ?? [];
    paths.push(object.name);
    byBucket.set(object.bucket_id, paths);
  }

  for (const [bucket, rawPaths] of byBucket) {
    const paths = [...new Set(rawPaths)];
    for (let offset = 0; offset < paths.length; offset += 100) {
      const { error } = await adminDb.storage.from(bucket).remove(paths.slice(offset, offset + 100));
      if (error) {
        console.error("account storage cleanup failed", { bucket, error: error.message });
        throw new Error("cleanup:storage");
      }
    }
  }

  // A successful Storage API response is not enough to prove that every owned
  // object was removed. Re-query the authoritative ownership list before any
  // SQL rows or the Auth identity are deleted.
  const remainingObjects = await readAllRows(
    "list_account_storage_objects_after_cleanup",
    () => adminDb.rpc("list_account_storage_objects", { p_user_id: userId }),
  );
  if (remainingObjects.length > 0) {
    const remainingBuckets = [
      ...new Set(
        remainingObjects
          .map((object) => object.bucket_id)
          .filter((bucket): bucket is string => typeof bucket === "string" && bucket.length > 0),
      ),
    ];
    console.error("account storage cleanup incomplete", {
      remaining_count: remainingObjects.length,
      buckets: remainingBuckets,
    });
    throw new Error("cleanup:storage:objects-remain");
  }
}

export const exportMyData = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const adminDb = supabaseAdmin as any;
    const tables: Record<string, unknown[]> = {};

    for (const table of EXPORT_USER_TABLES) {
      tables[table] = await readAllRows(
        table,
        () => adminDb.from(table).select("*").eq("user_id", context.userId),
      );
    }

    // Export relational sport data through its actual parent keys. These child
    // tables deliberately do not contain user_id columns.
    const programIds = tables.sport_programs.map((row: any) => row.id);
    const sessionIds = tables.sport_workout_sessions.map((row: any) => row.id);
    tables.sport_program_items = await readRowsForIds(
      "sport_program_items",
      programIds,
      (ids) => adminDb.from("sport_program_items").select("*").in("program_id", ids),
    );
    tables.sport_workout_exercises = await readRowsForIds(
      "sport_workout_exercises",
      sessionIds,
      (ids) => adminDb.from("sport_workout_exercises").select("*").in("session_id", ids),
    );
    const workoutExerciseIds = tables.sport_workout_exercises.map((row: any) => row.id);
    tables.sport_workout_sets = await readRowsForIds(
      "sport_workout_sets",
      workoutExerciseIds,
      (ids) => adminDb.from("sport_workout_sets").select("*").in("workout_exercise_id", ids),
    );

    // Include every workspace the user owns or belongs to, plus the relational
    // shopping-list and pantry data visible inside those workspaces.
    const [ownedWorkspaces, memberships] = await Promise.all([
      readAllRows("workspaces", () => adminDb.from("workspaces").select("id").eq("owner_user_id", context.userId)),
      readAllRows("workspace_members", () => adminDb.from("workspace_members").select("workspace_id").eq("user_id", context.userId)),
    ]);
    const workspaceIds = [
      ...new Set([
        ...ownedWorkspaces.map((row) => row.id),
        ...memberships.map((row) => row.workspace_id),
      ].filter((value): value is string => typeof value === "string" && value.length > 0)),
    ];

    tables.workspaces = await readRowsForIds(
      "workspaces",
      workspaceIds,
      (ids) => adminDb.from("workspaces").select("*").in("id", ids),
    );
    tables.workspace_members = await readRowsForIds(
      "workspace_members",
      workspaceIds,
      (ids) => adminDb.from("workspace_members").select("*").in("workspace_id", ids),
    );
    tables.grocery_lists = await readRowsForIds(
      "grocery_lists",
      workspaceIds,
      (ids) => adminDb.from("grocery_lists").select("*").in("workspace_id", ids),
    );
    const groceryListIds = tables.grocery_lists.map((row: any) => row.id);
    tables.grocery_list_items = await readRowsForIds(
      "grocery_list_items",
      groceryListIds,
      (ids) => adminDb.from("grocery_list_items").select("*").in("grocery_list_id", ids),
    );
    tables.pantry_items = await readRowsForIds(
      "pantry_items",
      workspaceIds,
      (ids) => adminDb.from("pantry_items").select("*").in("workspace_id", ids),
    );

    return {
      generated_at: new Date().toISOString(),
      user_id: context.userId,
      email: (context.claims?.email as string | undefined) ?? null,
      schema_version: 3,
      json: JSON.stringify(tables),
    };
  });

async function claimDeletionRequest(userId: string, adminDb: any): Promise<{ id: string }> {
  const { data, error } = await adminDb.rpc("claim_account_deletion_request", {
    p_user_id: userId,
  });
  if (error) {
    if (/already processing/i.test(error.message ?? "")) {
      throw new Error("Une suppression est déjà en cours.");
    }
    console.error("account deletion request claim failed", { error: error.message });
    throw new Error("Impossible de démarrer la suppression du compte.");
  }
  if (typeof data !== "string" || !data) {
    throw new Error("Impossible de démarrer la suppression du compte.");
  }
  return { id: data };
}

export const deleteMyAccount = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const userId = context.userId;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const adminDb = supabaseAdmin as any;

    const request = await claimDeletionRequest(userId, adminDb);
    try {
      // Discover and validate every owned sport parent before erasing any
      // personal data. Cross-account references must be resolved first so a
      // later RESTRICT-FK failure cannot leave a partially deleted account.
      const [programIds, sessionIds, exerciseIds] = await Promise.all([
        readOwnedIds(adminDb, "sport_programs", userId),
        readOwnedIds(adminDb, "sport_workout_sessions", userId),
        readOwnedIds(adminDb, "sport_exercises", userId),
      ]);
      await assertNoSharedSportReferences(adminDb, userId, programIds, exerciseIds);
      await deleteOwnedSportChildren(adminDb, programIds, sessionIds);

      await removeOwnedStorageObjects(adminDb, userId);

      for (const table of DELETE_TABLES) {
        const { error } = await adminDb.from(table).delete().eq("user_id", userId);
        if (error) throw new Error(`cleanup:${table}`);
      }

      // Transfer collaborative workspace ownership only after all user-owned
      // rows and Storage objects have been cleaned successfully.
      const { error: workspaceError } = await adminDb.rpc("prepare_account_deletion", {
        p_user_id: userId,
      });
      if (workspaceError) throw new Error("cleanup:workspaces");

      const { error: completedError } = await adminDb
        .from("data_deletion_requests")
        .update({
          status: "completed",
          completed_at: new Date().toISOString(),
          error_code: null,
        })
        .eq("id", request.id);
      if (completedError) throw new Error("cleanup:deletion_request");

      const { error } = await supabaseAdmin.auth.admin.deleteUser(userId);
      if (error) throw new Error("auth:user");

      return { ok: true };
    } catch (error) {
      await adminDb
        .from("data_deletion_requests")
        .update({
          status: "failed",
          completed_at: null,
          error_code: error instanceof Error ? error.message : "unknown",
        })
        .eq("id", request.id);
      console.error("account deletion failed", { error });
      throw new Error("Impossible de supprimer le compte.");
    }
  });
