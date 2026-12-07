import { createFileRoute } from "@tanstack/react-router";
import { clientIp, rateLimit } from "@/lib/rate-limit";

const MAX_BODY_BYTES = 12_000;
const json = (body: unknown, status: number, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

// Redact credentials and common token shapes before untrusted reports reach logs.
const redact = (value: string) => value
  .replace(/\bBearer\s+[-A-Za-z0-9._~+/]+=*/gi, "Bearer [REDACTED]")
  .replace(/\b(?:sb_secret_|sk_live_|sk_test_|AIza)[A-Za-z0-9_-]+/g, "[REDACTED]")
  .replace(/\b(password|secret|token|api[_-]?key|authorization)(\s*[:=]\s*)["']?[^\s,;"']+/gi, "$1$2[REDACTED]");

// Neutralise control characters without a control-character regular expression.
const stripControlCharacters = (value: string) =>
  Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029
      ? " "
      : character;
  }).join("");

const clean = (value: unknown, max: number) =>
  typeof value === "string" ? redact(stripControlCharacters(value).slice(0, max)) : undefined;

function safePath(value: unknown): string | undefined {
  const cleaned = clean(value, 1200);
  if (!cleaned) return undefined;
  try {
    const url = new URL(cleaned);
    // Never log query strings or fragments (OAuth codes, tokens, reset links, etc.).
    return `${url.origin}${url.pathname}`;
  } catch {
    return cleaned.split(/[?#]/, 1)[0].slice(0, 1000);
  }
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true; // Native clients may omit Origin.
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Payload too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export const Route = createFileRoute("/api/error-report")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!sameOrigin(request)) return json({ error: "Forbidden" }, 403);
        const limited = rateLimit(`error-report:${clientIp(request)}`, 10, 60_000);
        if (!limited.ok) return json({ error: "Too many requests" }, 429, { "retry-after": String(limited.retryAfterSec) });
        try {
          const body = await readBoundedJson(request, MAX_BODY_BYTES);
          if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid error report" }, 400);
          const data = body as Record<string, unknown>;
          const report = {
            timestamp: new Date().toISOString(),
            context: clean(data.context, 120) ?? "unknown",
            name: clean(data.name, 120) ?? "UnknownError",
            message: clean(data.message, 1000) ?? "Unknown error",
            stack: clean(data.stack, 5000),
            url: safePath(data.url),
            pathname: clean(data.pathname, 300),
            visualTheme: clean(data.visualTheme, 30),
            userAgent: clean(data.userAgent, 500),
            details: clean(data.details, 1000),
          };
          console.error("[PaceErrorReport]", JSON.stringify(report));
          return json({ ok: true }, 200);
        } catch (error) {
          if (error instanceof Error && error.message === "Payload too large") return json({ error: "Payload too large" }, 413);
          return json({ error: "Invalid error report" }, 400);
        }
      },
    },
  },
});
