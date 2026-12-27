import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { isLegalCategoryAllowed } from "@/lib/legal";
import { useLocalState } from "@/lib/storage";
import { MAX_WALLPAPER_IMAGE_BYTES, optimizeImageFile } from "@/lib/image-optimization";

/**
 * Wallpaper system — drives `--wallpaper` and adaptive `--glass-tint`
 * on <html>, so every glass surface inherits a subtle wash of the current
 * background (Apple Control Center behavior).
 */
export type WallpaperPreset = {
  id: string;
  label: string;
  /** CSS `background` value applied to `.pace-bg` via `--wallpaper` */
  css: string;
  cssDark?: string;
  /** rgb triplet for adaptive glass tint (light mode) */
  tint: string;
  tintDark?: string;
  /** subtle preview swatch */
  swatch: string;
};

export const WALLPAPERS: WallpaperPreset[] = [
  {
    id: "aurora",
    label: "Aurora",
    css: `
      radial-gradient(1200px 700px at -10% -10%, oklch(0.96 0.06 60 / 0.55), transparent 60%),
      radial-gradient(1000px 700px at 110% 10%, oklch(0.94 0.05 240 / 0.5), transparent 60%),
      radial-gradient(900px 800px at 50% 120%, oklch(0.95 0.04 200 / 0.4), transparent 60%),
      linear-gradient(135deg, oklch(0.985 0.012 60) 0%, oklch(0.99 0.005 247) 50%, oklch(0.97 0.02 240) 100%)`,
    cssDark: `
      radial-gradient(1200px 700px at -10% -10%, oklch(0.28 0.08 250 / 0.6), transparent 60%),
      radial-gradient(1000px 700px at 110% 10%, oklch(0.22 0.09 260 / 0.55), transparent 60%),
      radial-gradient(900px 800px at 50% 120%, oklch(0.2 0.06 240 / 0.5), transparent 60%),
      linear-gradient(135deg, oklch(0.13 0.02 260) 0%, oklch(0.14 0.03 255) 50%, oklch(0.16 0.05 245) 100%)`,
    tint: "255 255 255",
    tintDark: "22 26 40",
    swatch: "linear-gradient(135deg, #fef3c7, #dbeafe, #a5f3fc)",
  },
  {
    id: "ocean",
    label: "Océan",
    css: `
      radial-gradient(1200px 700px at 20% -10%, oklch(0.88 0.08 220 / 0.6), transparent 60%),
      radial-gradient(1000px 700px at 100% 40%, oklch(0.85 0.1 200 / 0.55), transparent 60%),
      linear-gradient(160deg, oklch(0.96 0.02 220) 0%, oklch(0.9 0.05 210) 100%)`,
    cssDark: `
      radial-gradient(1200px 700px at 20% -10%, oklch(0.32 0.12 220 / 0.7), transparent 60%),
      radial-gradient(1000px 700px at 100% 40%, oklch(0.26 0.1 200 / 0.6), transparent 60%),
      linear-gradient(160deg, oklch(0.11 0.03 220) 0%, oklch(0.14 0.06 210) 100%)`,
    tint: "220 234 245",
    tintDark: "18 32 48",
    swatch: "linear-gradient(135deg, #bae6fd, #7dd3fc, #0ea5e9)",
  },
  {
    id: "sunset",
    label: "Coucher",
    css: `
      radial-gradient(1000px 700px at -10% 10%, oklch(0.9 0.14 30 / 0.6), transparent 60%),
      radial-gradient(1000px 700px at 100% 100%, oklch(0.85 0.16 350 / 0.55), transparent 60%),
      linear-gradient(160deg, oklch(0.97 0.03 40) 0%, oklch(0.92 0.08 20) 100%)`,
    cssDark: `
      radial-gradient(1000px 700px at -10% 10%, oklch(0.35 0.16 30 / 0.7), transparent 60%),
      radial-gradient(1000px 700px at 100% 100%, oklch(0.3 0.16 350 / 0.6), transparent 60%),
      linear-gradient(160deg, oklch(0.14 0.04 20) 0%, oklch(0.16 0.06 350) 100%)`,
    tint: "252 232 220",
    tintDark: "40 22 32",
    swatch: "linear-gradient(135deg, #fed7aa, #fda4af, #f43f5e)",
  },
  {
    id: "forest",
    label: "Forêt",
    css: `
      radial-gradient(1200px 700px at 20% -10%, oklch(0.9 0.08 155 / 0.6), transparent 60%),
      radial-gradient(1000px 700px at 100% 60%, oklch(0.86 0.1 170 / 0.55), transparent 60%),
      linear-gradient(160deg, oklch(0.97 0.02 155) 0%, oklch(0.92 0.05 160) 100%)`,
    cssDark: `
      radial-gradient(1200px 700px at 20% -10%, oklch(0.32 0.1 155 / 0.7), transparent 60%),
      radial-gradient(1000px 700px at 100% 60%, oklch(0.26 0.09 170 / 0.6), transparent 60%),
      linear-gradient(160deg, oklch(0.12 0.03 155) 0%, oklch(0.14 0.05 165) 100%)`,
    tint: "224 240 224",
    tintDark: "18 34 26",
    swatch: "linear-gradient(135deg, #bbf7d0, #86efac, #059669)",
  },
  {
    id: "graphite",
    label: "Graphite",
    css: `
      radial-gradient(1200px 700px at 30% 0%, oklch(0.95 0.005 260 / 0.7), transparent 60%),
      linear-gradient(160deg, oklch(0.97 0.003 260) 0%, oklch(0.92 0.006 250) 100%)`,
    cssDark: `
      radial-gradient(1200px 700px at 30% 0%, oklch(0.22 0.01 260 / 0.7), transparent 60%),
      linear-gradient(160deg, oklch(0.1 0.005 260) 0%, oklch(0.13 0.008 255) 100%)`,
    tint: "244 244 246",
    tintDark: "20 22 26",
    swatch: "linear-gradient(135deg, #e5e7eb, #9ca3af, #374151)",
  },
  {
    id: "orchid",
    label: "Orchidée",
    css: `
      radial-gradient(1000px 700px at 10% 0%, oklch(0.9 0.1 300 / 0.6), transparent 60%),
      radial-gradient(1000px 700px at 90% 100%, oklch(0.88 0.12 280 / 0.55), transparent 60%),
      linear-gradient(160deg, oklch(0.97 0.03 290) 0%, oklch(0.93 0.06 295) 100%)`,
    cssDark: `
      radial-gradient(1000px 700px at 10% 0%, oklch(0.32 0.14 300 / 0.7), transparent 60%),
      radial-gradient(1000px 700px at 90% 100%, oklch(0.28 0.14 280 / 0.6), transparent 60%),
      linear-gradient(160deg, oklch(0.13 0.05 290) 0%, oklch(0.15 0.07 295) 100%)`,
    tint: "240 226 246",
    tintDark: "32 22 40",
    swatch: "linear-gradient(135deg, #f5d0fe, #d8b4fe, #a855f7)",
  },
];

