import assert from "node:assert/strict";
import fs from "node:fs";

const web = fs.readFileSync("src/hooks/use-wallpaper.tsx", "utf8");
const native = fs.readFileSync("pace_flutter/lib/features/more/more_page.dart", "utf8");
const presets = fs.readFileSync("pace_flutter/lib/core/storage/wallpaper_presets.dart", "utf8");
const sync = fs.readFileSync("src/hooks/use-cloud-sync-engine.tsx", "utf8");
const webSharing = fs.readFileSync("src/hooks/use-shared-appearance.tsx", "utf8");
const nativeSharing = fs.readFileSync("pace_flutter/lib/core/appearance/appearance_sharing_service.dart", "utf8");

assert.ok(web.includes("file.size > 20 * 1024 * 1024"),
  "Web wallpaper upload must enforce the existing 20 MiB maximum");
assert.ok(web.includes('indexedDB.open("pace-local-wallpapers", 1)'),
  "Custom wallpaper images must use IndexedDB rather than localStorage data URLs");
assert.ok(web.includes("saveLocalWallpaper(file, currentOwnerId)"),
  "Web custom wallpapers must be stored locally");
assert.ok(!web.includes("uploadWallpaper(") && !web.includes("legacyWallpaperMigrations"),
  "Web must not upload or migrate local wallpaper images to cloud Storage");
assert.ok(!web.includes("storage.from(\"pace-wallpapers\").upload"),
  "Web must never upload a wallpaper to Supabase Storage");
assert.ok(web.includes("ownerUserId: string | null") &&
  web.includes("(row.ownerUserId ?? null) === ownerUserId"),
  "Local IndexedDB wallpaper images must remain account-scoped");

assert.ok(native.includes("file.length() > 20 * 1024 * 1024"),
  "Native wallpaper import must enforce the same 20 MiB maximum");
assert.ok(native.includes("_persistWallpaperLocally(file, extension)"),
  "Native custom wallpapers must be stored in app-local support storage");
assert.ok(!native.includes("storage.from('pace-wallpapers').upload") &&
  !native.includes("_migrateLocalWallpaperToCloud"),
  "Native must not upload or migrate custom wallpaper images to cloud Storage");

const syncGuardStart = sync.indexOf("function isInlineWallpaperValue(");
const syncGuardEnd = sync.indexOf("function isWallpaperPathOwnedByUser(", syncGuardStart);
assert.ok(syncGuardStart >= 0 && syncGuardEnd > syncGuardStart);
assert.match(sync.slice(syncGuardStart, syncGuardEnd), /return true;/,
  "Every custom wallpaper reference must be excluded from cloud sync");
assert.match(webSharing, /record\.kind === "custom"\) return \{ id: "default" \}/,
  "Web shared appearance must never fetch another device's custom wallpaper");
assert.match(nativeSharing, /record\['kind'\] == 'custom'\) return const \{'id': 'default'\}/,
  "Native shared appearance must never fetch another device's custom wallpaper");

assert.ok(presets.includes("paceWallpaperPresets = <(String, String)>[]"),
  "Flutter must not expose removed built-in wallpaper presets");
for (const removed of ["aurora", "ocean", "sunset", "forest", "graphite", "orchid"]) {
  const theme = fs.readFileSync("pace_flutter/lib/ui/pace_theme.dart", "utf8");
  assert.ok(!theme.includes("'" + removed + "' =>"),
    "Native theme rendering must not retain the " + removed + " built-in wallpaper.");
}

console.log("wallpaper-local-only-contract-test: PASS");
