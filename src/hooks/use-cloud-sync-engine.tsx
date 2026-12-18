import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { createPrivateRealtimeChannel, supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import {
  DEFAULT_LEGAL_OPTS,
  isLegalCategoryAllowed,
  readLocalLegalConsent,
  writeLocalLegalConsent,
} from "@/lib/legal";
import { applyRemoteWrite, onLocalWrite } from "@/lib/storage";
import { readDomain, sanitizeNutritionItems } from "@/lib/domain-store";

const PACE_PREFIX = "pace.";
const INTERNAL_PREFIX = "pace.__";
const DOMAIN_PREFIX = "pace.domain.";
const DOMAIN_OUTBOX_KEY = "pace.domain.outbox";
function keyPrefixRegex(prefix: string) {
  // Prefixes contain literal dots and underscores; a regex keeps underscores
  // literal (unlike SQL LIKE, where _ is a one-character wildcard).
  return `^${prefix.replaceAll(".", "[.]")}`;
}
const DEVICE_LOCAL_SYNC_KEYS = [
  "pace.sport.active",
  "pace.legal.consent",
  "pace.billing.device_id",
  "pace.watch.last_metrics",
  "pace.ai.conversations",
  "pace.ai.deleted_conversations",
  DOMAIN_OUTBOX_KEY,
] as const;
const DEVICE_LOCAL_SYNC_PREFIXES = [
  "pace.__",
  "pace.ai.pending:",
  "pace.ai.debug",
  "pace.local-ai.",
  "pace.ai.local.",
  "pace.privacy.",
  "pace.finance.",
  "pace.ble.",
  "pace.import.",
] as const;
const DEVICE_LOCAL_DOMAIN_SYNC_KEYS = DEVICE_LOCAL_SYNC_KEYS
  .filter((key) => !key.startsWith(DOMAIN_PREFIX))
  .map((key) => `${DOMAIN_PREFIX}${key.slice(PACE_PREFIX.length)}`);
const LEGACY_DEVICE_LOCAL_SYNC_KEYS = DEVICE_LOCAL_SYNC_KEYS.map(
  (key) => `lt.${key.slice(PACE_PREFIX.length)}`,
);
const LEGACY_DEVICE_LOCAL_DOMAIN_SYNC_KEYS = DEVICE_LOCAL_DOMAIN_SYNC_KEYS.map(
  (key) => `lt.${key.slice(PACE_PREFIX.length)}`,
);
const DEVICE_LOCAL_DOMAIN_SYNC_PREFIXES = DEVICE_LOCAL_SYNC_PREFIXES.map(
  (prefix) => `${DOMAIN_PREFIX}${prefix.slice(PACE_PREFIX.length)}`,
);
const ALL_DEVICE_LOCAL_SYNC_PREFIXES = [
  ...DEVICE_LOCAL_SYNC_PREFIXES,
  ...DEVICE_LOCAL_DOMAIN_SYNC_PREFIXES,
] as const;
const DEVICE_LOCAL_PULL_KEYS = [
  ...DEVICE_LOCAL_SYNC_KEYS,
  ...LEGACY_DEVICE_LOCAL_SYNC_KEYS,
  ...DEVICE_LOCAL_DOMAIN_SYNC_KEYS,
  ...LEGACY_DEVICE_LOCAL_DOMAIN_SYNC_KEYS,
] as const;
const DEVICE_LOCAL_PULL_FILTER = `(${DEVICE_LOCAL_PULL_KEYS.map((key) => `"${key}"`).join(",")})`;
const EXCLUDED = new Set<string>(DEVICE_LOCAL_SYNC_KEYS);
const QUEUE_KEY = "pace.__sync_queue";
const META_KEY = "pace.__sync_meta_v2";
const LEGACY_META_KEY = "pace.__sync_meta";
const DEVICE_KEY = "pace.__sync_device_id";
const DEVICE_ID = getDeviceId();
const CONFLICTS_KEY = "pace.__sync_conflicts";
const APPEARANCE_BOOTSTRAP_KEY = "pace.__appearance_sync_bootstrapped:v1";
const APPEARANCE_SYNC_KEY_FAMILIES = [
  {
    localKey: "pace.visual-theme",
    remoteKeys: ["pace.visual-theme", "pace.domain.visual-theme", "lt.visual-theme", "lt.domain.visual-theme"],
  },
  {
    localKey: "pace.dark",
    remoteKeys: ["pace.dark", "pace.domain.dark", "lt.dark", "lt.domain.dark"],
  },
  {
    localKey: "pace.wallpaper",
    remoteKeys: ["pace.wallpaper", "pace.domain.wallpaper", "lt.wallpaper", "lt.domain.wallpaper"],
  },
] as const;

type SyncMeta = Record<string, string>;
export type SyncStatus = "idle" | "syncing" | "ok" | "error" | "offline";
export type SyncConflict = { id: string; key: string; localValue: unknown; remoteValue: unknown; remoteUpdatedAt: string; detectedAt: string; };
type SyncRow = { key: string; value: unknown; updated_at: string; updated_by: string | null };
type ServerWriteResult = { accepted: boolean; updated_at: string | null };
type QueueItem = { key: string; value: unknown; updatedAt: string; mutationId?: string; ownerUserId?: string };
type LegacyQueue = string[] | QueueItem[];
type DomainRecord = { version: 1; updatedAt: string; mutationId: string; value: unknown };

function getDeviceId() {
  if (typeof window === "undefined") return "server";
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    localStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch { return `${Date.now()}-${Math.random()}`; }
}
function isDeviceLocalSyncKey(key: string) {
  const canonicalKey = key.startsWith("lt.") ? `${PACE_PREFIX}${key.slice("lt.".length)}` : key;
  const domainCanonicalKey = canonicalKey.startsWith(DOMAIN_PREFIX)
    ? `${PACE_PREFIX}${canonicalKey.slice(DOMAIN_PREFIX.length)}`
    : canonicalKey;
  return EXCLUDED.has(canonicalKey) ||
    EXCLUDED.has(domainCanonicalKey) ||
    ALL_DEVICE_LOCAL_SYNC_PREFIXES.some((prefix) => canonicalKey.startsWith(prefix));
}
function isSyncableKey(key: string) {
  return key.startsWith(PACE_PREFIX) &&
    !key.startsWith(INTERNAL_PREFIX) &&
    key !== DOMAIN_OUTBOX_KEY &&
    !isDeviceLocalSyncKey(key);
}
function readWallpaperCandidate(key: string, value: unknown): unknown {
  const canonicalKey = key.startsWith("lt.") ? `pace.${key.slice(3)}` : key;
  if (!["pace.wallpaper", "pace.domain.wallpaper"].includes(canonicalKey)) return undefined;
  let candidate = value;
  while (candidate && typeof candidate === "object" && "value" in candidate &&
      "version" in candidate && (candidate as { version?: unknown }).version === 1) {
    candidate = (candidate as { value: unknown }).value;
  }
  return candidate;
}
function isInlineWallpaperValue(key: string, value: unknown) {
  const candidate = readWallpaperCandidate(key, value);
  if (!candidate || typeof candidate !== "object" || !("kind" in candidate) ||
      (candidate as { kind?: unknown }).kind !== "custom") return false;
  const wallpaper = candidate as {
    dataUrl?: unknown;
    localPath?: unknown;
    storagePath?: unknown;
  };
  // A custom wallpaper is portable only when it references an object in the
  // account-private Storage bucket. Reject legacy inline bytes, native paths,
  // and malformed custom records before queueing or applying remote state.
  return (
    typeof wallpaper.dataUrl === "string" ||
    typeof wallpaper.localPath === "string" ||
    typeof wallpaper.storagePath !== "string" ||
    wallpaper.storagePath.trim().length === 0
  );
}
function isWallpaperPathOwnedByUser(key: string, value: unknown, userId: string) {
  const candidate = readWallpaperCandidate(key, value);
  if (!candidate || typeof candidate !== "object" || !("kind" in candidate) ||
      (candidate as { kind?: unknown }).kind !== "custom") return true;
  const storagePath = (candidate as { storagePath?: unknown }).storagePath;
  if (typeof storagePath !== "string") return false;
  const ownerPrefix = `${userId}/`;
  if (!storagePath.startsWith(ownerPrefix)) return false;
  const objectName = storagePath.slice(ownerPrefix.length);
  // Current and legacy clients use a single generated object filename below
  // the user folder. Reject nested, empty, traversal-like, or encoded paths.
  return objectName.length > 0 &&
    objectName !== "." &&
    objectName !== ".." &&
    /^[A-Za-z0-9._-]+$/.test(objectName);
}
function isSyncableRecord(key: string, value: unknown, userId: string) {
  return isSyncableKey(key) &&
    !isInlineWallpaperValue(key, value) &&
    isWallpaperPathOwnedByUser(key, value, userId);
}
function scopedSyncStorageKey(base: string, userId: string) {
  return `${base}:account:${encodeURIComponent(userId)}`;
}
function readScopedSyncValue<T>(base: string, userId: string, fallback: T): T {
  const scopedKey = scopedSyncStorageKey(base, userId);
  try {
    const scoped = localStorage.getItem(scopedKey);
    if (scoped !== null) return JSON.parse(scoped) as T;

    // One-time compatibility claim for the old unscoped browser queue/meta.
    // This preserves the existing user's pending work without sharing it with
    // any later account that signs into the same browser profile.
    const legacy = localStorage.getItem(base);
    if (legacy !== null) {
      const parsed = JSON.parse(legacy) as T;
      localStorage.setItem(scopedKey, JSON.stringify(parsed));
      localStorage.removeItem(base);
      return parsed;
    }
  } catch {}
  return fallback;
}
function writeScopedSyncValue<T>(base: string, userId: string, value: T) {
  try {
    localStorage.setItem(scopedSyncStorageKey(base, userId), JSON.stringify(value));
  } catch {}
}
function readQueue(userId: string): QueueItem[] {
  try {
    const raw = readScopedSyncValue<LegacyQueue>(QUEUE_KEY, userId, []);
    if (!Array.isArray(raw)) return [];
    const meta = readMeta(userId);
    const legacyMeta = readLegacyMeta(userId);
    return raw.flatMap((item) => {
      if (typeof item === "string") {
        const timestamp = meta[item] ?? legacyMeta[item];
        if (!timestamp) return [];
        let value: unknown;
        try { value = JSON.parse(localStorage.getItem(item) ?? "null"); } catch { value = null; }
        return isSyncableRecord(item, value, userId)
          ? [{ key: item, value, updatedAt: timestamp, ownerUserId: userId }]
          : [];
      }
      if (!item?.key || !item?.updatedAt) return [];
      if (item.ownerUserId && item.ownerUserId !== userId) return [];
      return isSyncableRecord(item.key, item.value, userId)
        ? [{ ...item, ownerUserId: userId }]
        : [];
    });
  } catch { return []; }
}
function writeQueue(items: QueueItem[], userId: string) {
  writeScopedSyncValue(
    QUEUE_KEY,
    userId,
    items
      .filter((item) => isSyncableRecord(item.key, item.value, userId) && (!item.ownerUserId || item.ownerUserId === userId))
      .map((item) => ({ ...item, ownerUserId: userId })),
  );
}
function queueItem(item: QueueItem, userId: string) {
  if (!isSyncableRecord(item.key, item.value, userId) || !item.updatedAt) return;
  const next = readQueue(userId).filter((queued) => queued.key !== item.key);
  next.push({ ...item, ownerUserId: userId });
  writeQueue(next, userId);
}
function getQueued(key: string, userId: string) {
  return readQueue(userId).find((item) => item.key === key);
}
function unqueueIfMutation(key: string, updatedAt: string, userId: string) {
  writeQueue(
    readQueue(userId).filter((item) => !(item.key === key && item.updatedAt === updatedAt)),
    userId,
  );
}
function readMeta(userId: string): SyncMeta {
  return readScopedSyncValue<SyncMeta>(META_KEY, userId, {});
}
function readLegacyMeta(userId: string): SyncMeta {
  return readScopedSyncValue<SyncMeta>(LEGACY_META_KEY, userId, {});
}
function writeMeta(meta: SyncMeta, userId: string) {
  writeScopedSyncValue(META_KEY, userId, meta);
}
function markVersion(key: string, timestamp: string, userId: string) {
  const meta = readMeta(userId);
  meta[key] = timestamp;
  writeMeta(meta, userId);
}
function readConflicts(userId: string): SyncConflict[] {
  const raw = readScopedSyncValue<SyncConflict[]>(CONFLICTS_KEY, userId, []);
  return Array.isArray(raw) ? raw.filter((item) => item?.id && item?.key) : [];
}
function writeConflicts(items: SyncConflict[], userId: string) {
  writeScopedSyncValue(CONFLICTS_KEY, userId, items.slice(-20));
}
function conflictForKey(key: string, userId: string): SyncConflict | undefined {
  return readConflicts(userId).find((item) => item.key === key);
}

function readDomainRecord(key: string): DomainRecord | null {
  try {
    const storageKey = key.startsWith(DOMAIN_PREFIX) ? key : `${DOMAIN_PREFIX}${key.slice(PACE_PREFIX.length)}`;
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const record = JSON.parse(raw) as DomainRecord;
    return record?.version === 1 && typeof record.updatedAt === "string" ? record : null;
  } catch { return null; }
}

function mergeRecoveredValues(legacy: unknown, current: unknown): unknown {
  if (current == null) return legacy;
  if (legacy == null) return current;
  if (Array.isArray(current) && Array.isArray(legacy)) {
    const currentIds = new Set(current.map((item) => item && typeof item === "object" ? String((item as Record<string, unknown>).id ?? "") : "").filter(Boolean));
    const output = [...current];
    for (const item of legacy) {
      const id = item && typeof item === "object" ? String((item as Record<string, unknown>).id ?? "") : "";
      if (id ? !currentIds.has(id) : !output.some((existing) => serialize(existing) === serialize(item))) {
        output.push(item);
        if (id) currentIds.add(id);
      }
    }
    return output;
  }
  if (typeof current === "object" && !Array.isArray(current) && typeof legacy === "object" && !Array.isArray(legacy)) {
    const output: Record<string, unknown> = { ...(current as Record<string, unknown>) };
    for (const [key, legacyValue] of Object.entries(legacy as Record<string, unknown>)) {
      output[key] = key in output ? mergeRecoveredValues(legacyValue, output[key]) : legacyValue;
    }
    return output;
  }
  return current;
}

function isEmptyRecoveredValue(value: unknown): boolean {
  if (value == null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}
function serialize(value: unknown): string | undefined {
  try {
    const seen = new WeakSet<object>();
    const normalize = (input: unknown): unknown => {
      if (input === null || typeof input !== "object") return input;
      if (seen.has(input)) throw new TypeError("circular sync value");
      seen.add(input);
      try {
        if (Array.isArray(input)) return input.map(normalize);
        const object = input as Record<string, unknown>;
        if (
          object.version === 1 &&
          typeof object.updatedAt === "string" &&
          typeof object.mutationId === "string" &&
          "value" in object
        ) {
          return normalize(object.value);
        }
        return Object.fromEntries(
          Object.keys(object).sort().map((key) => [key, normalize(object[key])]),
        );
      } finally {
        seen.delete(input);
      }
    };
    return JSON.stringify(normalize(value));
  } catch {
    return undefined;
  }
}
function unwrapNutritionValue(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const candidate = value as Record<string, unknown>;
  if (candidate.version === 1 && typeof candidate.updatedAt === "string" && typeof candidate.mutationId === "string" && "value" in candidate) return candidate.value;
  return value;
}

function mergeNutritionRemoteValue(incomingValue: unknown) {
  // user_state stores the complete daily projection, not a patch. Treat each
  // monotonic remote write as authoritative so explicit item deletions converge.
  return sanitizeNutritionItems(unwrapNutritionValue(incomingValue));
}

/**
 * Hydration is a per-day map of totals. During a two-device conflict, preserve
 * independent days and let this device's pending day total win on collisions.
 * A decrement is stored as a lower total (including zero), so it remains an
 * intentional local value rather than being silently replaced by the remote one.
 */
function mergeWaterValues(
  remoteValue: unknown,
  localValue: unknown,
  preferLocal = true,
): Record<string, unknown> {
  const remote = remoteValue && typeof remoteValue === "object" && !Array.isArray(remoteValue)
    ? remoteValue as Record<string, unknown>
    : {};
  const local = localValue && typeof localValue === "object" && !Array.isArray(localValue)
    ? localValue as Record<string, unknown>
    : {};
  return preferLocal ? { ...remote, ...local } : { ...local, ...remote };
}


export function useCloudSyncEngineInternal() {
  const { user, session } = useAuth();
  const [status, setStatus] = useState<SyncStatus>("idle");
  const [conflicts, setConflicts] = useState<SyncConflict[]>([]);
  const running = useRef<Record<string, boolean>>({});
  const keyWrites = useRef<Record<string, Promise<void>>>({});
  const lastRemoteValues = useRef<Record<string, string>>({});

  const rememberRemote = (key: string, value: unknown, userId: string) => {
    const encoded = serialize(value);
    if (encoded !== undefined) lastRemoteValues.current[userId + ":" + key] = encoded;
  };
  const applyRemoteAndRemember = (key: string, value: unknown, updatedAt: string) => {
    const safeValue = key === "pace.nutrition.items" ? mergeNutritionRemoteValue(value) : value;
    if (user) rememberRemote(key, safeValue, user.id);
    applyRemoteWrite(key, safeValue, updatedAt);
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!user) {
      setConflicts([]);
      setStatus("idle");
      return;
    }
    setConflicts(readConflicts(user.id));
    setStatus("idle");
    let cancelled = false;
    // A browser-local consent snapshot can be stale when the user withdraws
    // sync on another device. Do not start any sync work until this account's
    // latest server-side legal_consent option has been confirmed.
    let consentConfirmed = false;
    let consentCheckInFlight: Promise<void> | null = null;
    const allowed = () => consentConfirmed && (() => {
      try { return isLegalCategoryAllowed("sync_cloud"); } catch { return false; }
    })();

    const recordConflict = (key: string, localValue: unknown, remoteValue: unknown, remoteUpdatedAt: string) => {
      const currentConflicts = readConflicts(user.id);
      if (serialize(localValue) === serialize(remoteValue)) {
        const remaining = currentConflicts.filter((item) => item.key !== key);
        if (remaining.length !== currentConflicts.length) {
          writeConflicts(remaining, user.id);
          setConflicts(remaining);
        }
        return;
      }
      const existing = conflictForKey(key, user.id);
      if (existing && serialize(existing.remoteValue) === serialize(remoteValue) && serialize(existing.localValue) === serialize(localValue)) return;
      const next: SyncConflict = { id: `${key}:${Date.now()}`, key, localValue, remoteValue, remoteUpdatedAt, detectedAt: new Date().toISOString() };
      const all = [...currentConflicts.filter((item) => item.key !== key), next];
      writeConflicts(all, user.id);
      setConflicts(all);
    };

    const pruneEquivalentConflicts = () => {
      const currentConflicts = readConflicts(user.id);
      const remaining = currentConflicts.filter((item) => serialize(item.localValue) !== serialize(item.remoteValue));
      if (remaining.length !== currentConflicts.length) {
        writeConflicts(remaining, user.id);
        setConflicts(remaining);
      }
      return remaining;
    };

    const writeItem = async (item: QueueItem): Promise<boolean> => {
      if (conflictForKey(item.key, user.id)) return false;

      // Let the monotonic RPC be the single write authority. Avoid a pre-write
      // SELECT on every queued mutation; if the server rejects the write because
      // a newer row exists, fetch that row once to reconcile the client.
      const result = await supabase.rpc("upsert_user_state_cas", {
        p_user_id: user.id,
        p_key: item.key,
        p_value: item.value as Json,
        // Compare-and-swap against the exact server version this device last
        // observed. Null means insert-only; it must never overwrite an unseen row.
        p_expected_updated_at: readMeta(user.id)[item.key] ?? null,
        p_updated_by: DEVICE_ID,
      });
      if (result?.error) {
        console.error("[Pace sync] user_state RPC rejected a write", {
          key: item.key,
          code: result.error.code,
          message: result.error.message,
        });
        throw result.error;
      }
      const responseData: unknown = result?.data;
      const payload: ServerWriteResult | null =
        typeof responseData === "boolean"
          ? { accepted: responseData, updated_at: item.updatedAt }
          : responseData && typeof responseData === "object"
            ? (responseData as ServerWriteResult)
            : null;
      if (
        !payload ||
        typeof payload.accepted !== "boolean" ||
        typeof payload.updated_at !== "string" ||
        payload.updated_at.length === 0
      ) {
        throw new Error("invalid cloud sync write response");
      }
      if (!payload.accepted) {
        const { data, error } = await supabase.from("user_state").select("key,value,updated_at,updated_by").eq("user_id", user.id).eq("key", item.key).limit(1);
        if (error) throw error;
        const row = data?.[0] as SyncRow | undefined;
        if (!row) throw new Error("cloud sync row disappeared");
        // A retry may arrive after the server committed but before the client
        // received the response. Treat an identical remote value as success.
        markVersion(row.key, row.updated_at, user.id);
        if (serialize(row.value) === serialize(item.value)) return true;
        // Preserve a genuinely different local mutation and expose a conflict.
        recordConflict(row.key, item.value, row.value, row.updated_at);
        return false;
      }
      markVersion(item.key, payload.updated_at, user.id);
      localStorage.setItem("pace.__last_sync_at", payload.updated_at);
      return true;
    };

    const pushItem = async (item: QueueItem) => {
      if (cancelled || !allowed() || !isSyncableRecord(item.key, item.value, user.id) || !navigator.onLine) return;
      const writeKey = `${user.id}:${item.key}`;
      const previous = keyWrites.current[writeKey] ?? Promise.resolve();
      const current = previous.then(async () => {
        if (cancelled || !allowed() || !navigator.onLine) return;
        const latest = getQueued(item.key, user.id);
        if (!latest || latest.updatedAt !== item.updatedAt) return;
        setStatus("syncing");
        let accepted = false;
        try {
          accepted = await writeItem(latest);
        } catch (error) {
          console.error("[Pace sync] queued write failed", {
            key: latest.key,
            message: error instanceof Error ? error.message : "unknown error",
          });
          throw new Error("cloud write failed");
        }
        if (cancelled) return;
        if (accepted) {
          localStorage.setItem("pace.__last_sync_at", readMeta(user.id)[latest.key] ?? latest.updatedAt);
          // Remove only the exact mutation the server acknowledged.
          unqueueIfMutation(latest.key, latest.updatedAt, user.id);
          setStatus("ok");
        } else {
          // Rejected writes remain durable in the outbox until conflict resolution.
          setStatus("error");
        }
      });
      keyWrites.current[writeKey] = current.catch(() => undefined);
      try { await current; } catch { if (!cancelled) setStatus(navigator.onLine ? "error" : "offline"); }
    };

    const flushQueue = async () => {
      if (cancelled || !allowed() || !navigator.onLine || running.current[user.id]) return;
      const queue = readQueue(user.id);
      if (!queue.length) return;
      running.current[user.id] = true;
      try { await Promise.all(queue.map((item) => pushItem(item))); } finally { running.current[user.id] = false; }
    };

    const pull = async () => {
      if (cancelled || !allowed() || !navigator.onLine || running.current[user.id]) return;
      try {
        // A full user_state snapshot can contain large Nutrition/Health JSON.
        // Bootstrap once per account, then fetch only recent changes. The cursor
        // is the maximum server updated_at returned; a two-minute overlap catches
        // writes racing the previous pull without relying on the device clock.
        const pullCursorKey = `pace.__cloud_sync_last_pull_v2:${user.id}`;
        const previousPullAt = localStorage.getItem(pullCursorKey);
        let request = supabase.from("user_state")
          .select("key,value,updated_at,updated_by")
          .eq("user_id", user.id)
          // Filter device-local state in PostgREST before JSONB values cross
          // the network; checking only after download still incurs egress.
          .not("key", "in", DEVICE_LOCAL_PULL_FILTER);
        for (const prefix of ALL_DEVICE_LOCAL_SYNC_PREFIXES) {
          const legacyPrefix = `lt.${prefix.slice(PACE_PREFIX.length)}`;
          request = request.not("key", "match", keyPrefixRegex(prefix));
          request = request.not("key", "match", keyPrefixRegex(legacyPrefix));
        }
        const previousPullTime = previousPullAt ? Date.parse(previousPullAt) : Number.NaN;
        if (Number.isFinite(previousPullTime)) {
          request = request.gt("updated_at", new Date(previousPullTime - 120_000).toISOString());
        }
        const { data, error } = await request;
        if (cancelled) return;
        if (error) {
          console.error("[Pace sync] user_state pull failed", {
            code: error.code,
            message: error.message,
          });
          setStatus("error");
          return;
        }
        if (!data) {
          console.error("[Pace sync] user_state pull returned no data");
          setStatus("error");
          return;
        }
        const queue = new Set(readQueue(user.id).map((item) => item.key));
        const meta = readMeta(user.id);
        const rememberServerVersion = (key: string, version: string | null) => {
          if (version) meta[key] = version;
          else delete meta[key];
        };
        const grouped = new Map<string, { canonical?: SyncRow; legacy?: SyncRow }>();
        for (const raw of data) {
          const row = raw as unknown as SyncRow;
          const key = row.key.startsWith("lt.") ? `${PACE_PREFIX}${row.key.slice(3)}` : row.key;
          if (!isSyncableRecord(key, row.value, user.id)) continue;
          const bucket = grouped.get(key) ?? {};
          if (row.key.startsWith("lt.")) bucket.legacy = row;
          else bucket.canonical = row;
          grouped.set(key, bucket);
        }
        let newest = "";
        for (const [key, bucket] of grouped) {
          const canonical = bucket.canonical;
          const legacy = bucket.legacy;
          // Each user_state row is a complete snapshot. Select the newest row;
          // union-merging an older legacy array can resurrect explicitly deleted items.
          const sourceRow = !canonical ? legacy : !legacy ? canonical
            : Date.parse(legacy.updated_at) > Date.parse(canonical.updated_at) ? legacy : canonical;
          if (!sourceRow) continue;
          const remoteValue = sourceRow.value;
          const sourceTime = Date.parse(sourceRow.updated_at);
          if (!Number.isFinite(sourceTime)) continue;
          const updatedAt = sourceRow.updated_at;
          const expectedServerVersion = canonical?.updated_at ?? null;
          const localDomain = readDomainRecord(key);
          let localStoredValue: unknown;
          try {
            const rawLocalValue = localStorage.getItem(key);
            if (rawLocalValue !== null) localStoredValue = JSON.parse(rawLocalValue);
          } catch {}
          // A custom wallpaper kept locally because Storage upload failed is a
          // device-local override. Do not replace it with an older cloud pointer
          // during the periodic pull; a successful migration or an explicit
          // preset/custom replacement will make the next local write syncable.
          const localWallpaperOverride = isInlineWallpaperValue(key, localStoredValue) ||
            Boolean(localDomain && isInlineWallpaperValue(key, localDomain.value));
          if (localWallpaperOverride) {
            rememberServerVersion(key, expectedServerVersion);
            newest = newest && Date.parse(newest) > sourceTime ? newest : updatedAt;
            continue;
          }
          const localIsEmpty = localDomain ? isEmptyRecoveredValue(localDomain.value) : true;
          const localTime = Date.parse(meta[key] ?? "1970-01-01T00:00:00.000Z");
          const queued = getQueued(key, user.id);
          if (queued) {
            if (serialize(queued.value) === serialize(remoteValue)) {
              const currentConflicts = readConflicts(user.id);
              const remainingConflicts = currentConflicts.filter((item) => item.key !== key);
              if (remainingConflicts.length !== currentConflicts.length) {
                writeConflicts(remainingConflicts, user.id);
                setConflicts(remainingConflicts);
              }
              unqueueIfMutation(key, queued.updatedAt, user.id);
              rememberServerVersion(key, expectedServerVersion);
              newest = newest && Date.parse(newest) > sourceTime ? newest : updatedAt;
              continue;
            }
            rememberServerVersion(key, expectedServerVersion);
            if (key === "pace.water") {
              // Water is a daily-total map, not an indivisible scalar snapshot.
              // Merge both devices' dates and re-queue the merged snapshot so a
              // stale pull cannot erase a newly added/subtracted volume.
              const localMutationTime = Date.parse(queued.updatedAt);
              const preferLocal = Number.isFinite(localMutationTime) && localMutationTime > sourceTime;
              const mergedWater = mergeWaterValues(remoteValue, queued.value, preferLocal);
              if (serialize(mergedWater) === serialize(remoteValue)) {
                unqueueIfMutation(key, queued.updatedAt, user.id);
              } else {
                const mergedAt = new Date(Math.max(Date.now(), sourceTime + 1)).toISOString();
                applyRemoteAndRemember(key, mergedWater, mergedAt);
                queueItem({
                  key,
                  value: mergedWater,
                  updatedAt: mergedAt,
                  mutationId: typeof crypto !== "undefined" && crypto.randomUUID
                    ? crypto.randomUUID()
                    : `${mergedAt}-water-merge`,
                }, user.id);
              }
              newest = newest && Date.parse(newest) > sourceTime ? newest : updatedAt;
              continue;
            }
            recordConflict(key, queued.value, remoteValue, updatedAt);
            continue;
          }
          const localDomainTime = localDomain ? Date.parse(localDomain.updatedAt) : Number.NaN;
          // Compare the actual persisted local mutation timestamp with the
          // canonical cloud snapshot. meta[key] is only the last acknowledged
          // cloud version; it must not decide whether a newer local edit wins.
          if (localDomain && !localIsEmpty && Number.isFinite(localDomainTime) && localDomainTime > sourceTime) {
            queueItem({
              key,
              value: localDomain.value,
              updatedAt: localDomain.updatedAt,
              mutationId: localDomain.mutationId,
            }, user.id);
            rememberServerVersion(key, expectedServerVersion);
            newest = newest && Date.parse(newest) > localDomainTime ? newest : localDomain.updatedAt;
            continue;
          }
          if (sourceTime <= localTime && !localIsEmpty) continue;
          applyRemoteAndRemember(key, remoteValue, updatedAt);
          rememberServerVersion(key, expectedServerVersion);
          newest = newest && Date.parse(newest) > sourceTime ? newest : updatedAt;
          if (legacy && canonical && sourceRow === legacy) {
            // Promote only if the canonical row is still the exact version
            // observed above. A concurrent device write must win the CAS.
            try {
              const { data: recoveryData, error: recoveryError } = await supabase.rpc("upsert_user_state_cas", {
                p_user_id: user.id,
                p_key: key,
                p_value: remoteValue as never,
                p_expected_updated_at: canonical.updated_at,
                p_updated_by: "state_recovery_v6",
              });
              if (recoveryError) throw recoveryError;
              const recovery = recoveryData && typeof recoveryData === "object"
                ? recoveryData as ServerWriteResult
                : null;
              if (recovery?.accepted && typeof recovery.updated_at === "string") {
                rememberServerVersion(key, recovery.updated_at);
                newest = recovery.updated_at;
              } else {
                const { data: latestRow, error: latestError } = await supabase
                  .from("user_state")
                  .select("key,value,updated_at,updated_by")
                  .eq("user_id", user.id)
                  .eq("key", key)
                  .maybeSingle();
                if (latestError) throw latestError;
                const latest = latestRow as SyncRow | null;
                if (latest) {
                  rememberServerVersion(key, latest.updated_at);
                  if (serialize(latest.value) !== serialize(remoteValue)) {
                    recordConflict(key, remoteValue, latest.value, latest.updated_at);
                  }
                  newest = latest.updated_at;
                }
              }
            } catch (error) {
              console.warn("[Pace sync] legacy state promotion deferred", {
                key,
                message: error instanceof Error ? error.message : "unknown error",
              });
            }
          }
        }
        // Incremental pulls contain only rows newer than the cursor. Local-state
        // recovery must therefore run only during the first complete account pull;
        // otherwise an older, already-synced row would look absent and be overwritten
        // by stale local values on every 60-second reconciliation.
        if (!Number.isFinite(previousPullTime)) {
          // Bootstrap pre-existing local domain state that has no cloud row yet.
          try {
            for (const storageKey of Object.keys(localStorage)) {
              if (!storageKey.startsWith(DOMAIN_PREFIX)) continue;
              const domain = storageKey.slice(DOMAIN_PREFIX.length);
              if (!domain || domain.startsWith("__")) continue;
              const key = PACE_PREFIX + domain;
              if (APPEARANCE_SYNC_KEY_FAMILIES.some((family) => family.localKey === key)) continue;
              if (!isSyncableKey(key) || grouped.has(key)) continue;
              const localDomain = readDomainRecord(key);
              if (!localDomain || isEmptyRecoveredValue(localDomain.value)) continue;
              queueItem({
                key,
                value: localDomain.value,
                updatedAt: localDomain.updatedAt,
                mutationId: localDomain.mutationId,
              }, user.id);
              newest = newest && Date.parse(newest) > Date.parse(localDomain.updatedAt) ? newest : localDomain.updatedAt;
            }
          } catch {}
  
          // Recover pre-existing local app state written by useLocalState (raw
          // pace.* keys). A key is bootstrapped only when no cloud/legacy row
          // exists, so this cannot overwrite an existing server snapshot.
          try {
            for (const key of Object.keys(localStorage)) {
              if (!key.startsWith(PACE_PREFIX) || key.startsWith(INTERNAL_PREFIX) || key.startsWith(DOMAIN_PREFIX)) continue;
              if (APPEARANCE_SYNC_KEY_FAMILIES.some((family) => family.localKey === key)) continue;
              if (!isSyncableKey(key) || grouped.has(key) || getQueued(key, user.id) || readDomainRecord(key)) continue;
              let value: unknown;
              try { value = JSON.parse(localStorage.getItem(key) ?? "null"); } catch { continue; }
              if (isEmptyRecoveredValue(value)) continue;
              const updatedAt = new Date().toISOString();
              const mutationId = `local-bootstrap-${updatedAt}-${key}`;
              queueItem({ key, value, updatedAt, mutationId }, user.id);
              newest = newest && Date.parse(newest) > Date.parse(updatedAt) ? newest : updatedAt;
            }
          } catch {}
  
        }

        // Appearance preferences may predate cloud sync or this browser origin.
        // Query only their small key set (not the full user_state payload) and seed
        // local values only when no canonical or legacy server row exists.
        const appearanceBootstrapMarker =
          `${APPEARANCE_BOOTSTRAP_KEY}:${encodeURIComponent(user.id)}`;
        if (localStorage.getItem(appearanceBootstrapMarker) !== "done") {
          const appearanceRemoteKeys = APPEARANCE_SYNC_KEY_FAMILIES.flatMap(
            (family) => family.remoteKeys,
          );
          const { data: appearanceRows, error: appearanceError } = await supabase
            .from("user_state")
            .select("key")
            .eq("user_id", user.id)
            .in("key", appearanceRemoteKeys);
          if (appearanceError) throw appearanceError;

          const existingAppearanceKeys = new Set(
            (appearanceRows ?? []).map((row) => row.key),
          );
          const queuedAppearanceKeys = new Set(
            readQueue(user.id).map((item) => item.key),
          );
          const seededAppearanceKeys = new Set<string>();

          for (const family of APPEARANCE_SYNC_KEY_FAMILIES) {
            if (family.remoteKeys.some((key) => existingAppearanceKeys.has(key))) continue;
            if (queuedAppearanceKeys.has(family.localKey)) continue;
            const raw = localStorage.getItem(family.localKey);
            if (raw === null) continue;

            let value: unknown;
            try {
              value = JSON.parse(raw);
            } catch {
              value = raw;
            }
            // In particular, custom wallpapers with inline bytes or another
            // device's Storage path are never promoted to cloud user_state.
            if (!isSyncableRecord(family.localKey, value, user.id)) continue;

            const updatedAt = new Date().toISOString();
            const mutationId = typeof crypto !== "undefined" && crypto.randomUUID
              ? crypto.randomUUID()
              : `appearance-bootstrap-${updatedAt}-${family.localKey}`;
            queueItem(
              { key: family.localKey, value, updatedAt, mutationId },
              user.id,
            );
            seededAppearanceKeys.add(family.localKey);
          }

          if (seededAppearanceKeys.size > 0) {
            await flushQueue();
          }
          const remainingQueueKeys = new Set(
            readQueue(user.id).map((item) => item.key),
          );
          if (![...seededAppearanceKeys].some((key) => remainingQueueKeys.has(key))) {
            localStorage.setItem(appearanceBootstrapMarker, "done");
          }
        }

        writeMeta(meta, user.id);
        const newestServerTimestamp = (data as unknown as SyncRow[]).reduce<string | null>((latest, row) => {
          const candidate = row.updated_at;
          if (!candidate || !Number.isFinite(Date.parse(candidate))) return latest;
          return !latest || Date.parse(candidate) > Date.parse(latest) ? candidate : latest;
        }, null);
        if (newestServerTimestamp) {
          localStorage.setItem(pullCursorKey, newestServerTimestamp);
        } else if (!Number.isFinite(previousPullTime)) {
          localStorage.setItem(pullCursorKey, "1970-01-01T00:00:00.000Z");
        }
        if (newest) localStorage.setItem("pace.__last_sync_at", newest);
        if (newest) setStatus("ok");
      } catch (error) {
        console.error("[Pace sync] user_state pull threw", {
          message: error instanceof Error ? error.message : "unknown error",
        });
        if (!cancelled) setStatus(navigator.onLine ? "error" : "offline");
      }
    };

    let syncInFlight: Promise<void> | null = null;
    let syncRequested = false;
    const syncNow = async () => {
      if (!allowed()) return;
      if (syncInFlight) {
        // Coalesce Realtime bursts but never lose the last remote-change signal.
        syncRequested = true;
        await syncInFlight;
        return;
      }
      const run = async () => {
        do {
          syncRequested = false;
          pruneEquivalentConflicts();
          if (!navigator.onLine) { setStatus("offline"); return; }
          await flushQueue();
          await pull();
          await flushQueue();
          pruneEquivalentConflicts();
        } while (syncRequested && !cancelled && allowed() && navigator.onLine);
      };
      syncInFlight = run();
      try {
        await syncInFlight;
      } finally {
        syncInFlight = null;
        // A Realtime signal can arrive after the run's final loop condition but
        // before this cleanup. Drain that last request instead of losing it.
        if (syncRequested && !cancelled && allowed() && navigator.onLine) {
          void syncNow().catch((error) => {
            console.error("[Pace sync] deferred sync retry failed", {
              message: error instanceof Error ? error.message : "unknown error",
            });
          });
        }
      }
    };

    // Private low-payload Broadcast is the primary remote-change signal.
    // The trigger sends only the key and server timestamp; the JSONB value is
    // pulled through the account-scoped query with device-local filters applied.
    // The channel is not subscribed at all while functional cloud-sync consent
    // is disabled, and is torn down immediately when consent is withdrawn.
    let realtimeChannel: ReturnType<typeof supabase.channel> | null = null;
    let realtimeGeneration = 0;
    let realtimeConnecting = false;

    const stopRealtime = () => {
      realtimeGeneration++;
      realtimeConnecting = false;
      const previous = realtimeChannel;
      realtimeChannel = null;
      if (previous) void supabase.removeChannel(previous);
    };

    const startRealtime = () => {
      if (
        cancelled ||
        !session?.access_token ||
        !allowed() ||
        !navigator.onLine ||
        realtimeChannel ||
        realtimeConnecting
      ) {
        return;
      }

      const generation = ++realtimeGeneration;
      realtimeConnecting = true;
      void supabase.realtime.setAuth(session.access_token).then(() => {
        if (generation !== realtimeGeneration) return;
        realtimeConnecting = false;
        if (
          cancelled ||
          !allowed() ||
          !navigator.onLine ||
          realtimeChannel
        ) {
          return;
        }

        const topic = `pace-user-state:${user.id}`;
        const channel = createPrivateRealtimeChannel(topic);
        realtimeChannel = channel;
        channel
          .on("broadcast", { event: "user_state_changed" }, (message) => {
            if (cancelled || !allowed() || !navigator.onLine) return;
            const payload = message.payload as { key?: unknown } | undefined;
            if (typeof payload?.key !== "string" || !isSyncableKey(payload.key)) return;
            void syncNow();
          })
          .subscribe((state, error) => {
            if (
              cancelled ||
              generation !== realtimeGeneration ||
              realtimeChannel !== channel
            ) {
              return;
            }
            if (state === "SUBSCRIBED") {
              console.info("[Pace sync] private user_state Broadcast subscribed", { topic });
              void syncNow();
              return;
            }
            if (state === "CHANNEL_ERROR" || state === "TIMED_OUT" || state === "CLOSED") {
              console.error("[Pace sync] private Broadcast channel unavailable", {
                topic,
                state,
                message: error instanceof Error ? error.message : undefined,
              });
              realtimeChannel = null;
              void supabase.removeChannel(channel);
              if (!cancelled) setStatus("error");
              // The filtered 60-second pull remains the recovery path. Online,
              // visibility and periodic events will retry the private channel.
            }
          });
      }).catch((error) => {
        if (generation !== realtimeGeneration) return;
        realtimeConnecting = false;
        console.error("[Pace sync] failed to authorize private Realtime channel", {
          message: error instanceof Error ? error.message : "unknown error",
        });
        if (!cancelled) setStatus("error");
        // The filtered 60-second pull remains the recovery path.
      });
    };

    const reconcileConsentFromServer = async () => {
      if (cancelled || !session?.access_token || !navigator.onLine) return;
      if (consentCheckInFlight) {
        await consentCheckInFlight;
        return;
      }

      const check = (async () => {
        try {
          const { data, error } = await supabase
            .from("legal_consent")
            .select("opts")
            .eq("user_id", user.id)
            .order("updated_at", { ascending: false })
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(1)
            .maybeSingle();

          if (cancelled) return;
          const { data: authState } = await supabase.auth.getSession();
          if (cancelled || authState.session?.user.id !== user.id) return;
          if (error) throw error;

          const remoteOptions = data?.opts && typeof data.opts === "object" && !Array.isArray(data.opts)
            ? data.opts as Record<string, unknown>
            : {};
          const serverAllowsSync = remoteOptions.sync_cloud === true;
          consentConfirmed = true;

          // Only reconcile the functional sync switch. Granular Health,
          // Finance, AI and marketing consent remain untouched on this device.
          const localOptions = readLocalLegalConsent()?.opts ?? DEFAULT_LEGAL_OPTS;
          if (localOptions.sync_cloud !== serverAllowsSync) {
            writeLocalLegalConsent({
              ...DEFAULT_LEGAL_OPTS,
              ...localOptions,
              sync_cloud: serverAllowsSync,
            });
          }

          if (serverAllowsSync) {
            startRealtime();
            void syncNow();
          } else {
            stopRealtime();
            setStatus("idle");
          }
        } catch (error) {
          // A failed consent check must not keep an old local opt-in active.
          consentConfirmed = false;
          stopRealtime();
          if (!cancelled) setStatus(navigator.onLine ? "error" : "offline");
          console.warn("[Pace sync] server consent reconciliation failed", {
            message: error instanceof Error ? error.message : "unknown error",
          });
        }
      })();

      consentCheckInFlight = check;
      try {
        await check;
      } finally {
        if (consentCheckInFlight === check) consentCheckInFlight = null;
      }
    };

    const offLocal = onLocalWrite((key, value, updatedAt, mutationId) => {
      if (!isSyncableRecord(key, value, user.id) || !updatedAt) return;
      const encoded = serialize(value);
      const memoryKey = user.id + ':' + key;
      if (encoded !== undefined && lastRemoteValues.current[memoryKey] === encoded) { delete lastRemoteValues.current[memoryKey]; return; }
      delete lastRemoteValues.current[memoryKey];
      queueItem({ key, value, updatedAt, mutationId }, user.id);
      if (allowed()) void pushItem({ key, value, updatedAt, mutationId });
    });

    const onOnline = () => {
      void reconcileConsentFromServer();
    };
    const onOffline = () => {
      stopRealtime();
      setStatus("offline");
    };

    // postgres_changes remains disabled because its filters cannot exclude
    // device-local prefixes before payload delivery. The private Broadcast
    // above sends only key/timestamp metadata; this filtered pull is the
    // bounded recovery path when Broadcast is unavailable or missed.
    const reconcileTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        // Poll the server option even when local consent is false: the user may
        // have opted back in on another device.
        void reconcileConsentFromServer();
      }
    }, 60_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void reconcileConsentFromServer();
      }
    };
    const onPageShow = () => {
      void reconcileConsentFromServer();
    };
    const onLegalChanged = () => {
      if (allowed()) {
        startRealtime();
        void syncNow();
      } else {
        stopRealtime();
        setStatus("idle");
      }
      // A local settings change should be checked against the persisted option,
      // not treated as an authority over the server's consent record.
      void reconcileConsentFromServer();
    };
    const onConflictResolved = () => { void syncNow(); };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pace.legal.changed", onLegalChanged);
    window.addEventListener("pace.sync.conflict.resolved", onConflictResolved);
    pruneEquivalentConflicts();
    void reconcileConsentFromServer();
    return () => {
      cancelled = true;
      offLocal();
      stopRealtime();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.clearInterval(reconcileTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pace.legal.changed", onLegalChanged);
      window.removeEventListener("pace.sync.conflict.resolved", onConflictResolved);
    };
  }, [user, session?.access_token]);

  const resolveConflict = useCallback(async (conflictId: string, choice: "local" | "remote" | "merge") => {
    const userId = user?.id; if (!userId) return; const conflict = readConflicts(userId).find((item) => item.id === conflictId); if (!conflict) return;
    const merged = choice === "merge"
      ? conflict.key === "pace.water"
        ? mergeWaterValues(conflict.remoteValue, conflict.localValue)
        : mergeRecoveredValues(conflict.remoteValue, conflict.localValue)
      : choice === "local" ? conflict.localValue : conflict.remoteValue;
    if (choice === "remote") { applyRemoteWrite(conflict.key, conflict.remoteValue, conflict.remoteUpdatedAt); unqueueIfMutation(conflict.key, getQueued(conflict.key, userId)?.updatedAt ?? "", userId); markVersion(conflict.key, conflict.remoteUpdatedAt, userId); }
    else { const updatedAt = new Date().toISOString(); applyRemoteWrite(conflict.key, merged, updatedAt); queueItem({ key: conflict.key, value: merged, updatedAt, mutationId: typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : updatedAt }, userId); }
    const remaining = readConflicts(userId).filter((item) => item.id !== conflictId); writeConflicts(remaining, userId); setConflicts(remaining); window.dispatchEvent(new Event("pace.sync.conflict.resolved"));
  }, [user?.id]);

  return { status, queuedCount: user ? readQueue(user.id).length : 0, conflicts, resolveConflict };
}

type SyncContextValue = {
  status: SyncStatus;
  queuedCount: number;
  conflicts: SyncConflict[];
  resolveConflict: (conflictId: string, choice: "local" | "remote" | "merge") => Promise<void>;
};
const SyncStatusContext = createContext<SyncContextValue>({
  status: "idle",
  queuedCount: 0,
  conflicts: [],
  resolveConflict: async () => {},
});
export function CloudSyncProvider({ children }: { children: ReactNode }) {
  const value = useCloudSyncEngineInternal();
  return <SyncStatusContext.Provider value={value}>{children}</SyncStatusContext.Provider>;
}
export function useCloudSyncStatus(): SyncContextValue { return useContext(SyncStatusContext); }