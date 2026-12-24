import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAgent } from "../src/agents.ts";
import { flagCount, flagNumber, parseArgs, unknownFlags } from "../src/args.ts";
import { isFinal, REASON } from "../src/mine.ts";
import { mineDecision, selectRuns, selectTasks } from "../src/select.ts";
import type { Outcome, RunRecord, Task, Validation } from "../src/types.ts";

function task(id: string, failToPass = true): Task {
  return {
    id,
    validation: {
      checkedAt: "",
      failToPass,
      parentExit: 1,
      targetExit: 0,
    },
  } as Task;
}

function recorded(
  taskId: string,
  agent: string,
  trial: number,
  outcome: Outcome,
  mode: "blind" | "spec" = "spec",
): RunRecord {
  return { agent, mode, outcome, task: taskId, trial } as RunRecord;
}

const agents = [resolveAgent("claude"), resolveAgent("codex")];
const keys = (
  items: { agent: { name: string }; task: Task; trial: number }[],
) => items.map((i) => `${i.task.id}:${i.agent.name}:${i.trial}`).sort();

test("selectTasks takes confirmed tasks, by prefix and by count", () => {
  const all = [task("aaa1"), task("bbb2", false), task("ccc3"), task("aab4")];
  const now = new Date("2026-12-25T00:00:00Z");
  assert.deepEqual(
    selectTasks(all, { count: 5, now, rotate: false }).map((t) => t.id),
    ["aaa1", "ccc3", "aab4"],
  );
  assert.deepEqual(
    selectTasks(all, { count: 5, now, only: ["aa"], rotate: false }).map(
      (t) => t.id,
    ),
    ["aaa1", "aab4"],
  );
  assert.deepEqual(
    selectTasks(all, { count: 1, now, rotate: false }).map((t) => t.id),
    ["aaa1"],
  );
  // A rejected task never comes back, even when it is named.
  assert.deepEqual(
    selectTasks(all, { count: 5, now, only: ["bbb2"], rotate: false }),
    [],
  );
});

test("resume leaves out only the runs that have a verdict", () => {
  const tasks = [task("t1"), task("t2")];
  const log = [
    recorded("t1", "claude", 1, "pass"),
    recorded("t1", "codex", 1, "fail"),
    // No verdict: a usage limit, a harness error. These are done again.
    recorded("t2", "claude", 1, "agent-error"),
    recorded("t2", "codex", 1, "grade-error"),
  ];
  const base = { mode: "spec" as const, nextTrial: false, trials: 1 };
  assert.deepEqual(
    keys(selectRuns(tasks, agents, log, { ...base, resume: true })),
    ["t2:claude:1", "t2:codex:1"],
  );
  assert.equal(
    selectRuns(tasks, agents, log, { ...base, resume: false }).length,
    4,
  );
  // A verdict in the other mode does not count for this one.
  const blind = [recorded("t1", "claude", 1, "pass", "blind")];
  assert.equal(
    selectRuns([task("t1")], agents, blind, { ...base, resume: true }).length,
    2,
  );
  // A timeout and an idle agent are verdicts: the agent had its chance.
  const more = [
    recorded("t1", "claude", 1, "timeout"),
    recorded("t1", "codex", 1, "no-change"),
  ];
  assert.deepEqual(
    selectRuns([task("t1")], agents, more, { ...base, resume: true }),
    [],
  );
});

test("next-trial numbers a batch after every recorded trial", () => {
  const log = [
    recorded("t1", "claude", 1, "pass"),
    recorded("t1", "claude", 2, "grade-error"),
    recorded("t1", "codex", 1, "pass"),
  ];
  const items = selectRuns([task("t1")], agents, log, {
    mode: "spec",
    nextTrial: true,
    resume: false,
    trials: 2,
  });
  assert.deepEqual(keys(items), [
    "t1:claude:3",
    "t1:claude:4",
    "t1:codex:2",
    "t1:codex:3",
  ]);
});

test("mine reuses only a verdict that a retry cannot change", () => {
  const withReason = (failToPass: boolean, reason?: string): Task =>
    ({
      id: "x",
      validation: {
        checkedAt: "",
        failToPass,
        parentExit: 1,
        reason,
        targetExit: 0,
      },
    }) as Task;
  assert.equal(mineDecision(undefined, false), "check");
  assert.equal(mineDecision({ id: "x" } as Task, false), "check");
  assert.equal(mineDecision(withReason(true), false), "keep");
  assert.equal(mineDecision(withReason(true), true), "check");
  assert.equal(
    mineDecision(withReason(false, REASON.alreadyPasses), false),
    "skip",
  );
  assert.equal(
    mineDecision(withReason(false, REASON.sourceDoesNotPass), false),
    "skip",
  );
  for (const reason of [
    REASON.interrupted,
    "setup failed at parent",
    "timeout at parent",
    "setup failed at target",
    "timeout at target",
  ]) {
    assert.equal(
      mineDecision(withReason(false, reason), false),
      "check",
      reason,
    );
    assert.equal(
      isFinal({ failToPass: false, reason } as Validation),
      false,
      reason,
    );
  }
});

test("counts must be whole numbers in range, and a value flag needs a value", () => {
  const parse = (...argv: string[]) => parseArgs(argv, ["resume"]);
  assert.equal(flagCount(parse(), "tasks", 5), 5);
  assert.equal(flagCount(parse("--tasks", "3"), "tasks", 5), 3);
  for (const bad of ["-1", "0", "1.5", "abc", ""]) {
    assert.throws(
      () => flagCount(parse(`--tasks=${bad}`), "tasks", 5),
      /whole number of 1 or more/,
      bad,
    );
  }
  assert.equal(flagCount(parse("--n=0"), "n", 5, { min: 0 }), 0);
  // `--tasks` followed by another flag has no value.
  assert.throws(
    () => flagCount(parse("--tasks", "--resume"), "tasks", 5),
    /--tasks needs a value/,
  );
  assert.throws(
    () => flagNumber(parse("--timeout"), "timeout", 600),
    /needs a value/,
  );
  assert.throws(
    () => flagNumber(parse("--timeout=0"), "timeout", 600, { min: 1 }),
    /must be 1 or more/,
  );
  assert.equal(flagNumber(parse("--alpha=0.01"), "alpha", 0.05), 0.01);
});

test("unknownFlags names what a command does not take", () => {
  const parsed = parseArgs(
    ["--agent", "claude", "--tasks", "1", "--resume"],
    ["resume"],
  );
  assert.deepEqual(unknownFlags(parsed, ["agents", "tasks", "resume"]), [
    "agent",
  ]);
  assert.deepEqual(unknownFlags(parsed, ["agent", "tasks", "resume"]), []);
});
