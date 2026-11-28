import { useEffect, useState, useCallback, useRef } from "react";

const OLD_PREFIX = "lt.";
const NEW_PREFIX = "pace.";
const MIGRATION_FLAG = "pace.__migrated_lt";
const WATER_RECOVERY_FLAG = "pace.__water_recovery_v3";

function migrateLegacyKeys() {
  if (typeof window === "undefined") return;
  try {
    const legacyKeys = Object.keys(localStorage).filter((key) => key.startsWith(OLD_PREFIX));
    for (const oldKey of legacyKeys) {
      const newKey = NEW_PREFIX + oldKey.slice(OLD_PREFIX.length);
      const value = localStorage.getItem(oldKey);
      if (value === null) continue;
      const current = localStorage.getItem(newKey);
      if (current === null) { try { localStorage.setItem(newKey, value); } catch { continue; } continue; }
      try {
        const legacyValue: unknown = JSON.parse(value);
        const currentValue: unknown = JSON.parse(current);
        const legacyIsObject = legacyValue && typeof legacyValue === "object" && !Array.isArray(legacyValue);
        const currentIsObject = currentValue && typeof currentValue === "object" && !Array.isArray(currentValue);
        if (legacyIsObject && currentIsObject) {
          const legacyEntries = Object.entries(legacyValue as Record<string, unknown>);
          const currentEntries = Object.entries(currentValue as Record<string, unknown>);
          if (legacyEntries.length > 0 && currentEntries.length === 0) localStorage.setItem(newKey, JSON.stringify(legacyValue));
          else if (legacyEntries.length > 0) localStorage.setItem(newKey, JSON.stringify({ ...(legacyValue as Record<string, unknown>), ...(currentValue as Record<string, unknown>) }));
        } else if ((Array.isArray(currentValue) && currentValue.length === 0) || currentValue == null || current === "") localStorage.setItem(newKey, value);
      } catch {}
    }
    localStorage.setItem(MIGRATION_FLAG, "1");
  } catch {}
}

function recoverLegacyWaterKeys() {
  if (typeof window === "undefined") return;
  try {
    const targetKey = "pace.water";
    let target: Record<string, number> = {};
    try { const raw = localStorage.getItem(targetKey); if (raw) target = JSON.parse(raw); } catch {}
    const candidates = ["lt.water", "lt.water_consumed", "lt.hydration", "pace.water_consumed", "pace.hydration"];
    for (const key of candidates) {
      let candidate: unknown; try { candidate = JSON.parse(localStorage.getItem(key) ?? "null"); } catch { continue; }
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      for (const [day, value] of Object.entries(candidate as Record<string, unknown>)) {
        const n = typeof value === "number" ? value : Number(value);
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(n) && n >= 0 && target[day] == null) target[day] = n;
      }
    }
    localStorage.setItem(targetKey, JSON.stringify(target));
    localStorage.setItem(WATER_RECOVERY_FLAG, "1");
  } catch {}
}

recoverLegacyWaterKeys();
migrateLegacyKeys();

const LOCAL_WRITE_EVENT = "pace.local.write";
const REMOTE_WRITE_EVENT = "pace.remote.write";
const DOMAIN_WRITE_EVENT = "pace.domain.write";

type StoredOverloadRow = { id?: string; date?: string; weight?: number; reps?: number; sets?: number; source?: string };
type StoredOverload = Record<string, StoredOverloadRow[]>;
type StoredExercise = { id: string; defaultWeight?: number; defaultReps?: number; defaultSets?: number; [key: string]: unknown };
type StoredProgramItem = { exerciseId: string; weight?: number; reps: number; sets: number; [key: string]: unknown };
type StoredProgram = { id: string; items: StoredProgramItem[]; [key: string]: unknown };
type DomainRecord = { version: 1; updatedAt: string; mutationId: string; value: unknown };
type LocalWriteDetail = { key: string; value: unknown; updatedAt: string; mutationId: string };

