import assert from "node:assert/strict";
import { test } from "node:test";
import {
  drift,
  estimateCost,
  mcnemarExact,
  median,
  pairwise,
  stratifiedExact,
  summarize,
  wilson,
} from "../src/stats.ts";
import type { Outcome, RunRecord } from "../src/types.ts";

function record(
  agent: string,
  task: string,
  outcome: Outcome,
  startedAt = "2026-12-24T10:00:00.000Z",
  models: string[] = ["m1"],
): RunRecord {
  return {
    agent,
    agentMs: 1000,
    agentVersion: "1",
    diff: { added: 1, deleted: 0, files: 1 },
    finishedAt: startedAt,
    outcome,
    runId: `${agent}-${task}-${startedAt}`,
    startedAt,
    task,
    testExit: outcome === "pass" ? 0 : 1,
    testTail: "",
    trial: 1,
    usage: { costUsd: 0.5, models },
  };
}

test("wilson interval matches the reference value for 8 of 10", () => {
  const [lo, hi] = wilson(8, 10);
  assert.ok(Math.abs(lo - 0.49) < 0.005, `lo=${lo}`);
  assert.ok(Math.abs(hi - 0.9433) < 0.005, `hi=${hi}`);
  assert.deepEqual(wilson(0, 0), [0, 1]);
});

test("mcnemar exact is a two-sided sign test on discordant pairs", () => {
  assert.equal(mcnemarExact(0, 0), 1);
  assert.ok(Math.abs(mcnemarExact(5, 0) - 2 / 32) < 1e-12);
  assert.equal(mcnemarExact(2, 2), 1);
});

