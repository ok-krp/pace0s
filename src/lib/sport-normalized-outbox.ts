export type SportNormalizedOperation =
  | { id: string; kind: "save_program"; program: unknown; baseSnapshot: unknown | null; createdAt: string }
  | { id: string; kind: "delete_program"; programId: string; createdAt: string }
  | { id: string; kind: "save_exercise"; exercise: unknown; baseSnapshot: unknown | null; createdAt: string }
  | { id: string; kind: "delete_exercise"; exerciseId: string; createdAt: string }
  | { id: string; kind: "save_workout_session"; session: unknown; availableExercises: unknown[]; createdAt: string };

function storageKey(userId: string) {
  return `pace.__sport_normalized_outbox:${encodeURIComponent(userId)}`;
}

function isOperation(value: unknown): value is SportNormalizedOperation {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.createdAt !== "string") return false;
  if (item.kind === "save_program") return !!item.program && typeof item.program === "object" && ("baseSnapshot" in item);
  if (item.kind === "delete_program") return typeof item.programId === "string";
  if (item.kind === "save_exercise") return !!item.exercise && typeof item.exercise === "object" && ("baseSnapshot" in item);
  if (item.kind === "delete_exercise") return typeof item.exerciseId === "string";
  if (item.kind === "save_workout_session") return !!item.session && typeof item.session === "object" && Array.isArray(item.availableExercises);
  return false;
}

export function readSportNormalizedOutbox(userId: string): SportNormalizedOperation[] {
  if (typeof window === "undefined" || !userId) return [];
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isOperation) : [];
  } catch {
    return [];
  }
}

export function writeSportNormalizedOutbox(userId: string, operations: SportNormalizedOperation[]): void {
  if (typeof window === "undefined" || !userId) return;
  const key = storageKey(userId);
  try {
    if (operations.length) window.localStorage.setItem(key, JSON.stringify(operations));
    else window.localStorage.removeItem(key);
  } catch (error) {
    throw new Error("Impossible de conserver la file Sport hors ligne sur cet appareil.");
  }
}

export function enqueueSportNormalizedOperation(userId: string, operation: SportNormalizedOperation): void {
  if (typeof window === "undefined" || !userId) throw new Error("Compte utilisateur indisponible.");
  const queue = readSportNormalizedOutbox(userId);
  if (!queue.some((item) => item.id === operation.id)) {
    writeSportNormalizedOutbox(userId, [...queue, operation]);
  }
}

export function removeSportNormalizedOperation(userId: string, operationId: string): void {
  if (typeof window === "undefined" || !userId) return;
  const queue = readSportNormalizedOutbox(userId);
  writeSportNormalizedOutbox(userId, queue.filter((item) => item.id !== operationId));
}
