import { useEffect, useMemo, useState } from "react";
import { Activity, Apple, CheckCircle2, ExternalLink, HeartPulse, Smartphone } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import {
  completeHealthPairingSession,
  confirmHealthPairingSession,
  createHealthPairingEnvelope,
  createHealthPairingSession,
  getHealthPairingSession,
  insertEncryptedHealthSamples,
  joinHealthPairingSession,
} from "@/lib/health.functions";
import {
  registerCurrentHealthDevice,
  registerHealthDeviceForPairing,
} from "@/lib/health.key-management";
import {
  getCurrentHealthKeyVersion,
  encryptHealthPayload,
} from "@/lib/health.crypto";
import {
  HEALTH_PAIRING_ALGORITHM,
  HEALTH_PAIRING_PROTOCOL_VERSION,
  createPairingSessionMaterial,
  derivePairingSASFromKeys,
  derivePairingWrappingKey,
  exportPairingPublicKey,
  generatePairingEphemeralKeyPair,
  unwrapHealthKeyBundle,
  wrapHealthKeyBundle,
  type HealthPairingEnvelope,
  type PairingContext,
} from "@/lib/health.pairing";
import type { NativeHealthConnect } from "@/lib/health-connect-bridge";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { LEGAL_VERSIONS } from "@/lib/legal";

type AppleHealthBridge = { _receive?: (payload: { ok?: boolean; status?: string; error?: string; samples?: Array<{ ts: string; type: string; value: number; source: string }> }) => void };

type PairingSessionRecord = {
  id: string;
  initiator_device_id: string;
  recipient_device_id: string | null;
  protocol_version: string;
  status: "pending" | "joined" | "confirmed" | "completed" | "rejected" | "expired" | "locked";
  challenge: string;
  initiator_ephemeral_public_key: JsonWebKey;
  recipient_ephemeral_public_key: JsonWebKey | null;
  expires_at: string;
};

type PairingFlowState = {
  role: "initiator" | "recipient";
  sessionId: string;
  challenge: string;
  keyVersion: number;
  localDeviceId: string;
  localEphemeralPrivateKey: CryptoKey;
};

function parsePairingPublicKey(value: unknown, label: string): JsonWebKey {
  if (
    !value ||
    typeof value !== "object" ||
    (value as JsonWebKey).kty !== "EC" ||
    (value as JsonWebKey).crv !== "P-256" ||
    typeof (value as JsonWebKey).x !== "string" ||
    typeof (value as JsonWebKey).y !== "string"
  ) {
    throw new Error(`${label} est invalide.`);
  }
  const key = value as JsonWebKey;
  return { kty: "EC", crv: "P-256", x: key.x, y: key.y };
}

function parsePairingSession(value: unknown): PairingSessionRecord {
  if (!value || typeof value !== "object") {
    throw new Error("La session de couplage Santé est introuvable.");
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    typeof row.initiator_device_id !== "string" ||
    (row.recipient_device_id !== null && typeof row.recipient_device_id !== "string") ||
    typeof row.protocol_version !== "string" ||
    typeof row.status !== "string" ||
    typeof row.challenge !== "string" ||
    typeof row.expires_at !== "string"
  ) {
    throw new Error("La session de couplage Santé est incomplète.");
  }
  const statuses = ["pending", "joined", "confirmed", "completed", "rejected", "expired", "locked"];
  if (!statuses.includes(row.status)) {
    throw new Error("État de session Santé non reconnu.");
  }
  return {
    id: row.id,
    initiator_device_id: row.initiator_device_id,
    recipient_device_id: row.recipient_device_id as string | null,
    protocol_version: row.protocol_version,
    status: row.status as PairingSessionRecord["status"],
    challenge: row.challenge,
    initiator_ephemeral_public_key: parsePairingPublicKey(
      row.initiator_ephemeral_public_key,
      "La clé éphémère source",
    ),
    recipient_ephemeral_public_key:
      row.recipient_ephemeral_public_key == null
        ? null
        : parsePairingPublicKey(row.recipient_ephemeral_public_key, "La clé éphémère destinataire"),
    expires_at: row.expires_at,
  };
}

