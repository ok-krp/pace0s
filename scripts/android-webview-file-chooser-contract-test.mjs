import assert from "node:assert/strict";
import fs from "node:fs";

const activity = fs.readFileSync("android/app/src/main/java/com/paceos/app/MainActivity.kt", "utf8");
const manifest = fs.readFileSync("android/app/src/main/AndroidManifest.xml", "utf8");

assert.match(activity, /import android\.webkit\.WebChromeClient/,
  "The Android WebView host must implement WebChromeClient");
assert.match(activity, /registerForActivityResult\(ActivityResultContracts\.StartActivityForResult\(\)\)/,
  "The WebView file chooser must use the Android activity-result API");
assert.match(activity, /webChromeClient\s*=\s*object\s*:\s*WebChromeClient\(\)/,
  "The main WebView must attach its WebChromeClient");
assert.match(activity, /settings\.allowContentAccess=true/,
  "The WebView must be able to read the selected content URI without broad media permissions");
assert.match(activity, /override fun onShowFileChooser\(/,
  "HTML input[type=file] must be handled by WebChromeClient.onShowFileChooser");
assert.match(activity, /fileChooserLauncher\.launch\(fileChooserParams\.createIntent\(\)\)/,
  "The requested Android picker intent must be launched");
assert.match(activity, /pendingFileChooser\?\.onReceiveValue\(null\)/,
  "A superseded or destroyed chooser callback must be completed safely");
assert.match(activity, /FileChooserParams\.parseResult\(result\.resultCode, result\.data\)/,
  "Selected file URIs must be returned to WebView");
assert.doesNotMatch(manifest, /READ_EXTERNAL_STORAGE|READ_MEDIA_IMAGES|READ_MEDIA_VISUAL_USER_SELECTED/,
  "The picker must not require broad media-library permissions");

console.log("android-webview-file-chooser-contract-test: PASS");