/** Read JSON-backed preferences while remaining compatible with legacy raw strings. */
function normalizeDarkPreference(value: unknown): "1" | "0" | null {
  if (value === true || value === 1 || value === "1" || value === "true") return "1";
  if (value === false || value === 0 || value === "0" || value === "false") return "0";
  return null;
}

/** Read JSON-backed preferences while remaining compatible with legacy raw strings. */
export function readLocalPreference<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { value = raw; }
    if (key === "pace.dark") {
      const normalized = normalizeDarkPreference(value);
      if (normalized !== null) {
        return (typeof fallback === "boolean" ? normalized === "1" : normalized) as T;
      }
    }
    return value as T;
  } catch {
    return fallback;
  }
}

/** Persist a small account preference and immediately enqueue it for cloud sync. */
export function persistLocalPreference<T>(key: string, value: T): void {
  if (typeof window === "undefined") return;
  try {
    const serialized = JSON.stringify(value);
    if (localStorage.getItem(key) === serialized) return;
    localStorage.setItem(key, serialized);
    const updatedAt = new Date().toISOString();
    const mutationId = typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `${updatedAt}-${Math.random()}`;
    window.dispatchEvent(new CustomEvent<LocalWriteDetail>(LOCAL_WRITE_EVENT, {
      detail: { key, value, updatedAt, mutationId },
    }));
  } catch (error) {
    console.warn("[storage] preference persistence failed", key, error);
  }
}

function syncLatestOverloadRowsToTraining(value: unknown) {
  if (typeof window === "undefined" || !value || typeof value !== "object" || Array.isArray(value)) return;
  try {
    const overload = value as StoredOverload;
    const rawExercises = localStorage.getItem("pace.sport.exercises");
    const rawPrograms = localStorage.getItem("pace.sport.programs");
    if (!rawExercises && !rawPrograms) return;
    const exercises = rawExercises ? JSON.parse(rawExercises) as StoredExercise[] : [];
    const programs = rawPrograms ? JSON.parse(rawPrograms) as StoredProgram[] : [];
    let exercisesChanged = false;
    let programsChanged = false;
    for (const [exerciseId, rows] of Object.entries(overload)) {
      if (!Array.isArray(rows)) continue;
      const latest = rows.filter((row) => row?.source === "manual" && Number.isFinite(Date.parse(row.date ?? ""))).reduce<StoredOverloadRow | null>((current, row) => {
        if (!current) return row;
        return Date.parse(row.date ?? "") > Date.parse(current.date ?? "") ? row : current;
      }, null);
      if (!latest) continue;
      const weight = Number(latest.weight ?? 0), reps = Number(latest.reps ?? 0), sets = Number(latest.sets ?? 0);
      if (![weight, reps, sets].every(Number.isFinite)) continue;
      for (let i = 0; i < exercises.length; i++) {
        if (exercises[i].id !== exerciseId) continue;
        if (exercises[i].defaultWeight === weight && exercises[i].defaultReps === reps && exercises[i].defaultSets === sets) continue;
        exercises[i] = { ...exercises[i], defaultWeight: weight, defaultReps: reps, defaultSets: sets }; exercisesChanged = true;
      }
      for (let i = 0; i < programs.length; i++) {
        const program = programs[i]; let itemsChanged = false;
        const items = program.items.map((item) => {
          if (item.exerciseId !== exerciseId) return item;
          if (item.weight === weight && item.reps === reps && item.sets === sets) return item;
          itemsChanged = true; return { ...item, weight, reps, sets };
        });
        if (itemsChanged) { programs[i] = { ...program, items }; programsChanged = true; }
      }
    }
    if (exercisesChanged) {
      const next = JSON.stringify(exercises); localStorage.setItem("pace.sport.exercises", next);
      window.dispatchEvent(new CustomEvent(REMOTE_WRITE_EVENT, { detail: { key: "pace.sport.exercises", value: exercises } }));
    }
    if (programsChanged) {
      const next = JSON.stringify(programs); localStorage.setItem("pace.sport.programs", next);
      window.dispatchEvent(new CustomEvent(REMOTE_WRITE_EVENT, { detail: { key: "pace.sport.programs", value: programs } }));
    }
  } catch {}
}

