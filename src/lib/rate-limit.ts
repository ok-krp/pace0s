/**
 * Limiteur en mémoire par fenêtre glissante.
 * Best-effort uniquement : chaque instance serverless a son propre compteur.
 */
type Bucket = number[];
const MAX_BUCKETS = 10_000;
const buckets = new Map<string, Bucket>();
let lastSweep = 0;

export function rateLimit(key: string, limit: number, windowMs: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  if (now - lastSweep > 60_000) {
    lastSweep = now;
    for (const [bucketKey, hits] of buckets) {
      if (!hits.length || now - hits[hits.length - 1] > 10 * 60_000) buckets.delete(bucketKey);
    }
  }
  if (!buckets.has(key) && buckets.size >= MAX_BUCKETS) {
    // Avoid unbounded memory growth from attacker-controlled client identifiers.
    for (const [bucketKey, entries] of buckets) {
      if (!entries.length || now - entries[entries.length - 1] > 10 * 60_000) buckets.delete(bucketKey);
    }
    if (buckets.size >= MAX_BUCKETS) return { ok: false, retryAfterSec: Math.max(1, Math.ceil(windowMs / 1000)) };
  }
  const hits = (buckets.get(key) ?? []).filter((time) => now - time < windowMs);
  if (hits.length >= limit) {
    buckets.set(key, hits);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - hits[0])) / 1000)) };
  }
  hits.push(now);
  buckets.set(key, hits);
  return { ok: true, retryAfterSec: 0 };
}

export function clientIp(request: Request): string {
  return request.headers.get("x-real-ip")?.trim()
    || request.headers.get("cf-connecting-ip")?.trim()
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
}