test("median handles even and odd counts", () => {
  assert.equal(median([]), undefined);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test("summarize ranks by pass rate and computes cost per solved task", () => {
  const runs = [
    record("a", "t1", "pass"),
    record("a", "t2", "fail"),
    record("b", "t1", "pass"),
    record("b", "t2", "pass"),
  ];
  const [first, second] = summarize(runs);
  assert.equal(first?.agent, "b");
  assert.equal(first?.costPerPass, 0.5);
  assert.equal(second?.agent, "a");
  assert.equal(second?.costPerPass, 1);
  assert.deepEqual(second?.outcomes, { fail: 1, pass: 1 });
});

test("estimateCost prices fresh, cached and output tokens", () => {
  const usage = {
    cachedInputTokens: 600_000,
    inputTokens: 1_000_000,
    models: ["m (configured)"],
    outputTokens: 100_000,
  };
  const prices = { m: { cachedInput: 0.5, input: 2, output: 10 } };
  // 0.4M fresh at 2, 0.6M cached at 0.5, 0.1M output at 10.
  assert.ok(Math.abs((estimateCost(usage, prices) ?? 0) - 2.1) < 1e-9);
  assert.equal(estimateCost(usage, {}), undefined);
  assert.equal(
    estimateCost({ ...usage, models: ["a", "b"] }, prices),
    undefined,
  );
});

test("runs without a verdict stay out of the rate", () => {
  const runs = [
    record("a", "t1", "pass"),
    record("a", "t2", "agent-error"),
    record("a", "t3", "grade-error"),
    record("a", "t4", "setup-error"),
    record("a", "t5", "fail"),
  ];
  const [summary] = summarize(runs);
  assert.equal(summary?.n, 2);
  assert.equal(summary?.passes, 1);
  assert.equal(summary?.errors, 3);
  assert.equal(summary?.rate, 0.5);
});

test("drift compares shared tasks inside a bounded baseline", () => {
  const now = new Date("2026-12-24T12:00:00.000Z");
  const runs: RunRecord[] = [];
  for (let i = 0; i < 6; i += 1) {
    // Hard tasks ran only recently and all failed; they have no baseline.
    runs.push(record("a", `hard${i}`, "fail", "2026-12-23T10:00:00.000Z"));
    runs.push(record("a", `easy${i}`, "pass", "2026-12-10T10:00:00.000Z"));
    runs.push(record("a", `easy${i}`, "pass", "2026-12-23T10:00:00.000Z"));
    // An old model that left the baseline window long ago.
    runs.push(
      record("a", `easy${i}`, "pass", "2026-09-01T10:00:00.000Z", ["ancient"]),
    );
  }
  const [row] = drift(runs, {
    alpha: 0.05,
    baselineDays: 28,
    minRuns: 5,
    now,
    windowDays: 7,
  });
  assert.equal(row?.verdict, "stable");
  assert.deepEqual(row?.recent, { n: 6, passes: 6 });
  assert.deepEqual(row?.modelsRemoved, []);
});

test("stratified exact test is the fisher exact test for one table", () => {
  // The tea-tasting table [[3, 1], [1, 3]] has a two-sided p of 34/70.
  assert.ok(Math.abs(stratifiedExact([[3, 1, 1, 3]]).p - 34 / 70) < 1e-9);
  assert.equal(stratifiedExact([[5, 5, 5, 5]]).p, 1);
  assert.ok(stratifiedExact([[10, 0, 0, 10]]).p < 0.0001);
  assert.equal(stratifiedExact([]).p, 1);
  // Two tables that each say nothing: every run in a table has one outcome.
  const flat = stratifiedExact([
    [1, 0, 10, 0],
    [0, 15, 0, 10],
  ]);
  assert.equal(flat.p, 1);
  assert.equal(flat.observed, flat.expected);
  // One run per period: the test becomes a sign test on the tasks that changed.
  const flips = stratifiedExact(
    Array.from({ length: 5 }, (): [number, number, number, number] => [
      0, 1, 1, 0,
    ]),
  );
  assert.ok(Math.abs(flips.p - 2 / 32) < 1e-12);
  assert.ok(flips.observed < flips.expected);
});

test("drift does not read an uneven number of runs per task as a change", () => {
  const old = "2026-12-05T10:00:00.000Z";
  const recent = "2026-12-23T10:00:00.000Z";
  const runs: RunRecord[] = [];
  // The agent did not change: `easy` always passes and `hard` always fails.
  for (let i = 0; i < 10; i += 1) {
    runs.push(record("same", "easy", "pass", old));
    runs.push(record("same", "hard", "fail", old));
  }
  // Recently, `hard` was rerun by hand many times.
  runs.push(record("same", "easy", "pass", recent));
  for (let i = 0; i < 15; i += 1) {
    runs.push(record("same", "hard", "fail", recent));
  }
  const [row] = drift(runs, {
    alpha: 0.05,
    baselineDays: 28,
    minRuns: 5,
    now: new Date("2026-12-24T12:00:00.000Z"),
    windowDays: 7,
  });
  assert.deepEqual(row?.recent, { n: 16, passes: 1 });
  assert.deepEqual(row?.baseline, { n: 20, passes: 10 });
  assert.equal(row?.p, 1);
  assert.equal(row?.verdict, "stable");
});

test("pairwise counts only shared tasks", () => {
  const runs = [
    record("a", "t1", "pass"),
    record("a", "t2", "pass"),
    record("a", "t3", "fail"),
    record("b", "t1", "pass"),
    record("b", "t2", "fail"),
  ];
  const [pair] = pairwise(runs);
  assert.deepEqual(
    {
      bothPass: pair?.bothPass,
      onlyA: pair?.onlyA,
      onlyB: pair?.onlyB,
      tasks: pair?.tasks,
    },
    { bothPass: 1, onlyA: 1, onlyB: 0, tasks: 2 },
  );
});

test("drift reports a regression, a model change and thin data", () => {
  const old = "2026-12-05T10:00:00.000Z";
  const recent = "2026-12-23T10:00:00.000Z";
  const runs: RunRecord[] = [];
  for (let i = 0; i < 12; i += 1) {
    runs.push(record("worse", `t${i}`, "pass", old));
    runs.push(record("worse", `t${i}`, i < 2 ? "pass" : "fail", recent));
    runs.push(record("swapped", `t${i}`, "pass", old, ["m1"]));
    runs.push(record("swapped", `t${i}`, "pass", recent, ["m0-older"]));
  }
  runs.push(record("thin", "t0", "pass", recent));
  const rows = drift(runs, {
    alpha: 0.05,
    baselineDays: 28,
    minRuns: 5,
    now: new Date("2026-12-24T12:00:00.000Z"),
    windowDays: 7,
  });
  const byAgent = Object.fromEntries(rows.map((r) => [r.agent, r]));
  assert.equal(byAgent["worse"]?.verdict, "regressed");
  assert.equal(byAgent["swapped"]?.verdict, "model-changed");
  assert.deepEqual(byAgent["swapped"]?.modelsAdded, ["m0-older"]);
  assert.equal(byAgent["thin"]?.verdict, "insufficient-data");
});