function createPairingContext(
  session: PairingSessionRecord,
  keyVersion: number,
): PairingContext {
  if (!session.recipient_device_id || !session.recipient_ephemeral_public_key) {
    throw new Error("Le nouvel appareil n’a pas encore rejoint la session.");
  }
  return {
    sessionId: session.id,
    challenge: session.challenge,
    senderDeviceId: session.initiator_device_id,
    recipientDeviceId: session.recipient_device_id,
    keyVersion,
    senderEphemeralPublicKey: session.initiator_ephemeral_public_key,
    recipientEphemeralPublicKey: session.recipient_ephemeral_public_key,
  };
}


declare global { interface Window { PaceAppleHealth?: AppleHealthBridge; webkit?: { messageHandlers?: { paceHealthKit?: { postMessage: (message: unknown) => void } } }; } }
function isAndroid() { return /Android/i.test(navigator.userAgent); }
function isIOS() { return /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1); }

export function HealthSourcesSection() {
  const insert = useServerFn(insertEncryptedHealthSamples);
  const createPairingSession = useServerFn(createHealthPairingSession);
  const joinPairingSession = useServerFn(joinHealthPairingSession);
  const getPairingSession = useServerFn(getHealthPairingSession);
  const confirmPairingSession = useServerFn(confirmHealthPairingSession);
  const createPairingEnvelope = useServerFn(createHealthPairingEnvelope);
  const completePairingSession = useServerFn(completeHealthPairingSession);
  const [healthConnectAvailable, setHealthConnectAvailable] = useState(false);
  const [healthKitBridgeAvailable, setHealthKitBridgeAvailable] = useState(false);
  const [appleSyncing, setAppleSyncing] = useState(false);
  const [healthConsent, setHealthConsent] = useState(false);
  const [cloudHealthConsent, setCloudHealthConsent] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingCode, setPairingCode] = useState("");
  const [targetPairingCode, setTargetPairingCode] = useState("");
  const [pairingFlow, setPairingFlow] = useState<PairingFlowState | null>(null);
  const [pairingSecurityCode, setPairingSecurityCode] = useState("");
  const platform = useMemo(() => (isAndroid() ? "android" : isIOS() ? "ios" : "web"), []);
  useEffect(() => {
    let active = true;
    (async () => {
      const user = (await supabase.auth.getUser()).data.user;
      if (!user || !active) return;
      const { data } = await supabase
        .from("consent_records")
        .select("consent_type,granted,created_at")
        .in("consent_type", ["health_data", "health_cloud_sync"])
        .eq("legal_version", LEGAL_VERSIONS.eula)
        .eq("policy_version", LEGAL_VERSIONS.privacy)
        .order("created_at", { ascending: false });
      const currentUser = (await supabase.auth.getUser()).data.user;
      if (!active || !currentUser || currentUser.id !== user.id) return;
      const latest = new Map<string, boolean>();
      for (const row of data ?? []) {
        if (!latest.has(row.consent_type)) latest.set(row.consent_type, row.granted);
      }
      setHealthConsent(latest.get("health_data") === true);
      setCloudHealthConsent(latest.get("health_cloud_sync") === true);
    })();
    return () => { active = false; };
  }, []);
  useEffect(() => { setHealthConnectAvailable(!!window.PaceHealthConnect); setHealthKitBridgeAvailable(!!window.webkit?.messageHandlers?.paceHealthKit); const previous = window.PaceAppleHealth?._receive; window.PaceAppleHealth = { _receive: async (payload) => { if (!payload?.ok) { setAppleSyncing(false); toast.error(payload?.error || "Impossible de synchroniser Apple Santé"); return; } const samples = (payload.samples ?? []).filter((sample) => Number.isFinite(sample.value) && sample.ts && sample.type && sample.source === "apple_health"); try { if (samples.length) await registerCurrentHealthDevice("Pace Web"); let inserted = 0; for (let i = 0; i < samples.length; i += 500) { const chunk = samples.slice(i, i + 500); const encrypted = await Promise.all(chunk.map(async (sample) => { const encrypted = await encryptHealthPayload(sample); return { ...encrypted, algorithm: "AES-256-GCM" as const, key_version: 1 }; })); const result = await insert({ data: { records: encrypted } }); inserted += result.inserted; } toast.success(`${inserted} données Apple Santé synchronisées`); } catch (error) { const message = error instanceof Error ? error.message.toLowerCase() : ""; toast.error(message.includes("pair") || message.includes("recovery") || message.includes("provision") ? "Ce navigateur doit être associé à la clé Santé existante avant de synchroniser les données." : "Les données Apple Santé ont été lues mais n'ont pas pu être synchronisées vers Pace."); } finally { setAppleSyncing(false); } }, }; return () => { if (previous) window.PaceAppleHealth = { _receive: previous }; else delete window.PaceAppleHealth; }; }, [insert]);
  const requirePairingConsent = () => {
    if (!healthConsent || !cloudHealthConsent) {
      toast.info("Activez « Accès aux données de santé » et « Synchronisation santé cloud » avant de coupler un appareil.");
      return false;
    }
    return true;
  };

  const preparePairingDevice = async () => {
    if (!requirePairingConsent() || pairingBusy) return;
    setPairingBusy(true);
    try {
      const device = await registerHealthDeviceForPairing("Pace Web");
      setPairingCode(JSON.stringify({ version: 1, deviceId: device.id, publicKey: device.publicKey }));
      toast.success("Code de cet appareil Santé prêt. Transférez-le à l’autre appareil par un canal privé.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible de préparer cet appareil Santé.");
    } finally {
      setPairingBusy(false);
    }
  };

  const sendPairingKey = async () => {
    if (!requirePairingConsent() || pairingBusy) return;
    setPairingBusy(true);
    try {
      const parsed = JSON.parse(targetPairingCode) as { version?: number; deviceId?: string; publicKey?: JsonWebKey };
      if (
        parsed.version !== 1 ||
        typeof parsed.deviceId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(parsed.deviceId) ||
        !parsed.publicKey ||
        parsed.publicKey.kty !== "EC" ||
        parsed.publicKey.crv !== "P-256" ||
        typeof parsed.publicKey.x !== "string" ||
        typeof parsed.publicKey.y !== "string"
      ) throw new Error("Le code de l’autre appareil est invalide.");
      await pairNewHealthDevice(parsed.deviceId, parsed.publicKey);
      toast.success("Clé Santé chiffrée envoyée. Sur le nouvel appareil, utilisez « Récupérer la clé ».");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible d’envoyer la clé Santé.");
    } finally {
      setPairingBusy(false);
    }
  };

  const receivePairingKey = async () => {
    if (!requirePairingConsent() || pairingBusy) return;
    setPairingBusy(true);
    try {
      const device = await registerHealthDeviceForPairing("Pace Web");
      await acceptHealthDevicePairing(device.id);
      toast.success("Clé Santé récupérée. Cet appareil peut maintenant déchiffrer l’historique partagé.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Aucune clé Santé disponible pour cet appareil.");
    } finally {
      setPairingBusy(false);
    }
  };

  const copyPairingCode = async () => {
    if (!pairingCode) return;
    try {
      await navigator.clipboard.writeText(pairingCode);
      toast.success("Code Santé copié.");
    } catch {
      toast.info("Sélectionnez le code affiché pour le copier manuellement.");
    }
  };

  const requireHealthConsent = () => {
    if (!healthConsent) {
      toast.info("Activez d’abord « Accès aux données de santé » dans Paramètres → Confidentialité.");
      return false;
    }
    return true;
  };
  const connectHealthConnect = () => {
    if (!requireHealthConsent()) return;
    if (!cloudHealthConsent) {
      toast.info("Activez aussi « Synchronisation santé cloud » pour envoyer les données vers Pace.");
      return;
    }
    if (!healthConnectAvailable) { toast.info("Health Connect nécessite l'application Android Pace. La PWA ne peut pas y accéder directement."); return; } window.PaceHealthConnect?.requestSync?.(); };
  const connectAppleHealth = () => {
    if (!requireHealthConsent()) return;
    if (!cloudHealthConsent) {
      toast.info("Activez aussi « Synchronisation santé cloud » pour envoyer les données vers Pace.");
      return;
    }
    if (!healthKitBridgeAvailable) { toast.info("Apple Santé nécessite la version iOS native de Pace avec HealthKit. La PWA ne peut pas y accéder directement."); return; } setAppleSyncing(true); window.webkit?.messageHandlers?.paceHealthKit?.postMessage({ action: "requestAuthorizationAndSync" }); };

  return (
    <details className="pt-3 border-t border-border group">
      <summary className="cursor-pointer list-none flex items-center gap-2 text-sm font-medium"><HeartPulse className="size-4 text-primary" /><span className="flex-1">Sources de santé</span><span className="text-xs text-muted-foreground transition-transform group-open:rotate-180">⌄</span></summary>
      <div className="pt-3 space-y-1">
        <SourceRow icon={<Activity className="size-4" />} title="Health Connect" description="Android · Xiaomi / Mi Fitness → Health Connect → Pace" status={healthConnectAvailable ? "Disponible" : platform === "android" ? "Application Android requise" : "Indisponible dans la PWA"} action="Synchroniser" onClick={connectHealthConnect} />
        <SourceRow icon={<Apple className="size-4" />} title="Apple Santé" description="iPhone · Apple Santé / HealthKit → Pace" status={healthKitBridgeAvailable ? appleSyncing ? "Synchronisation…" : "Disponible" : platform === "ios" ? "Application iOS native requise" : "Indisponible dans la PWA"} action="Configurer" onClick={connectAppleHealth} />
        <SourceRow icon={<Smartphone className="size-4" />} title="Mi Fitness" description="Pas de connexion privée Xiaomi : les données passent par les APIs officielles du téléphone." status={platform === "android" ? "Via Health Connect" : platform === "ios" ? "Via Apple Santé" : "Via l'application mobile"} action="Voir le parcours" onClick={() => toast.info("Mi Fitness : active les données tierces puis synchronise vers Health Connect sur Android ou Apple Santé sur iPhone.")} />
        <div className="mt-4 rounded-xl border border-border p-3 space-y-3">
          <div>
            <div className="text-sm font-medium">Appareils Santé et chiffrement</div>
            <p className="text-xs text-muted-foreground mt-1">
              Sur l’appareil déjà appairé, préparez d’abord la clé avant d’enregistrer le nouvel appareil.
              Sur le nouvel appareil, préparez ensuite son code puis récupérez le bundle envoyé par la source.
              Le code contient uniquement un identifiant et une clé publique ; la clé de santé reste chiffrée pour le destinataire.
            </p>
          </div>
          <Button size="sm" variant="secondary" disabled={pairingBusy || !healthConsent || !cloudHealthConsent} onClick={preparePairingDevice}>
            {pairingBusy ? "Opération…" : "Préparer cet appareil"}
          </Button>
          {pairingCode && (
            <div className="space-y-2">
              <textarea readOnly value={pairingCode} aria-label="Code de préparation de l’appareil Santé" className="w-full min-h-20 rounded-lg border border-border bg-muted/40 p-2 text-xs font-mono" />
              <Button size="sm" variant="outline" onClick={copyPairingCode}>Copier le code</Button>
            </div>
          )}
          <div className="space-y-2">
            <label className="block text-xs font-medium" htmlFor="health-target-pairing-code">Code de l’autre appareil</label>
            <textarea id="health-target-pairing-code" value={targetPairingCode} onChange={(event) => setTargetPairingCode(event.target.value)} placeholder="Collez ici le code généré sur le nouvel appareil" className="w-full min-h-20 rounded-lg border border-border bg-background p-2 text-xs font-mono" />
            <Button size="sm" disabled={pairingBusy || !healthConsent || !cloudHealthConsent || !targetPairingCode.trim()} onClick={sendPairingKey}>Envoyer la clé à cet appareil</Button>
            <Button size="sm" variant="outline" disabled={pairingBusy || !healthConsent || !cloudHealthConsent} onClick={receivePairingKey}>Récupérer la clé sur cet appareil</Button>
          </div>
          <p className="text-[11px] text-muted-foreground">Échangez le code directement entre vos appareils, via un canal privé. Ne le publiez pas dans un espace partagé.</p>
        </div>
        <div className="border-t border-dashed border-border/70 pt-3 text-[11px] text-muted-foreground leading-relaxed"><strong className="text-foreground">Aucune donnée simulée.</strong> Une source n'est indiquée comme connectée que lorsqu'une passerelle native réelle est disponible.</div>
      </div>
    </details>
  );
}

function SourceRow({ icon, title, description, status, onClick, action }: { icon: React.ReactNode; title: string; description: string; status: string; onClick: () => void; action: string }) {
  return <div className="flex items-start gap-3 py-3 border-b border-border/60 last:border-b-0"><div className="size-9 rounded-lg bg-muted grid place-items-center shrink-0">{icon}</div><div className="flex-1 min-w-0"><div className="font-medium text-sm">{title}</div><div className="text-xs text-muted-foreground mt-0.5">{description}</div><div className="flex items-center gap-1.5 mt-2 text-[11px]"><CheckCircle2 className="size-3.5" /><span>{status}</span></div></div><Button size="sm" variant="secondary" className="rounded-xl shrink-0" onClick={onClick}>{action}<ExternalLink className="size-3.5 ml-1" /></Button></div>;
}
