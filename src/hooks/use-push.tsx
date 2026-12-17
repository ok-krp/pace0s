import { useCallback, useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useAuth } from "@/hooks/use-auth";
import { getOneSignalConfig } from "@/lib/push.functions";
import { registerPushSubscription, unregisterPushSubscription } from "@/lib/push-subscriptions.functions";
import { isLegalCategoryAllowed } from "@/lib/legal";

let initPromise: Promise<void> | null = null;
let activeOneSignalExternalId: string | null = null;

async function initOneSignal(appId: string) {
  if (typeof window === "undefined") return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const mod = await import("react-onesignal");
    await mod.default.init({
      appId,
      allowLocalhostAsSecureOrigin: true,
      serviceWorkerParam: { scope: "/onesignal/" },
      serviceWorkerPath: "onesignal/OneSignalSDKWorker.js",
    });
  })().catch((error) => {
    initPromise = null;
    throw error;
  });
  return initPromise;
}

function readPermission(): NotificationPermission | "default" | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export function usePush() {
  const { user } = useAuth();
  const fetchConfig = useServerFn(getOneSignalConfig);
  const saveSubscription = useServerFn(registerPushSubscription);
  const removeSubscription = useServerFn(unregisterPushSubscription);
  const [ready, setReady] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "default" | "unsupported">(readPermission);
  const [error, setError] = useState<string | null>(null);
  const [consentAllowed, setConsentAllowed] = useState(() => isLegalCategoryAllowed("notifications"));

  useEffect(() => {
    const refresh = () => setConsentAllowed(isLegalCategoryAllowed("notifications"));
    window.addEventListener("pace.legal.changed", refresh);
    return () => window.removeEventListener("pace.legal.changed", refresh);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!consentAllowed) {
      setReady(false);
      setSubscribed(false);
      setError("Consentement notifications requis.");
      return;
    }
    let permStatus: PermissionStatus | null = null;
    let cancelled = false;
    const refresh = () => setPermission(readPermission());
    (async () => {
      try {
        if (navigator.permissions?.query) {
          permStatus = await navigator.permissions.query({ name: "notifications" as PermissionName });
          if (cancelled) return;
          refresh();
          permStatus.addEventListener("change", refresh);
        }
      } catch { /* ignore */ }
    })();
    const onVisible = () => refresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      permStatus?.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [consentAllowed]);

  useEffect(() => {
    let cancelled = false;
    let subscriptionListener: (() => void) | null = null;

    if (typeof window === "undefined") return;
    if (!user?.id || !consentAllowed) {
      setReady(false);
      setSubscribed(false);
      if (activeOneSignalExternalId) {
        void import("react-onesignal")
          .then(async ({ default: OneSignal }) => {
            if (activeOneSignalExternalId) await OneSignal.logout();
            activeOneSignalExternalId = null;
          })
          .catch((e) => console.warn("OneSignal logout failed", e));
      }
      return () => { cancelled = true; };
    }

    (async () => {
      try {
        setError(null);
        const cfg = await fetchConfig();
        if (!cfg.appId) { setError("Notifications non configurées"); return; }
        await initOneSignal(cfg.appId);
        if (cancelled) return;
        const OneSignal = (await import("react-onesignal")).default;

        // Web SDK v16 targets scheduled reminders by external_id. Registering
        // only the device subscription is not enough: the user must be logged
        // into the same external_id used by the server's include_aliases call.
        if (OneSignal.User.externalId !== user.id) {
          await OneSignal.login(user.id);
        }
        activeOneSignalExternalId = user.id;
        if (cancelled) return;

        setReady(true);
        setSubscribed(OneSignal.User.PushSubscription.optedIn ?? false);
        setPermission(readPermission());

        const registerCurrentSubscription = async () => {
          if (cancelled || OneSignal.User.externalId !== user.id) return;
          const subscriptionId = OneSignal.User.PushSubscription.id;
          const optedIn = OneSignal.User.PushSubscription.optedIn ?? false;
          setSubscribed(optedIn);
          if (subscriptionId && optedIn) {
            try {
              await saveSubscription({ data: { subscriptionId, platform: "web" } });
            } catch (e) {
              console.error("Push subscription registration failed", e);
              if (!cancelled) setError("Impossible d'enregistrer cet appareil pour les notifications.");
            }
          }
        };

        const onSubscriptionChange = () => { void registerCurrentSubscription(); };
        subscriptionListener = onSubscriptionChange;
        OneSignal.User.PushSubscription.addEventListener("change", onSubscriptionChange);
        await registerCurrentSubscription();
      } catch (e) {
        console.error("OneSignal init failed", e);
        if (!cancelled) setError("Initialisation des notifications impossible.");
      }
    })();

    return () => {
      cancelled = true;
      if (subscriptionListener) {
        void import("react-onesignal").then(({ default: OneSignal }) => {
          OneSignal.User.PushSubscription.removeEventListener("change", subscriptionListener!);
        }).catch(() => {});
      }
    };
  }, [consentAllowed, fetchConfig, saveSubscription, user?.id]);

  const enable = useCallback(async () => {
    if (!isLegalCategoryAllowed("notifications")) {
      throw new Error("Activez d'abord le consentement Notifications dans la fenêtre confidentialité.");
    }
    const OneSignal = (await import("react-onesignal")).default;
    if (user?.id && OneSignal.User.externalId !== user.id) {
      await OneSignal.login(user.id);
      activeOneSignalExternalId = user.id;
    }
    try { await OneSignal.Notifications.requestPermission(); } catch (e) { console.error("requestPermission failed", e); }
    const perm = readPermission();
    setPermission(perm);
    if (perm === "granted") {
      await OneSignal.User.PushSubscription.optIn();
      setSubscribed(true);
      const subscriptionId = OneSignal.User.PushSubscription.id;
      if (subscriptionId) await saveSubscription({ data: { subscriptionId, platform: "web" } });
    } else {
      throw new Error(
        perm === "denied"
          ? "Notifications bloquées dans le navigateur. Autorisez-les via l'icône à gauche de l'URL puis réessayez."
          : "Permission refusée.",
      );
    }
  }, [saveSubscription, user?.id]);

  const disable = useCallback(async () => {
    const OneSignal = (await import("react-onesignal")).default;
    const subscriptionId = OneSignal.User.PushSubscription.id;
    await OneSignal.User.PushSubscription.optOut();
    if (subscriptionId) await removeSubscription({ data: { subscriptionId } });
    setSubscribed(false);
  }, [removeSubscription]);

  return { ready, subscribed, permission, error, enable, disable };
}
