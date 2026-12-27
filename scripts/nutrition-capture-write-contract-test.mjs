import assert from "node:assert/strict";
import fs from "node:fs";

const scan = fs.readFileSync("src/routes/scan.tsx", "utf8");
const nutritionLog = fs.readFileSync("src/lib/nutrition-log.ts", "utf8");

const barcodeStart = scan.indexOf("const addProductToLog = async");
const photoStart = scan.indexOf("const addAiToLog", barcodeStart);
const pageReturn = scan.indexOf("return (", photoStart);
assert.ok(barcodeStart >= 0 && photoStart > barcodeStart, "barcode and photo save handlers must remain identifiable");
assert.ok(pageReturn > photoStart, "photo save handler must be complete");

const barcode = scan.slice(barcodeStart, photoStart);
const photo = scan.slice(photoStart, pageReturn);

assert.match(barcode, /await addNutritionItem\([\s\S]*undefined, "barcode"\)/, "barcode meals must use the canonical local-first writer");
assert.match(barcode, /healthScore: scoreInfo\.score[\s\S]*meta: \{ grams \}/, "barcode source, score and consumed portion metadata must be preserved");
assert.match(barcode, /savingToLog[\s\S]*finally[\s\S]*setSavingToLog\(false\)/, "barcode save must release its pending state even after a failure");
assert.match(barcode, /savingToLogRef\.current\) return[\s\S]*savingToLogRef\.current = true[\s\S]*finally[\s\S]*savingToLogRef\.current = false/, "barcode save must synchronously block duplicate taps before React rerenders");
assert.match(photo, /await addNutritionItem\([\s\S]*undefined, "photo_ai"\)/, "photo AI meals must use the canonical local-first writer");
assert.match(photo, /healthScore: aiResult\.health_score[\s\S]*quality: aiResult\.quality[\s\S]*items: aiItems/, "photo AI quality, confidence, score and detected items must be preserved");
assert.match(photo, /savingToLog[\s\S]*finally[\s\S]*setSavingToLog\(false\)/, "photo AI save must release its pending state even after a failure");
assert.match(photo, /savingToLogRef\.current\) return[\s\S]*savingToLogRef\.current = true[\s\S]*finally[\s\S]*savingToLogRef\.current = false/, "photo AI save must synchronously block duplicate taps before React rerenders");
assert.doesNotMatch(scan, /from\(["']food_log["']\)\.insert/, "scan results must not bypass the account-scoped Nutrition writer");
assert.match(scan, /accept="image\/\*"/, "the camera picker must allow supported mobile formats before normalization");

assert.match(nutritionLog, /type PersistedNutritionSource = "manual" \| "barcode" \| "photo_ai" \| "recipe"/);
assert.match(nutritionLog, /source: foodLogSource, health_score: item\.healthScore \?\? null, meta: meta as Json/, "canonical cloud writes must preserve source, health score and metadata");
assert.match(nutritionLog, /health_score: item\.healthScore \?\? null, meta: \{ \.\.\.\(item\.meta \?\? \{\}\)[\s\S]*as Json/, "offline retries must preserve scan metadata");
assert.match(nutritionLog, /healthScore: row\.health_score === "green"/, "cloud refresh must restore scan score metadata to the local journal");

console.log("nutrition-capture-write-contract-test: PASS");
