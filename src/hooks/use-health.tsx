import { useEffect, useState, useCallback } from "react";
import { useServerFn } from "@tanstack/react-start";
import { listEncryptedHealthSamples } from "@/lib/health.functions";
import { decryptHealthPayload } from "@/lib/health.crypto";
import { migrateLegacyHealthSamplesToE2ee } from "@/lib/health.migration";
import { backfillHealthE2eeDedupeHashes } from "@/lib/health.dedupe.backfill";
import { useAuth } from "@/hooks/use-auth";
import { createPrivateRealtimeChannel, supabase } from "@/integrations/supabase/client";
import { isLegalCategoryAllowed } from "@/lib/legal";

export type HealthToday = {
  steps: number;
  kcalActive: number;
  kcalBasal: number;
  kcalTotal: number;
  distanceM: number;
  sleepMin: number;
  sleepDeepMin: number;
  sleepLightMin: number;
  sleepRemMin: number;
  exerciseMin: number;
  heartRate: number | null;
  restingHeartRate: number | null;
  hrvMs: number | null;
  weightKg: number | null;
  bodyFatPercent: number | null;
  bodyWaterKg: number | null;
  leanMassKg: number | null;
  oxygenSaturation: number | null;
  temperatureC: number | null;
  respiratoryRate: number | null;
  electrodermalActivity: number | null;
  cadenceRpm: number | null;
  powerW: number | null;
  recoveryLabel: string;
  recoveryDetail: string;
  sources: Record<string, string | null>;
  lastSource: string | null;
  lastTs: string | null;
  count: number;
};

const EMPTY: HealthToday = {
  steps: 0, kcalActive: 0, kcalBasal: 0, kcalTotal: 0, distanceM: 0,
  sleepMin: 0, sleepDeepMin: 0, sleepLightMin: 0, sleepRemMin: 0, exerciseMin: 0,
  heartRate: null, restingHeartRate: null, hrvMs: null, weightKg: null,
  bodyFatPercent: null, bodyWaterKg: null, leanMassKg: null,
  oxygenSaturation: null, temperatureC: null, respiratoryRate: null,
  electrodermalActivity: null, cadenceRpm: null, powerW: null,
  recoveryLabel: "Données insuffisantes",
  recoveryDetail: "Plusieurs jours de mesures sont nécessaires pour comparer la récupération.",
  sources: {}, lastSource: null, lastTs: null, count: 0,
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
  "steps", "kcal_active", "kcal_basal", "kcal_total", "heart_rate",
  "resting_heart_rate", "hrv_rmssd_ms", "hrv_sdnn_ms", "distance_m",
  "sleep_min", "sleep_asleep_min", "sleep_awake_min", "sleep_deep_min",
  "sleep_light_min", "sleep_rem_min", "exercise_duration_min", "weight_kg",
  "body_fat_pct", "body_water_kg", "lean_mass_kg", "bmi",
  "oxygen_saturation", "temperature_c", "respiratory_rate",
  "electrodermal_activity", "cadence_rpm", "power_w",
]);

