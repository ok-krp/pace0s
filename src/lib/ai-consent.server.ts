import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { LEGAL_VERSIONS, type LegalConsentOptions } from "./legal";

type ConsentClient = SupabaseClient<Database>;

/**
 * Resolve the current AI-processing decision consistently across Coach and
 * Nutrition. A current granular decision (including an explicit denial) wins;
 * only accounts without a current granular row may fall back to the current
 * legal-consent snapshot.
 */
export async function hasCurrentAiProcessingConsent(client: ConsentClient, userId: string): Promise<boolean> {
  const { data: granular, error: granularError } = await client
    .from("consent_records")
    .select("granted")
    .eq("user_id", userId)
    .eq("consent_type", "ai_processing")
    .eq("legal_version", LEGAL_VERSIONS.eula)
    .eq("policy_version", LEGAL_VERSIONS.privacy)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (granularError) throw new Error("Impossible de vérifier le consentement IA.");
  if (granular) return granular.granted === true;

  const { data: legacy, error: legacyError } = await client
    .from("legal_consent")
    .select("opts")
    .eq("user_id", userId)
    .eq("eula_version", LEGAL_VERSIONS.eula)
    .eq("privacy_version", LEGAL_VERSIONS.privacy)
    .order("consented_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (legacyError) throw new Error("Impossible de vérifier le consentement IA.");
  const opts = (legacy?.opts as Partial<LegalConsentOptions> | null) ?? null;
  if (typeof opts?.ai_processing === "boolean") return opts.ai_processing;
  return opts?.ai === true;
}


/**
 * Nutrition cloud RPCs must respect the current sync_cloud decision. This
 * option is stored in the versioned legal-consent snapshot (unlike the
 * granular AI-processing and health consent records).
 */
/**
 * Health samples are available only when both current granular health
 * permissions are explicitly granted. Old legal/policy versions never qualify.
 */
export async function hasCurrentHealthSyncConsent(client: ConsentClient, userId: string): Promise<boolean> {
  const { data, error } = await client
    .from("consent_records")
    .select("consent_type,granted")
    .eq("user_id", userId)
    .in("consent_type", ["health_data", "health_cloud_sync"])
    .eq("legal_version", LEGAL_VERSIONS.eula)
    .eq("policy_version", LEGAL_VERSIONS.privacy)
    .order("created_at", { ascending: false });

  if (error) throw new Error("Impossible de vérifier le consentement santé.");
  const latest = new Map<string, boolean>();
  for (const row of data ?? []) {
    if (!latest.has(row.consent_type)) latest.set(row.consent_type, row.granted === true);
  }
  return latest.get("health_data") === true && latest.get("health_cloud_sync") === true;
}

export async function hasCurrentCloudSyncConsent(client: ConsentClient, userId: string): Promise<boolean> {
  const { data: legal, error } = await client
    .from("legal_consent")
    .select("opts")
    .eq("user_id", userId)
    .eq("eula_version", LEGAL_VERSIONS.eula)
    .eq("privacy_version", LEGAL_VERSIONS.privacy)
    .order("consented_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error("Impossible de vérifier le consentement de synchronisation cloud.");
  const opts = (legal?.opts as Partial<LegalConsentOptions> | null) ?? null;
  return opts?.sync_cloud === true;
}
