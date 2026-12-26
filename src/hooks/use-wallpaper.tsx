import { useEffect } from "react";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { isLegalCategoryAllowed } from "@/lib/legal";
import { useLocalState } from "@/lib/storage";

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

export const WALLPAPERS: WallpaperPreset[] = [];

const DEFAULT_WALLPAPER: WallpaperPreset = {
  id: "default",
  label: "Par défaut",
  css: "linear-gradient(145deg, oklch(0.98 0.004 250), oklch(0.94 0.008 255))",
  cssDark: "linear-gradient(145deg, oklch(0.14 0.006 255), oklch(0.18 0.01 255))",
  tint: "245 246 248",
  tintDark: "18 20 24",
  swatch: "linear-gradient(145deg, #f8f9fb, #dfe3e9)",
};

type CustomWallpaper =
  | { kind: "custom"; dataUrl: string }
  | { kind: "custom"; storagePath: string }
  | { kind: "custom"; localId: string; ownerUserId: string | null };
type WallpaperChoice = { id: string } | CustomWallpaper;

const KEY = "pace.wallpaper";
const DEFAULT: WallpaperChoice = { id: "default" };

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

type LocalWallpaperRow = { id: string; blob: Blob; createdAt: number; ownerUserId: string | null };

function openLocalWallpaperDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("Le stockage local de fonds d’écran n’est pas disponible sur ce navigateur."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("pace-local-wallpapers", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("wallpapers")) request.result.createObjectStore("wallpapers", { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Impossible d’ouvrir le stockage local des fonds d’écran."));
  });
}

async function saveLocalWallpaper(file: File, ownerUserId: string | null): Promise<string> {
  const id = crypto.randomUUID();
  const db = await openLocalWallpaperDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("wallpapers", "readwrite");
    transaction.objectStore("wallpapers").put({ id, blob: file, createdAt: Date.now(), ownerUserId } satisfies LocalWallpaperRow);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Impossible d’enregistrer le fond d’écran local."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Enregistrement local du fond d’écran annulé."));
  }).finally(() => db.close());
  return id;
}

function localWallpaperCacheKey(id: string, ownerUserId: string | null) {
  return "local:" + (ownerUserId ?? "guest") + ":" + id;
}

function getLocalWallpaperObjectUrl(id: string, ownerUserId: string | null): Promise<string> {
  const key = localWallpaperCacheKey(id, ownerUserId);
  const cached = wallpaperObjectUrls.get(key);
  if (cached) return cached;
  let request: Promise<string>;
  request = openLocalWallpaperDb().then((db) => new Promise<Blob>((resolve, reject) => {
    const transaction = db.transaction("wallpapers", "readonly");
    const getRequest = transaction.objectStore("wallpapers").get(id);
    getRequest.onsuccess = () => {
      const row = getRequest.result as LocalWallpaperRow | undefined;
      if (!row?.blob || (row.ownerUserId ?? null) !== ownerUserId) reject(new Error("Fond d’écran local introuvable pour ce compte."));
      else resolve(row.blob);
    };
    getRequest.onerror = () => reject(getRequest.error ?? new Error("Impossible de lire le fond d’écran local."));
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => db.close();
  })).then((blob) => URL.createObjectURL(blob)).catch((error) => {
    if (wallpaperObjectUrls.get(key) === request) wallpaperObjectUrls.delete(key);
    throw error;
  });
  wallpaperObjectUrls.set(key, request);
  return request;
}