function localDay(value: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(value)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function aggregateHealthSamples(samples: HealthSample[], timeZone: string): HealthToday {
  const todayKey = localDay(new Date(), timeZone);
  const recent = samples
    .filter((sample) => SAMPLE_TYPES.has(sample.type) && Number.isFinite(sample.value) && Number.isFinite(Date.parse(sample.ts)))
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const today = recent.filter((sample) => localDay(new Date(sample.ts), timeZone) === todayKey);

  const sum = (rows: HealthSample[], type: string) =>
    rows.filter((sample) => sample.type === type).reduce((total, sample) => total + sample.value, 0);
  const latest = (rows: HealthSample[], ...types: string[]) =>
    rows.find((sample) => types.includes(sample.type))?.value ?? null;
  const latestSource = (rows: HealthSample[], type: string) =>
    rows.find((sample) => sample.type === type)?.source ?? null;

  const sleepDeepMin = sum(today, "sleep_deep_min");
  const sleepLightMin = sum(today, "sleep_light_min");
  const sleepRemMin = sum(today, "sleep_rem_min");
  const stagedSleepMin = sleepDeepMin + sleepLightMin + sleepRemMin;
  const asleepMin = sum(today, "sleep_asleep_min");
  const sleepMin = Math.round(stagedSleepMin > 0 ? stagedSleepMin : asleepMin > 0 ? asleepMin : sum(today, "sleep_min"));

  const kcalActive = sum(today, "kcal_active");
  const kcalBasal = sum(today, "kcal_basal");
  const kcalReportedTotal = sum(today, "kcal_total");
  const kcalTotal = Math.round(kcalReportedTotal > 0 ? kcalReportedTotal : kcalActive + kcalBasal);

  const latestHrv = latest(recent, "hrv_rmssd_ms", "hrv_sdnn_ms");
  const hrvType = recent.find((sample) => sample.type === "hrv_rmssd_ms" || sample.type === "hrv_sdnn_ms")?.type;
  const todayHrv = hrvType ? today.find((sample) => sample.type === hrvType)?.value ?? null : null;
  const todayRhr = latest(today, "resting_heart_rate");
  const previousBaseline: Array<{ hrv: number; rhr: number }> = [];
  if (hrvType) {
    for (let offset = 1; offset <= 6; offset += 1) {
      const day = localDay(new Date(Date.now() - offset * 86_400_000), timeZone);
      const rows = recent.filter((sample) => localDay(new Date(sample.ts), timeZone) === day);
      const hrv = latest(rows, hrvType);
      const rhr = latest(rows, "resting_heart_rate");
      if (hrv !== null && rhr !== null) previousBaseline.push({ hrv, rhr });
    }
  }

  let recoveryLabel = "Données insuffisantes";
  let recoveryDetail = "Il faut plusieurs jours de mesures HRV et de fréquence cardiaque au repos pour établir une tendance.";
  if (todayHrv !== null && todayRhr !== null && previousBaseline.length >= 3) {
    const hrvAverage = previousBaseline.reduce((total, item) => total + item.hrv, 0) / previousBaseline.length;
    const rhrAverage = previousBaseline.reduce((total, item) => total + item.rhr, 0) / previousBaseline.length;
    if (todayHrv < hrvAverage * 0.85 && todayRhr > rhrAverage + 5) recoveryLabel = "Plus basse que ta tendance";
    else if (todayHrv >= hrvAverage * 0.95 && todayRhr <= rhrAverage + 3) recoveryLabel = "Dans ta tendance";
    else recoveryLabel = "Variable";
    recoveryDetail = "Tendance HRV et fréquence cardiaque au repos comparée aux six jours précédents ; ce n’est pas un diagnostic de stress ou de fatigue.";
  } else if (latestHrv !== null || todayRhr !== null) {
    recoveryLabel = "Historique en construction";
  }

  const sources = Object.fromEntries(
    ["steps", "kcal_active", "kcal_basal", "kcal_total", "distance_m", "sleep_asleep_min", "sleep_deep_min", "heart_rate", "resting_heart_rate", "weight_kg", "body_fat_pct"]
      .map((type) => [type, latestSource(today, type)]),
  );

  return {
    steps: Math.round(sum(today, "steps")),
    kcalActive: Math.round(kcalActive),
    kcalBasal: Math.round(kcalBasal),
    kcalTotal,
    distanceM: Math.round(sum(today, "distance_m")),
    sleepMin,
    sleepDeepMin: Math.round(sleepDeepMin),
    sleepLightMin: Math.round(sleepLightMin),
    sleepRemMin: Math.round(sleepRemMin),
    exerciseMin: Math.round(sum(today, "exercise_duration_min")),
    heartRate: latest(today, "heart_rate"),
    restingHeartRate: todayRhr,
    hrvMs: latestHrv,
    // Weight and composition often update once per morning; retain the latest
    // consented reading from the seven-day window instead of blanking at noon.
    weightKg: latest(recent, "weight_kg"),
    bodyFatPercent: latest(recent, "body_fat_pct"),
    bodyWaterKg: latest(recent, "body_water_kg"),
    leanMassKg: latest(recent, "lean_mass_kg"),
    oxygenSaturation: latest(today, "oxygen_saturation"),
    temperatureC: latest(today, "temperature_c"),
    respiratoryRate: latest(today, "respiratory_rate"),
    electrodermalActivity: latest(today, "electrodermal_activity"),
    cadenceRpm: latest(today, "cadence_rpm"),
    powerW: latest(today, "power_w"),
    recoveryLabel,
    recoveryDetail,
    sources,
    lastSource: today[0]?.source ?? null,
    lastTs: today[0]?.ts ?? null,
    count: today.length,
  };
}

export function useHealthToday() {
  const { user } = useAuth();
  const fetchEncrypted = useServerFn(listEncryptedHealthSamples);
  const [data, setData] = useState<HealthToday>(EMPTY);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!user) {
      setData(EMPTY);
      return;
    }

    setLoading(true);
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const migrationKey = `pace-health-e2ee-migrated:${user.id}`;
      const migrationAttemptsKey = `pace-health-e2ee-migration-attempts:${user.id}`;
      if (localStorage.getItem(migrationKey) !== "1") {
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
            localStorage.setItem(migrationKey, "1");
            if (migration.deleted > 0) {
              window.dispatchEvent(new Event("pace.health.changed"));
            }
          } catch {
            // Legacy migration is best-effort. Continue loading already-encrypted health data.
          }
        }
      }

      const dedupeBackfillKey = `pace-health-e2ee-dedupe-backfilled:${user.id}`;
      if (localStorage.getItem(dedupeBackfillKey) !== "1") {
        try {
          const backfill = await backfillHealthE2eeDedupeHashes();
          if (backfill.skipped === 0) localStorage.setItem(dedupeBackfillKey, "1");
        } catch (error) {
          console.warn("health E2EE dedupe backfill deferred", error);
        }
      }

      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const windowStart = new Date(dayStart);
      windowStart.setDate(windowStart.getDate() - 6);
      const dayEnd = new Date(dayStart);
      dayEnd.setDate(dayEnd.getDate() + 1);

      const response = await fetchEncrypted({
        data: {
          limit: 10000,
          since: windowStart.toISOString(),
          until: dayEnd.toISOString(),
        },
      });
      const records = response.records as EncryptedHealthRecord[];
      const samples: HealthSample[] = [];

      for (const record of records) {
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

      setData(aggregateHealthSamples(samples, timeZone));
    } catch (error) {
      console.error("health refresh", error);
      setData(EMPTY);
    } finally {
      setLoading(false);
    }
  }, [user, fetchEncrypted]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const handler = () => void refresh();
    window.addEventListener("pace.health.changed", handler);
    const onOnline = () => void refresh();
    window.addEventListener("online", onOnline);
    if (!user) {
      return () => {
        window.removeEventListener("pace.health.changed", handler);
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

    // Private channel authorization is scoped to the existing account topic.
    // The health table itself remains protected by its own RLS and publication.
    const channelName = `pace-user-state:${user.id}`;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let cancelled = false;
    let connecting = false;

    const stopRealtime = () => {
      const current = channel;
      channel = null;
      if (current) void supabase.removeChannel(current);
    };

    const subscribeRealtime = async () => {
      if (cancelled || channel || connecting || !isLegalCategoryAllowed("sync_cloud")) return;
      connecting = true;
      try {
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError || !sessionData.session?.access_token) return;
        await supabase.realtime.setAuth(sessionData.session.access_token);
        if (cancelled || !isLegalCategoryAllowed("sync_cloud") || channel) return;

        const nextChannel = createPrivateRealtimeChannel(channelName);
        channel = nextChannel;
        nextChannel.on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "health_samples_e2ee",
            filter: `user_id=eq.${user.id}`,
          },
          scheduleRefresh,
        );
        void nextChannel.subscribe();
      } catch (error) {
        console.warn("[health] private Realtime subscription unavailable", error instanceof Error ? error.message : error);
        stopRealtime();
      } finally {
        connecting = false;
      }
    };

    const onLegalChanged = () => {
      if (isLegalCategoryAllowed("sync_cloud")) void subscribeRealtime();
      else stopRealtime();
    };

    void subscribeRealtime();
    window.addEventListener("pace.legal.changed", onLegalChanged);
    const fallbackTimer = window.setInterval(() => {
      if (document.visibilityState === "visible" && isLegalCategoryAllowed("sync_cloud")) {
        void refresh();
      }
    }, 60_000);

    return () => {
      cancelled = true;
      window.removeEventListener("pace.health.changed", handler);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pace.legal.changed", onLegalChanged);
      window.clearInterval(fallbackTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
      stopRealtime();
    };
  }, [refresh, user]);

  return { data, loading, refresh };
}
