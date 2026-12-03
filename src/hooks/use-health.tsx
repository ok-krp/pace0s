import { useEffect, useState, useCallback, useRef } from "react";
import { useServerFn } from "@tanstack/react-start";
import { listEncryptedHealthSamples } from "@/lib/health.functions";
import { decryptHealthPayload } from "@/lib/health.crypto";
import { migrateLegacyHealthSamplesToE2ee } from "@/lib/health.migration";
import { backfillHealthE2eeDedupeHashes } from "@/lib/health.dedupe.backfill";
import { getLegalConsentStatus } from "@/lib/legal.functions";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";

export type HealthToday = {
  steps: number; kcalActive: number; kcalTotal: number; distanceM: number; sleepMin: number; exerciseMin: number;
  heartRate: number | null; restingHeartRate: number | null; weightKg: number | null; oxygenSaturation: number | null;
  temperatureC: number | null; cadenceRpm: number | null; powerW: number | null; sources: Record<string, string | null>;
  lastSource: string | null; lastTs: string | null; count: number;
};

const EMPTY: HealthToday = {
  steps: 0, kcalActive: 0, kcalTotal: 0, distanceM: 0, sleepMin: 0, exerciseMin: 0,
  heartRate: null, restingHeartRate: null, weightKg: null, oxygenSaturation: null,
  temperatureC: null, cadenceRpm: null, powerW: null, sources: {}, lastSource: null, lastTs: null, count: 0,
};

type HealthSample = {
  ts: string;
  type: string;
  value: number;
  source?: string | null;
};

type EncryptedHealthRecord = {
  ciphertext: string;
  nonce: string;
  algorithm: "AES-256-GCM";
  key_version: number;
};

const SAMPLE_TYPES = new Set([
  "steps", "kcal_active", "kcal_total", "heart_rate", "resting_heart_rate",
  "distance_m", "sleep_min", "exercise_duration_min", "weight_kg",
  "oxygen_saturation", "temperature_c", "cadence_rpm", "power_w",
]);

function localDayBounds(timeZone: string) {
  const now = new Date();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const start = new Date(`${localDate}T00:00:00`);
  const next = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { localDate, start, next };
}

function aggregateHealthSamples(samples: HealthSample[], timeZone: string): HealthToday {
  const { localDate } = localDayBounds(timeZone);
  const today = samples
    .filter((sample) => SAMPLE_TYPES.has(sample.type))
    .filter((sample) => {
      const date = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(sample.ts));
      return date === localDate;
    })
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));

  const sum = (type: string) =>
    today.filter((sample) => sample.type === type).reduce((total, sample) => total + Number(sample.value), 0);
  const latest = (type: string) => today.find((sample) => sample.type === type)?.value ?? null;
  const latestSource = (type: string) => today.find((sample) => sample.type === type)?.source ?? null;

  return {
    steps: Math.round(sum("steps")),
    kcalActive: Math.round(sum("kcal_active")),
    kcalTotal: Math.round(sum("kcal_total")),
    distanceM: Math.round(sum("distance_m")),
    sleepMin: Math.round(sum("sleep_min")),
    exerciseMin: Math.round(sum("exercise_duration_min")),
    heartRate: latest("heart_rate"),
    restingHeartRate: latest("resting_heart_rate"),
    weightKg: latest("weight_kg"),
    oxygenSaturation: latest("oxygen_saturation"),
    temperatureC: latest("temperature_c"),
    cadenceRpm: latest("cadence_rpm"),
    powerW: latest("power_w"),
    sources: Object.fromEntries(
      ["steps", "kcal_active", "kcal_total", "distance_m", "sleep_min", "exercise_duration_min", "heart_rate", "resting_heart_rate", "weight_kg"]
        .map((type) => [type, latestSource(type)]),
    ),
    lastSource: today[0]?.source ?? null,
    lastTs: today[0]?.ts ?? null,
    count: today.length,
  };
}

