import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";
import { createPrivateRealtimeChannel, supabase } from "@/integrations/supabase/client";
import { isLegalCategoryAllowed } from "@/lib/legal";

const DEVICE_KEY = "pace.__sync_device_id";
const PROFILE_REMOTE_EVENT = "pace.profile.remote";

function getDeviceId() {
  if (typeof window === "undefined") return "server";
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const id = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    localStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch {
    return `${Date.now()}-${Math.random()}`;
  }
}

export type RemoteProfile = Record<string, unknown> & {
  user_id?: string;
  updated_at?: string;
  updated_by?: string | null;
};

export function useProfileRealtime() {
  const { user } = useAuth();

  useEffect(() => {
    if (!user) return;
    const deviceId = getDeviceId();
    let channel: ReturnType<typeof createPrivateRealtimeChannel> | null = null;
    let refreshInFlight = false;

    const refreshRemoteProfile = async () => {
      if (refreshInFlight || !isLegalCategoryAllowed("sync_cloud")) return;
      refreshInFlight = true;
      try {
        const { data: authData, error: authError } = await supabase.auth.getUser();
        if (authError || authData.user?.id !== user.id || !isLegalCategoryAllowed("sync_cloud")) return;
        const { data, error } = await supabase.from("profiles")
          .select("*")
          .eq("user_id", user.id)
          .maybeSingle();
        if (error) throw error;
        if (!data || !isLegalCategoryAllowed("sync_cloud")) return;
        const row = data as RemoteProfile;
        if (row.updated_by !== deviceId) {
          window.dispatchEvent(new CustomEvent(PROFILE_REMOTE_EVENT, { detail: row }));
        }
      } catch (error) {
        console.warn("[profile] remote reconciliation failed", error instanceof Error ? error.message : error);
      } finally {
        refreshInFlight = false;
      }
    };

    const stop = () => {
      const current = channel;
      channel = null;
      if (current) void supabase.removeChannel(current);
    };
    const connect = () => {
      if (channel || !isLegalCategoryAllowed("sync_cloud")) return;
      channel = createPrivateRealtimeChannel(`pace-user-state:${user.id}`)
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "profiles", filter: `user_id=eq.${user.id}` },
          (payload) => {
            const row = payload.new as RemoteProfile;
            if (row.updated_by === deviceId) return;
            window.dispatchEvent(new CustomEvent(PROFILE_REMOTE_EVENT, { detail: row }));
          },
        )
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "profiles", filter: `user_id=eq.${user.id}` },
          (payload) => {
            const row = payload.new as RemoteProfile;
            if (row.updated_by === deviceId) return;
            window.dispatchEvent(new CustomEvent(PROFILE_REMOTE_EVENT, { detail: row }));
          },
        );
      void channel.subscribe();
      void refreshRemoteProfile();
    };
    const onLegalChanged = () => {
      if (isLegalCategoryAllowed("sync_cloud")) connect();
      else stop();
    };

    connect();
    window.addEventListener("pace.legal.changed", onLegalChanged);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshRemoteProfile();
    };
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    const fallbackTimer = window.setInterval(onVisible, 60_000);
    return () => {
      window.removeEventListener("pace.legal.changed", onLegalChanged);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(fallbackTimer);
      stop();
    };
  }, [user]);
}

export { PROFILE_REMOTE_EVENT };
