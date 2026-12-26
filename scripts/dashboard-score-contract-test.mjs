import assert from "node:assert/strict";
import { scoreFor } from "../src/lib/insights.ts";
import fs from "node:fs";

const today = "2026-12-26";
const now = new Date(2026, 11, 26, 9, 0, 0);
const empty = {
  days: [today],
  today,
  now,
  sleep: {},
  water: {},
  waterLog: {},
  nutrition: {},
  routineDone: {},
  routineTotal: 4,
  work: {},
  weights: {},
  tx: [],
  goals: { kcal: 2300, waterMl: 2500, weightGoalKg: null },
  steps: 0,
  kcalActive: 0,
};

assert.equal(scoreFor(empty, today), 50,
  "An untouched routine list without due-time metadata must not force a 40-point baseline");

const oneRoutineDone = {
  ...empty,
  routineDone: { [today]: ["routine-1"] },
};
assert.ok(scoreFor(oneRoutineDone, today) > 50,
  "Recording a routine completion must improve the score");

const complete = {
  ...empty,
  sleep: { [today]: { hours: 8 } },
  water: { [today]: 2500 * 0.375 },
  nutrition: { [today]: { kcal: 2300 * 0.375 } },
  routineDone: { [today]: ["routine-1", "routine-2"] },
  work: { [today]: 240 * 0.375 },
};
assert.equal(scoreFor(complete, today), 100,
  "Meeting the expected progress at the current time must reach 100");


const scoreDetails = fs.readFileSync("src/components/DashboardDialogs.tsx", "utf8");
assert.ok(scoreDetails.includes("const scoreAgainstExpected = (value: number | null, target: number, progress: number)"),
  "The score details dialog must use the same elapsed-day progress model");
assert.ok(scoreDetails.includes("done > 0 && expected > 0 ? Math.max(0, Math.min(1, done / expected)) : 0.5"),
  "An untouched routine list must be neutral in the score details dialog");
assert.ok(scoreDetails.includes("scoreAgainstExpected(w, goals.waterMl, progress)"),
  "The score details dialog must scale hydration expectations by elapsed day progress");
assert.ok(scoreDetails.includes("scoreAgainstExpected(k, goals.kcal, progress)"),
  "The score details dialog must scale nutrition expectations by elapsed day progress");
assert.ok(scoreDetails.includes("kcalActive > 250 ? Math.round(kcalActive * 0.6) : 0"),
  "The score details dialog must include the same active-energy calorie adjustment as the main score");
assert.ok(scoreDetails.includes("kcalActive={kcalActive}"),
  "The main dashboard must pass its consent-gated Health aggregate into score details");


console.log("dashboard-score-contract-test: PASS");
