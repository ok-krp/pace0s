import assert from "node:assert/strict";
import fs from "node:fs";

const web = fs.readFileSync("src/hooks/use-wallpaper.tsx", "utf8");
const native = fs.readFileSync("pace_flutter/lib/features/more/more_page.dart", "utf8");
const presets = fs.readFileSync("pace_flutter/lib/core/storage/wallpaper_presets.dart", "utf8");
const theme = fs.readFileSync("pace_flutter/lib/ui/pace_theme.dart", "utf8");
const migration = fs.readFileSync("supabase/migrations/20261226114928_raise_pace_wallpaper_limit_50mb.sql", "utf8");
const sync = fs.readFileSync("src/hooks/use-cloud-sync-engine.tsx", "utf8");

assert.ok(web.includes("file.size > 50 * 1024 * 1024"),
  "Web wallpaper upload must enforce a 50 MiB maximum");
assert.ok(web.includes('indexedDB.open("pace-local-wallpapers", 1)'),
  "Local-only large wallpapers must use IndexedDB rather than localStorage data URLs");
assert.ok(web.includes("ownerUserId: string | null") && web.includes("(choice.ownerUserId ?? null) === (user?.id ?? null)"),
  "Local IndexedDB wallpaper images must be bound to the active account");
assert.ok(web.includes("(row.ownerUserId ?? null) !== ownerUserId"),
  "IndexedDB wallpaper reads must verify the stored owner before returning image bytes");
assert.ok(web.includes("(row.ownerUserId ?? null) === ownerUserId") && web.includes("if (row && (row.ownerUserId ?? null) === ownerUserId) store.delete(id)"),
  "Local IndexedDB cleanup must verify ownership before deleting a Blob");
assert.ok(web.includes("saveLocalWallpaper(file, currentOwnerId)"),
  "The local fallback must store the original Blob");
assert.ok(web.includes("getLocalWallpaperObjectUrl(choice.localId, choice.ownerUserId ?? null)"),
  "Locally stored wallpapers must be rendered from IndexedDB");
assert.ok(!web.includes("file.size > 3 * 1024 * 1024"),
  "The old 3 MiB browser fallback cap must be removed");
assert.ok(native.includes("file.length() > 50 * 1024 * 1024"),
  "Native wallpaper import must enforce the same 50 MiB maximum");
assert.ok(migration.includes("false,\n  52428800,\n  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[]"),
  "The Storage bucket migration must raise the private bucket limit to 50 MiB and preserve MIME restrictions");
assert.ok(sync.includes('typeof wallpaper.storagePath !== "string"'),
  "Local-only custom wallpaper references must stay out of cross-device sync");
assert.ok(sync.includes('typeof wallpaper.dataUrl === "string"'),
  "Legacy inline data URLs must remain excluded from cross-device sync");
assert.ok(presets.includes("paceWallpaperPresets = <(String, String)>[]"),
  "Flutter must no longer expose the removed built-in wallpaper presets");
for (const removed of ["aurora", "ocean", "sunset", "forest", "graphite", "orchid"]) {
  assert.ok(!theme.includes("'" + removed + "' =>"),
    "Native theme rendering must not retain the " + removed + " built-in wallpaper.");
}

console.log("wallpaper-50mb-contract-test: PASS");