async function deleteLocalWallpaper(id: string, ownerUserId: string | null): Promise<void> {
  releaseWallpaperObjectUrl(localWallpaperCacheKey(id, ownerUserId));
  try {
    const db = await openLocalWallpaperDb();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("wallpapers", "readwrite");
      const store = transaction.objectStore("wallpapers");
      const getRequest = store.get(id);
      getRequest.onsuccess = () => {
        const row = getRequest.result as LocalWallpaperRow | undefined;
        // Never allow a stale or tampered local preference to delete another
        // account's IndexedDB object, even when it knows the random row ID.
        if (row && (row.ownerUserId ?? null) === ownerUserId) store.delete(id);
      };
      getRequest.onerror = () => reject(getRequest.error ?? new Error("Impossible de vérifier le propriétaire du fond local."));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("Suppression du fond d’écran local impossible."));
      transaction.onabort = () => reject(transaction.error ?? new Error("Suppression du fond d’écran local annulée."));
    }).finally(() => db.close());
  } catch (error) {
    console.warn("[wallpaper] local object cleanup failed", error);
  }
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
    const isOwnedLocalChoice =
      !("kind" in choice) ||
      choice.kind !== "custom" ||
      !("localId" in choice) ||
      (choice.ownerUserId ?? null) === (user?.id ?? null);
    applyWallpaper(isOwnedStorageChoice && isOwnedLocalChoice ? choice : DEFAULT);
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
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
        throw new Error("Formats acceptés : JPG, PNG ou WebP.");
      }
      if (file.size <= 0) throw new Error("Le fichier image est vide.");
      if (file.size > 50 * 1024 * 1024) throw new Error("Image trop lourde (maximum 50 Mo).");
      const currentOwnerId = user?.id ?? null;
      const previousLocalId = "kind" in choice && choice.kind === "custom" && "localId" in choice && (choice.ownerUserId ?? null) === currentOwnerId ? choice.localId : null;
      const saveLocally = async () => {
        const localId = await saveLocalWallpaper(file, currentOwnerId);
        setChoice({ kind: "custom", localId, ownerUserId: currentOwnerId });
        if (previousLocalId) void deleteLocalWallpaper(previousLocalId, currentOwnerId);
        return false;
      };
      if (!user?.id || !isLegalCategoryAllowed("sync_cloud")) return saveLocally();
      try {
        const storagePath = await uploadWallpaper(file, user.id);
        setChoice({ kind: "custom", storagePath });
        if (previousLocalId) void deleteLocalWallpaper(previousLocalId, currentOwnerId);
        return true;
      } catch (error) {
        console.warn("[wallpaper] cloud upload failed; keeping image local", error);
        return saveLocally();
      }
    },
    reset: () => {
      if ("kind" in choice && choice.kind === "custom" && "localId" in choice && (choice.ownerUserId ?? null) === (user?.id ?? null)) void deleteLocalWallpaper(choice.localId, user?.id ?? null);
      setChoice(DEFAULT);
    },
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
    } else if ("localId" in choice) {
      const localKey = localWallpaperCacheKey(choice.localId, choice.ownerUserId ?? null);
      const previousPath = root.dataset.wallpaperPath;
      if (previousPath !== localKey) releaseWallpaperObjectUrl(previousPath);
      root.dataset.wallpaperPath = localKey;
      root.style.setProperty("--wallpaper", isDark
        ? "linear-gradient(135deg, #111315, #242629)"
        : "linear-gradient(135deg, #e7e7e7, #f5f5f5)");
      const objectUrlRequest = getLocalWallpaperObjectUrl(choice.localId, choice.ownerUserId ?? null);
      void objectUrlRequest.then((url) => {
        if (root.dataset.wallpaperPath !== localKey) {
          if (wallpaperObjectUrls.get(localKey) === objectUrlRequest) {
            wallpaperObjectUrls.delete(localKey);
            URL.revokeObjectURL(url);
          }
          return;
        }
        if (renderVersion !== wallpaperRenderVersion) return;
        root.style.setProperty("--wallpaper", `url("${url}")`);
      }).catch((error) => console.warn("[wallpaper] local image read failed", error));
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

  const preset = WALLPAPERS.find((w) => w.id === (choice as { id: string }).id) ?? DEFAULT_WALLPAPER;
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
    if (
      "kind" in choice &&
      choice.kind === "custom" &&
      "localId" in choice &&
      (choice.ownerUserId ?? null) !== (userId ?? null)
    ) {
      return DEFAULT;
    }
    return choice;
  } catch {
    return DEFAULT;
  }
}
