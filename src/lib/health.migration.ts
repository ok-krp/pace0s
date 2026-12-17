import { supabase } from "@/integrations/supabase/client";
import { createHealthMasterKey, encryptHealthPayload, HEALTH_E2EE_CURRENT_KEY_VERSION } from "@/lib/health.crypto";
import { generateHealthDedupeHash } from "@/lib/health.dedupe";
import { registerCurrentHealthDevice } from "@/lib/health.key-management";
import { getHealthDedupeRootKey } from "@/lib/health.crypto";

type LegacyHealthSample = {
  id: string;
  ts: string;
  type: string;
  value: number;
  source: string;
  source_id: string | null;
  external_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

const CHUNK_SIZE = 100;

export async function migrateLegacyHealthSamplesToE2ee(): Promise<{ migrated: number; deleted: number }> {
  const { data: userResult, error: userError } = await supabase.auth.getUser();
  if (userError || !userResult.user) throw new Error("Authenticated user required");

  await registerCurrentHealthDevice("Pace Web");
  await createHealthMasterKey(HEALTH_E2EE_CURRENT_KEY_VERSION);
  const { data: rows, error: readError } = await supabase
    .from("health_samples")
    .select("id,ts,type,value,source,source_id,external_id,metadata,created_at")
    .eq("user_id", userResult.user.id)
    .order("created_at", { ascending: true });
  if (readError) throw new Error("Unable to read legacy health data");

  const legacyRows = (rows ?? []) as LegacyHealthSample[];
  let migrated = 0;
  const dedupeRootKey = await getHealthDedupeRootKey();

  for (let offset = 0; offset < legacyRows.length; offset += CHUNK_SIZE) {
    const chunk = legacyRows.slice(offset, offset + CHUNK_SIZE);
    const records = [];

    for (const row of chunk) {
      const payload = {
        id: row.id,
        ts: row.ts,
        type: row.type,
        value: row.value,
        source: row.source,
        source_id: row.source_id,
        external_id: row.external_id,
        metadata: row.metadata,
        created_at: row.created_at,
      };
      const encrypted = await encryptHealthPayload(payload, HEALTH_E2EE_CURRENT_KEY_VERSION);
      const stableExternalId = row.external_id || row.source_id || row.id;
      const dedupeHash = await generateHealthDedupeHash({
        type: row.type,
        date: row.ts,
        source: row.source,
        external_id: stableExternalId,
      }, dedupeRootKey);
      records.push({
        legacy_id: row.id,
        ciphertext: encrypted.ciphertext,
        nonce: encrypted.nonce,
        key_version: encrypted.key_version,
        dedupe_hash: dedupeHash,
      });
    }

    const { data: inserted, error: migrationError } = await supabase.rpc("migrate_health_legacy_chunk", { p_records: records });
    if (migrationError) throw new Error("Legacy health migration aborted before plaintext deletion");
    migrated += Number(inserted ?? 0);
  }

  const { count: encryptedCount, error: verifyError } = await supabase
    .from("health_samples_e2ee")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userResult.user.id);
  if (verifyError || (encryptedCount ?? 0) < legacyRows.length) {
    throw new Error("Encrypted migration is incomplete; plaintext was not deleted");
  }

  const { error: deleteError } = await supabase.from("health_samples").delete().eq("user_id", userResult.user.id);
  if (deleteError) throw new Error("Encrypted copy exists, but legacy plaintext deletion failed");

  return { migrated, deleted: legacyRows.length };
}
