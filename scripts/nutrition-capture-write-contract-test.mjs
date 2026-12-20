import assert from "node:assert/strict";
import fs from "node:fs";

const scan = fs.readFileSync("src/routes/scan.tsx", "utf8");
const nutritionLog = fs.readFileSync("src/lib/nutrition-log.ts", "utf8");

const barcodeStart = scan.indexOf("const addProductToLog = async");
const barcodeEnd = scan.indexOf("const addAiToLog", barcodeStart);
const photoStart = barcodeEnd;
const photoEnd = scan.indexOf("return (", photoStart);
assert.ok(barcodeStart >= 0 && barcodeEnd > barcodeStart, "barcode save handler must remain identifiable");
assert.ok(photoStart >= 0 && photoEnd > photoStart, "photo AI save handler must remain identifiable");

const barcode = scan.slice(barcodeStart, barcodeEnd);
const photo = scan.slice(photoStart, photoEnd);

assert.match(barcode, /await addNutritionItem\([\s\S]*undefined, "barcode"\)/, "barcode products must use the canonical local-first writer");
assert.match(barcode, /healthScore: scoreInfo\.score[\s\S]*meta: \{ grams \}/, "barcode writes must preserve health score and consumed portion metadata");
assert.match(barcode, /savingToLog[\s\S]*finally[\s\S]*setSavingToLog\(false\)/, "barcode save state must always release");
assert.match(photo, /await addNutritionItem\([\s\S]*undefined, "photo_ai"\)/, "photo AI meals must use the canonical local-first writer");
assert.match(photo, /healthScore: aiResult\.health_score[\s\S]*quality: aiResult\.quality[\s\S]*items: aiItems/, "photo AI writes must preserve health score, quality, confidence and detected food items");
assert.match(photo, /savingToLog[\s\S]*finally[\s\S]*setSavingToLog\(false\)/, "photo AI save state must always release");
assert.doesNotMatch(scan, /from\(["']food_log["']\)\.insert/, "scan results must not bypass the account-scoped local-first Nutrition writer");
assert.match(scan, /accept="image\*"/, "the camera picker must allow supported mobile image formats before normalization");

assert.match(nutritionLog, /healthScore\?: "green" \| "orange" \| "red"/, "Nutrition items must retain scan health scores locally");
assert.match(nutritionLog, /meta\?: Record<string, unknown>/, "Nutrition items must retain structured scan metadata locally");
assert.match(nutritionLog, /source: foodLogSource, health_score: item\.healthScore \?\? null, meta/, "canonical cloud writes must persist source, health score and metadata");
assert.match(nutritionLog, /health_score: item\.healthScore \?\? null, meta: \{ \.\.\.\(item\.meta \?\? \{\}\)/, "offline bridge retries must preserve the same scan metadata");
assert.match(nutritionLog, /healthScore: row\.health_score === "green"/, "cloud refresh must restore health score metadata into the local projection");

console.log("nutrition-capture-write-contract-test: PASS");
