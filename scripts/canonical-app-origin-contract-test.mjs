import assert from "node:assert/strict";
import fs from "node:fs";

const login = fs.readFileSync("src/routes/login.tsx", "utf8");
const android = fs.readFileSync("android/app/build.gradle.kts", "utf8");
assert.match(login, /hostname\.endsWith\("\.vercel\.app"\)[\s\S]*return "https:\/\/pace0s\.vercel\.app"/,
  "OAuth on any Vercel deployment must return to the canonical Pace domain");
assert.doesNotMatch(login, /pace0s-git-[a-z0-9-]+-ok-s-projects25\.vercel\.app/,
  "OAuth must not contain a disposable deployment URL");
assert.match(android, /PACE_URL", "\\"https:\/\/pace0s\.vercel\.app\\""/,
  "The Android application must use the canonical Pace domain");

console.log("canonical-app-origin-contract-test: PASS");
