// Supabase client shared by the browser and SSR runtime.
import { createClient } from "@supabase/supabase-js";
import type { PaceDatabase } from "./pace-database";

function createSupabaseClient() {
  // Select a complete configuration pair. Never combine a URL from one
  // environment source with a key from another project.
  const viteUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
  const viteKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
  const serverUrl = typeof process !== "undefined" ? process.env.SUPABASE_URL?.trim() : undefined;
  const serverKey = typeof process !== "undefined" ? process.env.SUPABASE_PUBLISHABLE_KEY?.trim() : undefined;
  const hasViteConfig = Boolean(viteUrl || viteKey);
  const hasServerConfig = Boolean(serverUrl || serverKey);
  const config = hasViteConfig
    ? { url: viteUrl, key: viteKey, source: "VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY" }
    : { url: serverUrl, key: serverKey, source: "SUPABASE_URL + SUPABASE_PUBLISHABLE_KEY" };

  if (!config.url || !config.key) {
    const message = hasViteConfig && hasServerConfig
      ? "Incomplete Supabase configuration: configure both variables in one source. URL and key from different sources are never mixed."
      : `Missing or incomplete Supabase configuration. Set both ${config.source} variables.`;
    console.error(`[Supabase] ${message}`);
    throw new Error(message);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(config.url);
  } catch {
    throw new Error("[Supabase] SUPABASE_URL must be a valid absolute URL.");
  }
  const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLocalHost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  if (parsedUrl.protocol !== "https:" && !isLocalHost) {
    throw new Error("[Supabase] SUPABASE_URL must use HTTPS outside localhost.");
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error("[Supabase] SUPABASE_URL must not contain credentials, query parameters, or a fragment.");
  }

  return createClient<PaceDatabase>(parsedUrl.toString().replace(/\/$/, ""), config.key, {
    auth: {
      storage: typeof window !== "undefined" ? localStorage : undefined,
      persistSession: true,
      autoRefreshToken: true,
      // OAuth redirects return a short-lived, single-use code instead of
      // placing access/refresh tokens directly in the URL fragment.
      flowType: "pkce",
      detectSessionInUrl: true,
    },
  });
}

let _supabase: ReturnType<typeof createSupabaseClient> | undefined;

export const supabase = new Proxy({} as ReturnType<typeof createSupabaseClient>, {
  get(_, prop, receiver) {
    if (!_supabase) _supabase = createSupabaseClient();
    return Reflect.get(_supabase, prop, receiver);
  },
});

// Pace's Supabase project rejects public Realtime channels. Keep that
// invariant in one place so a future subscriber cannot silently omit it.
type RealtimeChannelOptions = NonNullable<Parameters<typeof supabase.channel>[1]>;
export function createPrivateRealtimeChannel(
  topic: string,
  options: Partial<RealtimeChannelOptions> = {},
) {
  return supabase.channel(topic, {
    ...options,
    config: { ...options.config, private: true },
  });
}