function applyRemoteDomainRecord(domain: string, value: unknown, updatedAt: string) {
  if (typeof window === "undefined" || !domain || !updatedAt) return;
  try {
    const key = `pace.domain.${domain}`;
    const existingRaw = localStorage.getItem(key);
    if (existingRaw) {
      try {
        const existing = JSON.parse(existingRaw) as Partial<DomainRecord>;
        if (existing.version === 1 && typeof existing.updatedAt === "string" && Date.parse(existing.updatedAt) > Date.parse(updatedAt)) return;
      } catch {}
    }
    const record: DomainRecord = { version: 1, updatedAt, mutationId: `remote-${updatedAt}`, value };
    localStorage.setItem(key, JSON.stringify(record));
    window.dispatchEvent(new CustomEvent(DOMAIN_WRITE_EVENT, { detail: { domain, record } }));
  } catch {}
}

function hasCompatibleTopLevelShape<T>(parsed: unknown, initial: T): parsed is T {
  if (Array.isArray(initial)) return Array.isArray(parsed);
  if (initial !== null && typeof initial === "object") return !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
  return typeof parsed === typeof initial;
}

export function useLocalState<T>(key: string, initial: T): [T, (v: T | ((p: T) => T)) => void] {
  const [value, setValue] = useState<T>(initial);
  const [loaded, setLoaded] = useState(false);
  const valueRef = useRef<T>(initial);
  const hydratedRef = useRef(false);
  const pendingRemoteValueRef = useRef<unknown>(undefined);
  const hasPendingRemoteValueRef = useRef(false);
  useEffect(() => { hydratedRef.current = false; hasPendingRemoteValueRef.current = false; pendingRemoteValueRef.current = undefined; }, [key]);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (hasCompatibleTopLevelShape(parsed, initial)) {
          valueRef.current = parsed as T;
          setValue(parsed as T);
        }
      }
    } catch {}
    setLoaded(true);
  }, [key]);
  useEffect(() => { valueRef.current = value; }, [value]);
  useEffect(() => {
    if (!loaded) return;
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      // Complete the initial local/remote hydration without persisting it.
      // Mark hydration complete even when the first state came from Realtime
      // so the next manual change is never swallowed.
      if (hasPendingRemoteValueRef.current && Object.is(pendingRemoteValueRef.current, value)) {
        hasPendingRemoteValueRef.current = false;
        pendingRemoteValueRef.current = undefined;
      }
      return;
    }
    if (hasPendingRemoteValueRef.current) {
      const isRemoteEcho = Object.is(pendingRemoteValueRef.current, value);
      hasPendingRemoteValueRef.current = false;
      pendingRemoteValueRef.current = undefined;
      if (isRemoteEcho) return;
    }
    try {
      const serialized = JSON.stringify(value); const previous = localStorage.getItem(key); if (previous === serialized) return;
      localStorage.setItem(key, serialized);
      if (key === "pace.sport.overload") syncLatestOverloadRowsToTraining(value);
      const updatedAt = new Date().toISOString(); const mutationId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${updatedAt}-${Math.random()}`;
      window.dispatchEvent(new CustomEvent<LocalWriteDetail>(LOCAL_WRITE_EVENT, { detail: { key, value, updatedAt, mutationId } }));
    } catch {}
  }, [key, value, loaded]);
  useEffect(() => {
    const onRemote = (e: Event) => {
      const detail = (e as CustomEvent<{ key: string; value: unknown }>).detail;
      if (!detail || detail.key !== key) return;
      const next = detail.value;
      if (!hasCompatibleTopLevelShape(next, initial) || Object.is(valueRef.current, next)) return;
      hasPendingRemoteValueRef.current = true;
      pendingRemoteValueRef.current = next;
      valueRef.current = next as T;
      setValue(next as T);
    };
    window.addEventListener(REMOTE_WRITE_EVENT, onRemote);
    return () => window.removeEventListener(REMOTE_WRITE_EVENT, onRemote);
  }, [key]);
  const set = useCallback((next: T | ((p: T) => T)) => {
    const resolved = typeof next === "function" ? (next as (p: T) => T)(valueRef.current) : next;
    // A user mutation arriving before the remote-state effect runs is local
    // intent and must be persisted, not mistaken for a Realtime echo.
    hasPendingRemoteValueRef.current = false;
    pendingRemoteValueRef.current = undefined;
    valueRef.current = resolved;
    // Persist every local mutation synchronously at the setter boundary.
    // The follow-up React effect remains a safety net, but now observes the
    // exact value already stored and does not emit a duplicate cloud mutation.
    if (typeof window !== "undefined") {
      try {
        const serialized = JSON.stringify(resolved);
        const previous = localStorage.getItem(key);
        if (previous !== serialized) {
          localStorage.setItem(key, serialized);
          if (key === "pace.sport.overload") syncLatestOverloadRowsToTraining(resolved);
          const updatedAt = new Date().toISOString();
          const mutationId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${updatedAt}-${Math.random()}`;
          window.dispatchEvent(new CustomEvent<LocalWriteDetail>(LOCAL_WRITE_EVENT, { detail: { key, value: resolved, updatedAt, mutationId } }));
        }
      } catch {}
    }
    setValue(resolved);
  }, [key]);
  return [value, set];
}