export function useHealthToday() {
  const { user } = useAuth();
  const fetchEncrypted = useServerFn(listEncryptedHealthSamples);
  const fetchLegalConsent = useServerFn(getLegalConsentStatus);
  const [data, setData] = useState<HealthToday>(EMPTY);
  const [loading, setLoading] = useState(false);
  const refreshGeneration = useRef(0);
  const currentUserId = useRef<string | null>(user?.id ?? null);
  currentUserId.current = user?.id ?? null;

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    const requestedUserId = user?.id ?? null;
    const isCurrent = () =>
      generation === refreshGeneration.current && currentUserId.current === requestedUserId;

    if (!user) {
      setData(EMPTY);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      // Fail closed before migration, backfill, or encrypted reads when consent
      // is revoked or cannot be verified.
      const consent = await fetchLegalConsent();
      if (!isCurrent()) return;
      if (consent.opts.health_data !== true || consent.opts.health_cloud_sync !== true) {
        setData(EMPTY);
        return;
      }
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      // Backfill existing encrypted records before migrating plaintext rows.
      // Otherwise legacy samples can be re-encrypted before older rows have stable
      // dedupe hashes, which may create duplicate encrypted records.
      const dedupeBackfillKey = `pace-health-e2ee-dedupe-backfilled:${user.id}`;
      let dedupeBackfillReady = localStorage.getItem(dedupeBackfillKey) === "1";
      if (!dedupeBackfillReady) {
        try {
          const backfill = await backfillHealthE2eeDedupeHashes();
          if (!isCurrent()) return;
          if (backfill.skipped === 0) {
            localStorage.setItem(dedupeBackfillKey, "1");
            dedupeBackfillReady = true;
          } else {
            console.warn("health E2EE dedupe backfill incomplete", backfill);
          }
        } catch (error) {
          console.warn("health E2EE dedupe backfill deferred", error);
        }
      }

      if (!isCurrent()) return;

      const migrationKey = `pace-health-e2ee-migrated:${user.id}`;
      const migrationAttemptsKey = `pace-health-e2ee-migration-attempts:${user.id}`;
      if (dedupeBackfillReady && localStorage.getItem(migrationKey) !== "1") {
        let migrationAttempts = 0;
        try {
          migrationAttempts = Number(sessionStorage.getItem(migrationAttemptsKey) ?? "0");
        } catch {
          migrationAttempts = 0;
        }

        if (migrationAttempts < 2) {
          try {
            try {
              sessionStorage.setItem(migrationAttemptsKey, String(migrationAttempts + 1));
            } catch {
              // Session storage is best-effort; migration failure must never block E2EE reads.
            }

            const migration = await migrateLegacyHealthSamplesToE2ee();
            if (!isCurrent()) return;
            localStorage.setItem(migrationKey, "1");
            if (migration.deleted > 0) {
              window.dispatchEvent(new Event("pace.health.changed"));
            }
          } catch {
            // Legacy migration is best-effort. Continue loading already-encrypted health data.
          }
        }
      }

      if (!isCurrent()) return;
      const response = await fetchEncrypted({ data: { limit: 10000 } });
      if (!isCurrent()) return;
      const records = response.records as EncryptedHealthRecord[];
      const samples: HealthSample[] = [];

      for (const record of records) {
        if (!isCurrent()) return;
        try {
          if (record.algorithm !== "AES-256-GCM" || !Number.isInteger(record.key_version) || record.key_version < 1) continue;
          const payload = await decryptHealthPayload(record.ciphertext, record.nonce, record.key_version);
          if (
            payload &&
            typeof payload === "object" &&
            "ts" in payload &&
            "type" in payload &&
            "value" in payload &&
            typeof (payload as HealthSample).ts === "string" &&
            typeof (payload as HealthSample).type === "string" &&
            typeof (payload as HealthSample).value === "number"
          ) {
            samples.push(payload as HealthSample);
          }
        } catch (error) {
          console.warn("Skipping undecryptable health record", error);
        }
      }

      if (isCurrent()) setData(aggregateHealthSamples(samples, timeZone));
    } catch (error) {
      if (isCurrent()) {
        console.error("health refresh", error);
        setData(EMPTY);
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [user, fetchEncrypted, fetchLegalConsent]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const handler = () => void refresh();
    const onLegalChanged = () => {
      let consent: string | null = null;
      let opts: Record<string, unknown> | null = null;
      try {
        consent = window.localStorage.getItem("pace.legal.consent");
        opts = consent ? (JSON.parse(consent) as { opts?: Record<string, unknown> }).opts ?? null : null;
      } catch {
        opts = null;
      }
      if (opts?.health_data !== true || opts?.health_cloud_sync !== true) {
        refreshGeneration.current += 1;
        setData(EMPTY);
      }
      void refresh();
    };
    window.addEventListener("pace.health.changed", handler);
    window.addEventListener("pace.legal.changed", onLegalChanged);
    const onOnline = () => void refresh();
    window.addEventListener("online", onOnline);
    if (!user) {
      return () => {
        window.removeEventListener("pace.health.changed", handler);
        window.removeEventListener("pace.legal.changed", onLegalChanged);
        window.removeEventListener("online", onOnline);
      };
    }

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refresh();
      }, 150);
    };

    const channelName = `pace-health-e2ee-${user.id}`;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let cancelled = false;

    const subscribeRealtime = async () => {
      const existing = supabase.getChannels().find((candidate) => candidate.topic === `realtime:${channelName}`);
      if (existing) {
        await supabase.removeChannel(existing);
      }
      if (cancelled) return;

      channel = supabase.channel(channelName);
      channel.on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "health_samples_e2ee",
          filter: `user_id=eq.${user.id}`,
        },
        scheduleRefresh,
      );
      void channel.subscribe();
    };

    void subscribeRealtime();

    return () => {
      cancelled = true;
      refreshGeneration.current += 1;
      window.removeEventListener("pace.health.changed", handler);
      window.removeEventListener("pace.legal.changed", onLegalChanged);
      window.removeEventListener("online", onOnline);
      if (refreshTimer) clearTimeout(refreshTimer);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [refresh, user]);

  return { data, loading, refresh };
}
