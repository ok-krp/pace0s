import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { LEGAL_VERSIONS, type LegalConsentOptions } from "./legal";

type ConsentClient = SupabaseClient<Database>;

/** Current granular AI decision wins over legacy; explicit revocations never fall through. */
export async function hasCurrentAiProcessingConsent(
  client: ConsentClient,
  userId: string,
): Promise<boolean> {
  const { data: granular, error: granularError } = await client
    .from("consent_records")
    .select("granted,legal_version,policy_version")
    .eq("user_id", userId)
    .eq("consent_type", "ai_processing")
    .eq("legal_version", LEGAL_VERSIONS.eula)
    .eq("policy_version", LEGAL_VERSIONS.privacy)
    .order("created_at", { ascending: false })
    .order("decision_sequence", { ascending: false })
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

/** Compatibility alias for quota-gated Coach actions. */
export async function hasAiProcessingConsent(
  client: ConsentClient,
  userId: string,
): Promise<boolean> {
  return hasCurrentAiProcessingConsent(client, userId);
}

/** Nutrition cloud RPCs also require the versioned cloud-sync decision. */
export async function hasCurrentCloudSyncConsent(
  client: ConsentClient,
  userId: string,
): Promise<boolean> {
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