function canonicalDomainFromRemoteKey(key: string): string | null {
  if (!key.startsWith("pace.domain.")) return null;
  let domain = key.slice("pace.domain.".length);
  while (domain.startsWith("domain.")) domain = domain.slice("domain.".length);
  return domain || null;
}

export function applyRemoteWrite(key: string, value: unknown, updatedAt?: string) {
  const safeValue = value;
  const canonicalDomain = canonicalDomainFromRemoteKey(key);
  const storageKey = canonicalDomain ? `pace.domain.${canonicalDomain}` : key;
  try { localStorage.setItem(storageKey, JSON.stringify(safeValue)); } catch {}
  if (updatedAt) {
    if (canonicalDomain) applyRemoteDomainRecord(canonicalDomain, safeValue, updatedAt);
    else if (key.startsWith(NEW_PREFIX)) {
      const domain = key.slice(NEW_PREFIX.length);
      if (domain && !domain.startsWith("domain.")) applyRemoteDomainRecord(domain, safeValue, updatedAt);
    } else if (key.startsWith("pace.") && !key.startsWith("pace.__")) {
      // Keep the domain-backed representation in lockstep with the raw key.
      // This is required for useDomainState to observe realtime user_state writes.
      const domain = key.slice("pace.".length);
      if (domain && !domain.startsWith("domain.")) applyRemoteDomainRecord(domain, safeValue, updatedAt);
    }
  }
  window.dispatchEvent(new CustomEvent(REMOTE_WRITE_EVENT, { detail: { key: canonicalDomain ? storageKey : key, value: safeValue, updatedAt } }));
}

export function onLocalWrite(handler: (key: string, value: unknown, updatedAt?: string, mutationId?: string) => void): () => void {
  const listener = (e: Event) => { const detail = (e as CustomEvent<LocalWriteDetail>).detail; if (detail) handler(detail.key, detail.value, detail.updatedAt, detail.mutationId); };
  window.addEventListener(LOCAL_WRITE_EVENT, listener); return () => window.removeEventListener(LOCAL_WRITE_EVENT, listener);
}

export const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
export function lastNDays(n: number): string[] { const out: string[] = []; const d = new Date(); for (let i = n - 1; i >= 0; i--) { const x = new Date(d); x.setDate(d.getDate() - i); out.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`); } return out; }
function parseLocalDate(iso: string) { const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso); if (!match) return new Date(iso); return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])); }
export function fmtDay(iso: string) { const d = parseLocalDate(iso); return d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" }); }