type CustomWallpaper =
  | { kind: "custom"; dataUrl: string }
  | { kind: "custom"; storagePath: string };
type WallpaperChoice = { id: string } | CustomWallpaper;

const KEY = "pace.wallpaper";
const DEFAULT: WallpaperChoice = { id: "graphite" };

const wallpaperObjectUrls = new Map<string, Promise<string>>();
const legacyWallpaperMigrations = new Map<string, Promise<string>>();
let wallpaperRenderVersion = 0;
let wallpaperCachePurgeRevision = 0;

function isValidWallpaperStoragePath(path: string): boolean {
  const slash = path.indexOf("/");
  if (slash <= 0 || path.indexOf("/", slash + 1) !== -1) return false;
  const ownerId = path.slice(0, slash);
  const filename = path.slice(slash + 1);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId) &&
    /^[A-Za-z0-9._-]+\.(jpg|png|webp)$/i.test(filename);
}

function releaseWallpaperObjectUrl(path: string | undefined) {
  if (!path) return;
  const pending = wallpaperObjectUrls.get(path);
  if (!pending) return;
  wallpaperObjectUrls.delete(path);
  // Revocation also runs when the download is still in flight.
  void pending.then((url) => URL.revokeObjectURL(url)).catch(() => {});
}

async function uploadWallpaper(blob: Blob, userId: string): Promise<string> {
  const extension = blob.type === "image/png" ? "png" : blob.type === "image/webp" ? "webp" : "jpg";
  const path = `${userId}/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabase.storage.from("pace-wallpapers").upload(path, blob, {
    contentType: blob.type,
    cacheControl: "31536000",
    upsert: false,
  });
  if (error) throw error;
  return path;
}

/**
 * Remove the private Storage cache for a source account when its appearance
 * share is revoked or replaced. Keep unrelated local wallpapers untouched.
 */
export async function purgeWallpaperCacheForOwner(ownerId: string): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId)) {
    return;
  }

  const prefix = ownerId + "/";
  const pending: Promise<void>[] = [];
  for (const path of [...wallpaperObjectUrls.keys()]) {
    if (!path.startsWith(prefix)) continue;
    const request = wallpaperObjectUrls.get(path);
    wallpaperObjectUrls.delete(path);
    if (request) {
      pending.push(request.then((url) => URL.revokeObjectURL(url)).catch(() => {}));
    }
  }
  await Promise.all(pending);

  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const cache = await window.caches.open("pace-wallpaper-v1");
    const cachePathPrefix = encodeURIComponent(prefix);
    const marker = "/__pace-wallpaper-cache/";
    const keys = await cache.keys();
    await Promise.all(keys.map(async (request) => {
      try {
        const pathname = new URL(request.url).pathname;
        const markerIndex = pathname.indexOf(marker);
        if (markerIndex < 0) return;
        const encodedPath = pathname.slice(markerIndex + marker.length);
        if (encodedPath.startsWith(cachePathPrefix)) {
          await cache.delete(request);
        }
      } catch {
        // Ignore malformed/foreign cache entries; only remove verified owner paths.
      }
    }));
  } catch (error) {
    console.warn("[wallpaper] shared cache purge failed", error);
  }
}

/** Remove a single superseded shared wallpaper without evicting the new selection. */
export async function purgeWallpaperCacheForPath(path: string): Promise<void> {
  const slash = path.indexOf("/");
  const ownerId = slash > 0 ? path.slice(0, slash) : "";
  const filename = slash > 0 ? path.slice(slash + 1) : "";
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId) ||
    !/^[A-Za-z0-9._-]+\.(jpg|png|webp)$/i.test(filename)
  ) {
    return;
  }

  const pending = wallpaperObjectUrls.get(path);
  wallpaperObjectUrls.delete(path);
  if (pending) {
    try {
      URL.revokeObjectURL(await pending);
    } catch {}
  }

  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const cache = await window.caches.open("pace-wallpaper-v1");
    const request = new Request(
      window.location.origin + "/__pace-wallpaper-cache/" + encodeURIComponent(path),
    );
    await cache.delete(request);
  } catch (error) {
    console.warn("[wallpaper] superseded cache purge failed", error);
  }
}
/**
 * Reconcile the persistent browser cache after the server confirms the current
 * account appearance. Keep only the account's selected wallpaper and the
 * exact wallpaper selected by the currently followed account.
 */
export async function purgeInactiveWallpaperCaches(
  accountUserId: string | null,
  accountWallpaperPath: string | null,
  sharedOwnerId: string | null,
  sharedWallpaperPath: string | null,
): Promise<void> {
  const revision = ++wallpaperCachePurgeRevision;
  const allowedPaths = new Set<string>();
  if (
    accountUserId &&
    accountWallpaperPath &&
    isValidWallpaperStoragePath(accountWallpaperPath) &&
    accountWallpaperPath.startsWith(accountUserId + "/")
  ) {
    allowedPaths.add(accountWallpaperPath);
  }
  if (
    sharedOwnerId &&
    sharedWallpaperPath &&
    isValidWallpaperStoragePath(sharedWallpaperPath) &&
    sharedWallpaperPath.startsWith(sharedOwnerId + "/")
  ) {
    allowedPaths.add(sharedWallpaperPath);
  }

  const pending: Promise<void>[] = [];
  for (const [path, request] of [...wallpaperObjectUrls.entries()]) {
    if (allowedPaths.has(path) || wallpaperObjectUrls.get(path) !== request) continue;
    wallpaperObjectUrls.delete(path);
    pending.push(request.then((url) => {
      if (wallpaperObjectUrls.get(path) !== request) URL.revokeObjectURL(url);
    }).catch(() => {}));
  }
  await Promise.all(pending);
  if (revision !== wallpaperCachePurgeRevision) return;
  if (typeof window === "undefined" || !("caches" in window)) return;

  try {
    const cache = await window.caches.open("pace-wallpaper-v1");
    const marker = "/__pace-wallpaper-cache/";
    const keys = await cache.keys();
    await Promise.all(keys.map(async (request) => {
      if (revision !== wallpaperCachePurgeRevision) return;
      try {
        const url = new URL(request.url);
        if (url.origin !== window.location.origin) return;
        const markerIndex = url.pathname.indexOf(marker);
        if (markerIndex < 0) return;
        const encodedPath = url.pathname.slice(markerIndex + marker.length);
        let path = "";
        try {
          path = decodeURIComponent(encodedPath);
        } catch {
          path = "";
        }
        if (
          isValidWallpaperStoragePath(path) &&
          !allowedPaths.has(path) &&
          revision === wallpaperCachePurgeRevision
        ) {
          await cache.delete(request);
        }
      } catch {
        // Ignore foreign or malformed cache entries; only Pace marker paths are candidates.
      }
    }));
  } catch (error) {
    console.warn("[wallpaper] inactive shared cache purge failed", error);
  }
}

function getWallpaperObjectUrl(path: string): Promise<string> {
  const cached = wallpaperObjectUrls.get(path);
  if (cached) return cached;
  const cacheRevision = wallpaperCachePurgeRevision;
  let request: Promise<string>;
  request = (async () => {
    const cacheKey = new Request(`${window.location.origin}/__pace-wallpaper-cache/${encodeURIComponent(path)}`);
    let cache: Cache | null = null;
    try {
      if ("caches" in window) {
        cache = await window.caches.open("pace-wallpaper-v1");
        const cachedResponse = await cache.match(cacheKey);
        if (cachedResponse) return URL.createObjectURL(await cachedResponse.blob());
      }
    } catch {
      cache = null;
    }

    const { data, error } = await supabase.storage.from("pace-wallpapers").download(path);
    if (error || !data) throw error ?? new Error("Fond d'écran introuvable.");
    // A per-device browser cache prevents a multi-megabyte wallpaper download
    // on every navigation/reload. The account-scoped object path is immutable.
    if (cache && cacheRevision === wallpaperCachePurgeRevision) {
      try {
        await cache.put(cacheKey, new Response(data.slice(0), {
          headers: { "Content-Type": data.type || "application/octet-stream" },
        }));
      } catch {}
    }
    return URL.createObjectURL(data);
  })().catch((error) => {
    // An older request may fail after the same path has been selected again.
    // It must not delete the newer request from the cache.
    if (wallpaperObjectUrls.get(path) === request) {
      wallpaperObjectUrls.delete(path);
    }
    throw error;
  });
  wallpaperObjectUrls.set(path, request);
  return request;
}

export function useWallpaper() {
  const { user } = useAuth();
  const [choice, setChoice] = useLocalState<WallpaperChoice>(KEY, DEFAULT);

  useEffect(() => {
    const isOwnedStorageChoice =
      !("kind" in choice) ||
      choice.kind !== "custom" ||
      !("storagePath" in choice) ||
      Boolean(user?.id && choice.storagePath.startsWith(`${user.id}/`));
    applyWallpaper(isOwnedStorageChoice ? choice : DEFAULT);
  }, [choice, user?.id]);

  useEffect(() => {
    let cancelled = false;
    const migrateLegacyWallpaper = () => {
      // Migrate an existing local-only custom image to private Storage only
      // after the account explicitly enables cross-device sync.
      if (
        !user?.id ||
        !("kind" in choice) ||
        choice.kind !== "custom" ||
        !("dataUrl" in choice) ||
        !isLegalCategoryAllowed("sync_cloud")
      ) return;

      const migrationKey = `${user.id}:${choice.dataUrl}`;
      let migration = legacyWallpaperMigrations.get(migrationKey);
      if (!migration) {
        migration = fetch(choice.dataUrl)
          .then((response) => response.blob())
          .then((blob) => uploadWallpaper(blob, user.id));
        legacyWallpaperMigrations.set(migrationKey, migration);
      }
      void migration.then((storagePath) => {
        if (!cancelled) setChoice({ kind: "custom", storagePath });
      }).catch((error) => {
        console.warn("[wallpaper] legacy image migration failed", error);
      }).finally(() => {
        // Do not retain potentially multi-megabyte data URLs as Map keys after
        // their one-time migration has completed.
        if (legacyWallpaperMigrations.get(migrationKey) === migration) {
          legacyWallpaperMigrations.delete(migrationKey);
        }
      });
    };

    migrateLegacyWallpaper();
    window.addEventListener("pace.legal.changed", migrateLegacyWallpaper);
    return () => {
      cancelled = true;
      window.removeEventListener("pace.legal.changed", migrateLegacyWallpaper);
    };
  }, [choice, user?.id, setChoice]);

  return {
    choice,
    presets: WALLPAPERS,
    set: (id: string) => setChoice({ id }),
    setCustom: async (file: File): Promise<boolean> => {
      const saveLocally = async (optimizedFile: File) => {
        if (optimizedFile.size > 3 * 1024 * 1024) {
          throw new Error("Sans synchronisation cloud, le fond local est limité à 3 Mo. Active la synchronisation pour importer jusqu'à 15 Mo.");
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => typeof reader.result === "string"
            ? resolve(reader.result)
            : reject(new Error("Impossible de lire l'image."));
          reader.onerror = () => reject(new Error("Impossible de lire l'image."));
          reader.readAsDataURL(optimizedFile);
        });
        setChoice({ kind: "custom", dataUrl });
        return false;
      };

      if (!user?.id || !isLegalCategoryAllowed("sync_cloud")) {
        const optimizedLocal = await optimizeImageFile(file, {
          maxBytes: 3 * 1024 * 1024,
          maxDimension: 4096,
          format: "image/webp",
          quality: 0.94,
          minQuality: 0.82,
          fileName: "pace-wallpaper.webp",
        });
        return saveLocally(optimizedLocal);
      }

      // Upload only after explicit cloud-sync consent. Any browser-decodable
      // image is converted to a Storage-safe WebP/JPEG no larger than 15 MiB.
      const optimizedFile = await optimizeImageFile(file, {
        maxBytes: MAX_WALLPAPER_IMAGE_BYTES,
        maxDimension: 5120,
        format: "image/webp",
        quality: 0.96,
        minQuality: 0.84,
        fileName: "pace-wallpaper.webp",
      });

      try {
        const storagePath = await uploadWallpaper(optimizedFile, user.id);
        setChoice({ kind: "custom", storagePath });
        return true;
      } catch (error) {
        if (file.size <= 3 * 1024 * 1024) {
          const optimizedLocal = await optimizeImageFile(file, {
            maxBytes: 3 * 1024 * 1024,
            maxDimension: 4096,
            format: "image/webp",
            quality: 0.94,
            minQuality: 0.82,
            fileName: "pace-wallpaper.webp",
          });
          return saveLocally(optimizedLocal);
        }
        throw new Error(
          "Impossible d'enregistrer le fond synchronisé : " +
          (error instanceof Error ? error.message : "erreur Storage inconnue"),
        );
      }
    },
    reset: () => setChoice(DEFAULT),
  };
}

/** Apply wallpaper + adaptive glass tint to <html>. Safe to call on mount. */
export function applyWallpaper(choice: WallpaperChoice) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const renderVersion = ++wallpaperRenderVersion;
  const isDark = root.classList.contains("dark");

  if ("kind" in choice && choice.kind === "custom") {
    if ("dataUrl" in choice) {
      releaseWallpaperObjectUrl(root.dataset.wallpaperPath);
      delete root.dataset.wallpaperPath;
      root.style.setProperty("--wallpaper", `url("${choice.dataUrl}")`);
    } else {
      const previousPath = root.dataset.wallpaperPath;
      if (previousPath !== choice.storagePath) {
        releaseWallpaperObjectUrl(previousPath);
      }
      root.dataset.wallpaperPath = choice.storagePath;
      root.style.setProperty("--wallpaper", isDark
        ? "linear-gradient(135deg, #111315, #242629)"
        : "linear-gradient(135deg, #e7e7e7, #f5f5f5)");
      const objectUrlRequest = getWallpaperObjectUrl(choice.storagePath);
      void objectUrlRequest.then((url) => {
        const isStillSelected = root.dataset.wallpaperPath === choice.storagePath;
        if (!isStillSelected) {
          // The selection changed. Revoke only this inactive request, never a
          // newer request that may already be registered for the same path.
          if (wallpaperObjectUrls.get(choice.storagePath) === objectUrlRequest) {
            wallpaperObjectUrls.delete(choice.storagePath);
            URL.revokeObjectURL(url);
          }
          return;
        }
        // A later applyWallpaper call may have re-used this exact in-flight
        // promise (for example after a dark-mode change). Its callback owns the
        // current render; an older callback must not revoke the active URL.
        if (renderVersion !== wallpaperRenderVersion) return;
        root.style.setProperty("--wallpaper", `url("${url}")`);
      }).catch((error) => console.warn("[wallpaper] image download failed", error));
    }
    root.style.setProperty("--glass-tint", isDark ? "10 14 22" : "255 255 255");
    root.style.setProperty("--glass-tint-base", isDark ? "0.22" : "0.10");
    root.setAttribute("data-wallpaper", "custom");
    return;
  }
  releaseWallpaperObjectUrl(root.dataset.wallpaperPath);
  delete root.dataset.wallpaperPath;

  const preset = WALLPAPERS.find((w) => w.id === (choice as { id: string }).id) ?? WALLPAPERS[0];
  const css = (isDark && preset.cssDark) ? preset.cssDark : preset.css;
  const tint = (isDark && preset.tintDark) ? preset.tintDark : preset.tint;
  root.style.setProperty("--wallpaper", css.trim());
  root.style.setProperty("--glass-tint", tint);
  root.style.setProperty("--glass-tint-base", isDark ? "0.26" : "0.13");
  root.setAttribute("data-wallpaper", preset.id);

}

/** Read choice synchronously from storage (for early paint in root). */
export function readWallpaperChoice(userId?: string): WallpaperChoice {
  if (typeof window === "undefined") return DEFAULT;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return DEFAULT;
    const choice = JSON.parse(raw) as WallpaperChoice;
    if (
      "kind" in choice &&
      choice.kind === "custom" &&
      "storagePath" in choice &&
      (!userId || !choice.storagePath.startsWith(`${userId}/`))
    ) {
      return DEFAULT;
    }
    return choice;
  } catch {
    return DEFAULT;
  }
}
