// Supabase client shared by the browser and SSR runtime.
import { createClient } from "@supabase/supabase-js";
import type { PaceDatabase } from "./pace-database";

function createSupabaseClient() {
  // Browser-safe Supabase configuration: publishable keys are intended for public clients.
  // Require deployment-specific values. A stale fallback could silently connect a new deployment to a retired Supabase project.
  const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const SUPABASE_PUBLISHABLE_KEY =
    import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;

  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    const missing = [
      ...(!SUPABASE_URL ? ["SUPABASE_URL"] : []),
      ...(!SUPABASE_PUBLISHABLE_KEY ? ["SUPABASE_PUBLISHABLE_KEY"] : []),
    ];
    const message = `Missing Supabase environment variable(s): ${missing.join(", ")}. Configure them in the deployment environment.`;
    console.error(`[Supabase] ${message}`);
    throw new Error(message);
  }

  return createClient<PaceDatabase>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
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
