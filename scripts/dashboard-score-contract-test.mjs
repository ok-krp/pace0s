import assert from "node:assert/strict";
import { scoreFor } from "../src/lib/insights.ts";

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

console.log("dashboard-score-contract-test: PASS");
