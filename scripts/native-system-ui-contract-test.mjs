import assert from "node:assert/strict";
import fs from "node:fs";

const app = fs.readFileSync("pace_flutter/lib/app/pace_app.dart", "utf8");

assert.match(app, /import 'package:flutter\/services\.dart';/, "Flutter must import the native system UI API");
assert.match(app, /SystemChrome\.setEnabledSystemUIMode\(SystemUiMode\.edgeToEdge\)/, "Android must render edge-to-edge behind system navigation controls");
assert.match(app, /systemNavigationBarColor: Colors\.transparent/, "Android system navigation background must be transparent");
assert.match(app, /systemNavigationBarDividerColor: Colors\.transparent/, "Android navigation divider must be transparent");
assert.match(app, /systemNavigationBarContrastEnforced: false/, "Android must not add an opaque contrast scrim over the transparent bar");
assert.match(app, /systemNavigationBarIconBrightness: iconBrightness/, "Android navigation icons must remain visible in both light and dark themes");
assert.match(app, /_applySystemUiStyle\(\)[\s\S]*systemNavigationBarColor/, "System UI style must be defined centrally");
assert.match(app, /_readAppearance\(\);[\s\S]*_applySystemUiStyle\(\)/, "The native navigation style must be applied on startup");
assert.match(app, /setThemeMode\([\s\S]*_applySystemUiStyle\(\)/, "Changing the light/dark mode must update native system navigation icons");
assert.match(app, /setVisualTheme\([\s\S]*_applySystemUiStyle\(\)/, "Changing the visual theme must update native system navigation icons");
assert.match(app, /_onSharedAppearanceChange\([\s\S]*_applySystemUiStyle\(\)/, "A shared appearance change must update native system navigation icons");

console.log("native-system-ui-contract-test: PASS");
