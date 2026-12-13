import assert from "node:assert/strict";
import fs from "node:fs";

const optimizer = fs.readFileSync("src/lib/image-optimization.ts", "utf8");
const nutritionPhoto = fs.readFileSync("src/lib/nutrition-photo.ts", "utf8");
const nutritionRoute = fs.readFileSync("src/routes/nutrition.tsx", "utf8");

// The optimizer must continue retrying smaller dimensions for dense images
// even when their original dimensions are already below 1280px.
assert.match(optimizer, /resizeAttempt < 12/);
assert.match(optimizer, /minimumLongEdge = Math\.min\(320, maxDimension\)/);
assert.match(optimizer, /max\(decoded\.width, decoded\.height\) \* scale < minimumLongEdge/);
assert.doesNotMatch(optimizer, /\* scale < 1280/);

// Accept browser-decodable common sources even when the MIME type is missing.
assert.match(nutritionPhoto, /"jfif"/);
assert.match(nutritionPhoto, /"svg"/);
assert.match(nutritionPhoto, /createImageBitmap/);
assert.match(optimizer, /new Image\(\)/);
assert.match(optimizer, /destination-over[\s\S]*?fillStyle = "#fff"[\s\S]*?canvasToBlob\(canvas, "image\/jpeg"/, "WebP fallback must composite transparency onto white before JPEG encoding");

// The visible validation limit must agree with the 50 MiB pre-optimization cap.
assert.match(nutritionPhoto, /MAX_NUTRITION_PHOTO_BYTES = 50 \* 1024 \* 1024/);
assert.match(nutritionRoute, /maximum 50 Mo avant optimisation/);

console.log("image-optimization-contract-test: PASS");
