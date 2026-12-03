import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync("src/lib/privacy.functions.ts", "utf8");
const inventoryMigration = fs.readFileSync(
  "supabase/migrations/20261115095044_account_storage_owner_listing.sql",
  "utf8",
);
const workspaceMigration = fs.readFileSync(
  "supabase/migrations/20261115094844_account_deletion_shared_workspace_safety.sql",
  "utf8",
);

const cleanupStart = source.indexOf("async function removeOwnedStorageObjects");
const cleanupEnd = source.indexOf("\n}\n\nexport const exportMyData", cleanupStart);
assert.ok(cleanupStart >= 0 && cleanupEnd > cleanupStart, "owned Storage cleanup helper must exist");
const cleanup = source.slice(cleanupStart, cleanupEnd);

const firstInventory = cleanup.indexOf('adminDb.rpc("list_account_storage_objects"');
const removeCall = cleanup.indexOf("adminDb.storage.from(bucket).remove");
const verificationInventory = cleanup.indexOf(
  'adminDb.rpc("list_account_storage_objects"',
  firstInventory + 1,
);
assert.ok(firstInventory >= 0, "cleanup must enumerate objects through the ownership RPC");
assert.ok(removeCall > firstInventory, "objects must be enumerated before removal");
assert.ok(verificationInventory > removeCall, "cleanup must re-enumerate after removal");
assert.match(cleanup, /remainingObjects\.length > 0/);
assert.match(cleanup, /cleanup:storage:objects-remain/);
assert.match(cleanup, /offset \+= 100/);

const deletionStart = source.indexOf("export const deleteMyAccount");
assert.ok(deletionStart >= 0, "account deletion handler must exist");
const deletionHandler = source.slice(deletionStart);
const sportGuardStart = source.indexOf("async function assertNoSharedSportReferences");
const sportGuardEnd = source.indexOf("\n}\n\nasync function deleteRowsByIds", sportGuardStart);
assert.ok(sportGuardStart >= 0 && sportGuardEnd > sportGuardStart, "shared sport preflight must exist");
const sportGuard = source.slice(sportGuardStart, sportGuardEnd);
for (const table of [
  "sport_workout_sessions",
  "sport_program_items",
  "sport_workout_exercises",
  "sport_progression_targets",
]) {
  assert.ok(sportGuard.includes(`from("${table}")`), `shared reference preflight must inspect ${table}`);
}
assert.match(sportGuard, /\.neq\("user_id", userId\)/);
assert.match(sportGuard, /\.neq\("sport_programs\.user_id", userId\)/);
assert.match(sportGuard, /\.neq\("sport_workout_sessions\.user_id", userId\)/);
assert.match(sportGuard, /blockers\.length/);

assert.ok(
  deletionHandler.indexOf("removeOwnedStorageObjects(adminDb, userId)") <
    deletionHandler.indexOf("for (const table of DELETE_TABLES)"),
  "all owned Storage objects must be removed and verified before SQL deletion",
);
assert.ok(
  deletionHandler.indexOf("assertNoSharedSportReferences(adminDb, userId, programIds, exerciseIds)") <
    deletionHandler.indexOf("deleteOwnedSportChildren(adminDb, programIds, sessionIds)"),
  "shared sport references must be checked before child rows are deleted",
);
assert.ok(
  deletionHandler.indexOf("deleteOwnedSportChildren(adminDb, programIds, sessionIds)") <
    deletionHandler.indexOf("removeOwnedStorageObjects(adminDb, userId)"),
  "sport child rows must be deleted only after the shared-reference preflight",
);
assert.ok(
  deletionHandler.indexOf('adminDb.rpc("prepare_account_deletion"') <
    deletionHandler.indexOf("supabaseAdmin.auth.admin.deleteUser(userId)"),
  "shared workspace ownership must be handled before Auth deletion",
);

assert.match(inventoryMigration, /security definer/i);
assert.match(inventoryMigration, /set search_path = ''/i);
assert.match(inventoryMigration, /o\.owner_id = p_user_id::text/i);
assert.match(inventoryMigration, /to_jsonb\(o\) ->> 'owner'/i);
assert.doesNotMatch(inventoryMigration, /o\.owner\s*=/i);
assert.match(inventoryMigration, /'nutrition-ai', 'pace-wallpapers'/i);
assert.ok(inventoryMigration.includes("split_part(o.name, '/', 1) = p_user_id::text"));
const modernOwnerCheck = inventoryMigration.indexOf("o.owner_id = p_user_id::text");
const legacyOwnerNullGuard = inventoryMigration.indexOf("o.owner_id is null", modernOwnerCheck);
const legacyOwnerCheck = inventoryMigration.indexOf("(to_jsonb(o) ->> 'owner') = p_user_id::text", legacyOwnerNullGuard);
assert.ok(modernOwnerCheck >= 0 && legacyOwnerNullGuard > modernOwnerCheck && legacyOwnerCheck > legacyOwnerNullGuard,
  "legacy Storage owner metadata must only be trusted when owner_id is null");
assert.match(inventoryMigration, /to_jsonb\(o\) ->> 'owner' is null[\s\S]*split_part\(o\.name, '\/', 1\) = p_user_id::text/i);
assert.match(
  inventoryMigration,
  /revoke all on function public\.list_account_storage_objects\(uuid\) from public, anon, authenticated/i,
);
assert.match(
  inventoryMigration,
  /grant execute on function public\.list_account_storage_objects\(uuid\) to service_role/i,
);
assert.doesNotMatch(inventoryMigration, /grant execute[^;]+to authenticated/i);

assert.match(workspaceMigration, /on delete set null/i);
assert.match(workspaceMigration, /on delete restrict/i);
assert.match(workspaceMigration, /create or replace function public\.prepare_account_deletion/i);
assert.match(workspaceMigration, /transferred_workspaces/i);
assert.match(workspaceMigration, /deleted_private_workspaces/i);


const claimStart = source.indexOf("async function claimDeletionRequest");
const claimEnd = source.indexOf("\n}\n\nexport const deleteMyAccount", claimStart);
assert.ok(claimStart >= 0 && claimEnd > claimStart, "deletion claim helper must exist");
const claimHelper = source.slice(claimStart, claimEnd);
assert.match(claimHelper, /rpc\("claim_account_deletion_request"/);
assert.match(claimHelper, /already processing/i);
assert.match(deletionHandler, /claimDeletionRequest\(userId, adminDb\)/);
assert.ok(
  deletionHandler.indexOf("claimDeletionRequest(userId, adminDb)") <
    deletionHandler.indexOf("assertNoSharedSportReferences(adminDb, userId, programIds, exerciseIds)"),
  "deletion must be serialized before preflight and cleanup",
);
assert.match(deletionHandler, /\.eq\("id", request\.id\)/);
assert.match(workspaceMigration, /create or replace function public\.claim_account_deletion_request/i);
assert.match(workspaceMigration, /pg_catalog\.pg_advisory_xact_lock/i);
assert.match(workspaceMigration, /pg_catalog\.hashtextextended\(p_user_id::text, 0\)/i);
assert.ok(workspaceMigration.includes("v_updated_at > now() - interval '30 minutes'"));
assert.match(workspaceMigration, /revoke all on function public\.claim_account_deletion_request\(uuid\) from public, anon, authenticated/i);
assert.match(workspaceMigration, /grant execute on function public\.claim_account_deletion_request\(uuid\) to service_role/i);

console.log("account Storage ownership cleanup contract: PASS");
