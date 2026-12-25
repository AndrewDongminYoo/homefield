import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildArgs,
  configuredCodexModel,
  parseAgy,
  parseClaude,
  parseCodex,
  parseOpencode,
  PRESETS,
  resolveAgent,
} from "../src/agents.ts";
import { namesPath, patchStats, scrubPaths } from "../src/patch.ts";
import { fold } from "../src/sandbox.ts";
import { parseArgs } from "../src/args.ts";
import { buildPrompt, makeClassifier } from "../src/classify.ts";
import {
  detect,
  DEFAULT_IGNORE,
  DEFAULT_TEST_PATTERNS,
  DEFAULT_TEST_TARGET_PATTERNS,
} from "../src/config.ts";
import { parseNameStatus } from "../src/mine.ts";
import { failureLine, renderMemo, sizeRatios, verdict } from "../src/report.ts";
import { plan } from "../src/runner.ts";
import { pairwise, summarize } from "../src/stats.ts";
import { Store } from "../src/store.ts";
import type { RunRecord, Task } from "../src/types.ts";

const classifier = makeClassifier({
  ignore: DEFAULT_IGNORE,
  testPatterns: DEFAULT_TEST_PATTERNS,
  testTargetPatterns: DEFAULT_TEST_TARGET_PATTERNS,
});

test("classifier separates tests, sources and noise", () => {
  assert.equal(classifier.kind("tests/test_cli.py"), "test");
  assert.equal(classifier.kind("tests/fixtures/sample.md"), "test");
  assert.equal(classifier.kind("src/app/widget.test.tsx"), "test");
  assert.equal(classifier.kind("lib/sorter_test.dart"), "test");
  assert.equal(classifier.kind("src/toml_tidy/sorter.py"), "source");
  assert.equal(classifier.kind("pyproject.toml"), "source");
  assert.equal(classifier.kind("README.md"), "ignored");
  assert.equal(classifier.kind("uv.lock"), "ignored");
  assert.equal(classifier.kind(".github/workflows/ci.yml"), "ignored");
});

test("only runnable test files become test targets", () => {
  assert.equal(classifier.isTestTarget("tests/test_cli.py"), true);
  assert.equal(classifier.isTestTarget("tests/conftest.py"), false);
  assert.equal(classifier.isTestTarget("tests/fixtures/input.toml"), false);
  assert.equal(classifier.isTestTarget("src/a.spec.ts"), true);
  assert.equal(classifier.isTestTarget("tests/cli.rs"), true);
  assert.equal(classifier.isTestTarget("src/lib.rs"), false);
});

test("prompt drops the pull request number and trailers", () => {
  const prompt = buildPrompt(
    "fix(cli): reject directories (#42)",
    "A directory path crashed the reader.\n\nCo-authored-by: Someone <s@example.com>\nRefs #40",
  );
  assert.match(prompt, /fix\(cli\): reject directories\n/);
  assert.match(prompt, /A directory path crashed the reader\./);
  assert.doesNotMatch(prompt, /#42|Co-authored-by|Refs/);
  const prose = buildPrompt(
    "fix: x",
    "Fixes the crash when the file is empty.\nCloses #9",
  );
  assert.match(prose, /Fixes the crash when the file is empty\./);
  assert.doesNotMatch(prose, /Closes/);
});

test("parseNameStatus reads NUL-separated entries, including odd paths", () => {
  const text = "M\0src/a.py\0A\0tests/test a\tb.py\0D\0old.py\0R100\0x\0";
  assert.deepEqual(parseNameStatus(text), [
    { path: "src/a.py", status: "M" },
    { path: "tests/test a\tb.py", status: "A" },
    { path: "old.py", status: "D" },
  ]);
  assert.deepEqual(parseNameStatus(""), []);
});

test("buildArgs drops the model flag when no model is requested", () => {
  const plain = buildArgs(resolveAgent("codex"), "do it", "/tmp/x");
  assert.equal(plain.includes("--model"), false);
  assert.deepEqual(plain.slice(-3), ["-C", "/tmp/x", "do it"]);
  const pinned = buildArgs(
    resolveAgent("claude:claude-sonnet-5-6"),
    "do it",
    "/tmp/x",
  );
  assert.deepEqual(pinned.slice(-2), ["--model", "claude-sonnet-5-6"]);
  assert.equal(pinned[1], "do it");
  assert.throws(() => resolveAgent("nope"), /Unknown agent/);
  assert.equal(PRESETS["claude"]?.parser, "claude-json");
});

test("parseClaude reads cost, tokens and every model that answered", () => {
  const stdout = JSON.stringify([
    { subtype: "init", type: "system" },
    {
      is_error: false,
      modelUsage: { "claude-opus-5-6": {}, "claude-haiku-5-5": {} },
      num_turns: 4,
      subtype: "success",
      total_cost_usd: 0.62,
      type: "result",
      usage: {
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 1000,
        input_tokens: 6,
        output_tokens: 397,
      },
    },
  ]);
  const usage = parseClaude(stdout);
  assert.deepEqual(usage.models, ["claude-haiku-5-5", "claude-opus-5-6"]);
  assert.equal(usage.costUsd, 0.62);
  assert.equal(usage.inputTokens, 1106);
  assert.equal(usage.outputTokens, 397);
  assert.equal(usage.error, undefined);
  assert.equal(parseClaude("not json").error, "no result event in output");
});

test("parseCodex sums usage over turns and reports a failed turn", () => {
  const ok = [
    '{"type":"thread.started","thread_id":"x"}',
    "Reading additional input from stdin.",
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":7}}',
  ].join("\n");
  const usage = parseCodex(ok);
  assert.equal(usage.inputTokens, 100);
  assert.equal(usage.cachedInputTokens, 40);
  assert.equal(usage.outputTokens, 7);
  assert.equal(usage.error, undefined);
  assert.equal(parseCodex("").error, "no completed turn in output");
  assert.equal(
    parseCodex('{"type":"turn.failed","error":{"message":"usage limit"}}')
      .error,
    "usage limit",
  );
});

test("parseAgy reads the single result object", () => {
  const stdout = JSON.stringify({
    num_turns: 1,
    status: "SUCCESS",
    usage: {
      cache_read_tokens: 64835,
      input_tokens: 30381,
      output_tokens: 556,
      thinking_tokens: 311,
    },
  });
  const usage = parseAgy(stdout);
  assert.equal(usage.inputTokens, 95216);
  assert.equal(usage.cachedInputTokens, 64835);
  assert.equal(usage.outputTokens, 867);
  assert.equal(usage.turns, 1);
  assert.equal(usage.error, undefined);
  assert.equal(parseAgy(JSON.stringify({ status: "ERROR" })).error, "ERROR");
  assert.equal(parseAgy("not json").error, "no JSON result in output");
  assert.deepEqual(
    buildArgs(resolveAgent("agy"), "do it", "/tmp/x").slice(0, 2),
    ["-p", "do it"],
  );
});

test("parseOpencode sums the step_finish events", () => {
  const stdout = [
    '{"type":"step_start","part":{"type":"step-start"}}',
    '{"type":"step_finish","part":{"cost":0,"tokens":{"input":100,"output":30,"reasoning":10,"cache":{"read":50,"write":0}}}}',
    '{"type":"step_finish","part":{"cost":0.25,"tokens":{"input":5,"output":1,"reasoning":0,"cache":{"read":0,"write":0}}}}',
  ].join("\n");
  const usage = parseOpencode(stdout);
  assert.equal(usage.inputTokens, 155);
  assert.equal(usage.cachedInputTokens, 50);
  assert.equal(usage.outputTokens, 41);
  assert.equal(usage.costUsd, 0.25);
  assert.equal(usage.turns, 2);
  assert.equal(parseOpencode("").error, "no finished step in output");
});

test("configuredCodexModel reads the root table only", () => {
  const dir = mkdtempSync(join(tmpdir(), "homefield-codex-"));
  try {
    const path = join(dir, "config.toml");
    assert.equal(configuredCodexModel(path), undefined);
    writeFileSync(
      path,
      'approval = "never"\nmodel = "top"\n\n[profiles.fast]\nmodel = "inner"\n',
    );
    assert.equal(configuredCodexModel(path), "top");
    writeFileSync(
      path,
      'approval = "never"\n\n[profiles.fast]\nmodel = "inner"\n',
    );
    assert.equal(configuredCodexModel(path), undefined);
    writeFileSync(path, "model = 'quoted'\n");
    assert.equal(configuredCodexModel(path), "quoted");
    // Lines that start with `[` and are not table headers.
    writeFileSync(
      path,
      'matrix = [\n[1, 2],\n]\nnote = """\n[draft] text\n"""\nmodel = "late"\n',
    );
    assert.equal(configuredCodexModel(path), "late");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("patchStats counts changed lines by kind of file", () => {
  const patch = [
    "diff --git a/src/app.py b/src/app.py",
    "index 1..2 100644",
    "--- a/src/app.py",
    "+++ b/src/app.py",
    "@@ -1,2 +1,3 @@",
    " keep",
    "-old",
    "+new",
    "+more",
    "diff --git a/tests/test_app.py b/tests/test_app.py",
    "--- a/tests/test_app.py",
    "+++ b/tests/test_app.py",
    "@@ -0,0 +1 @@",
    "+assert True",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-a",
    "+b",
  ].join("\n");
  assert.deepEqual(patchStats(patch, classifier), {
    sourceLines: 3,
    testLines: 1,
  });
});

test("sizeRatios uses passing runs only", () => {
  const base = {
    agentMs: 1,
    agentVersion: "1",
    diff: { added: 0, deleted: 0, files: 1 },
    finishedAt: "",
    startedAt: "2026-12-24T00:00:00Z",
    testExit: 0,
    testTail: "",
    trial: 1,
    usage: { models: [] },
  };
  const runs: RunRecord[] = [
    { ...base, agent: "a", outcome: "pass", runId: "r1", task: "t1" },
    { ...base, agent: "a", outcome: "fail", runId: "r2", task: "t2" },
  ];
  const tasks = [
    { id: "t1", sourceLines: 10 },
    { id: "t2", sourceLines: 10 },
  ] as Task[];
  const ratios = sizeRatios({
    runs,
    sourceLinesByRun: { r1: 25, r2: 900 },
    tasks,
  });
  assert.equal(ratios.get("a"), 2.5);
});

test("failureLine prefers the line that names the failure", () => {
  const tail =
    "collected 9 items\nFAILED tests/test_cli.py::test_x - TimeoutExpired\n1 failed, 8 passed";
  assert.equal(
    failureLine(tail),
    "FAILED tests/test_cli.py::test_x - TimeoutExpired",
  );
  assert.equal(failureLine("only line"), "only line");
  assert.equal(failureLine(""), "");
});

test("fold treats case variants of a path as one", () => {
  assert.equal(fold("Tests/Stra\u1e9ee.py"), fold("tests/strasse.py"));
  assert.equal(fold("tests/stra\u00dfe.py"), fold("TESTS/STRASSE.PY"));
  assert.equal(fold("te\u017ft/a.py"), fold("test/a.py"));
});

test("namesPath matches the repository path and not a longer sibling", () => {
  assert.equal(namesPath("git -C /code/merry log", "/code/merry"), true);
  assert.equal(namesPath("cat /code/merry/lib/a.dart", "/code/merry"), true);
  assert.equal(namesPath("ls /code/merry-worktrees", "/code/merry"), false);
  assert.equal(
    namesPath("ls /code/merry.bak /code/merry", "/code/merry"),
    true,
  );
  assert.equal(namesPath("nothing here", "/code/merry"), false);
});

test("detect picks the runner and the test files that fit the project", () => {
  const dir = mkdtempSync(join(tmpdir(), "homefield-detect-"));
  const project = (files: Record<string, string>) => {
    rmSync(dir, { force: true, recursive: true });
    mkdirSync(dir);
    for (const [name, body] of Object.entries(files))
      writeFileSync(join(dir, name), body);
    return detect(dir);
  };
  try {
    const plain = project({
      "pyproject.toml": "[project]\nname = 'x'\n",
      "uv.lock": "",
    });
    assert.equal(plain?.test, "uv run --quiet python -m unittest discover");
    const withPytest = project({
      "pyproject.toml": "[dependency-groups]\ndev = ['pytest>=8']\n",
      "uv.lock": "",
    });
    assert.equal(withPytest?.test, "uv run --quiet pytest -q -x {files}");
    const noUv = project({
      "pyproject.toml": "[project]\n",
      "requirements-dev.txt": "pytest\n",
    });
    assert.equal(noUv?.test, "python3 -m pytest -q -x {files}");
    assert.equal(
      project({ "setup.py": "" })?.test,
      "python3 -m unittest discover",
    );

    const dart = project({ "pubspec.yaml": "name: x\n" });
    assert.deepEqual(dart?.targets, [String.raw`_test\.dart$`]);

    const built = project({
      "package.json": JSON.stringify({
        scripts: {
          build: "tsc",
          "test:unit": "pnpm build && node --test test/*.mjs",
        },
      }),
      "pnpm-lock.yaml": "",
    });
    assert.equal(built?.test, "pnpm run build && node --test {files}");
    const direct = project({
      "package.json": JSON.stringify({
        scripts: { build: "next build", test: "node --test test/*.ts" },
      }),
      "pnpm-lock.yaml": "",
    });
    assert.equal(direct?.test, "node --test {files}");
    assert.equal(project({ "README.md": "" }), null);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("the memo recommends a switch only when the paired test supports it", () => {
  const make = (agent: string, task: string, pass: boolean): RunRecord => ({
    agent,
    agentMs: 60_000,
    agentVersion: "1",
    diff: { added: 1, deleted: 0, files: 1 },
    finishedAt: "",
    mode: "spec",
    outcome: pass ? "pass" : "fail",
    runId: `${agent}-${task}`,
    startedAt: "2026-12-24T00:00:00Z",
    task,
    testExit: pass ? 0 : 1,
    testTail: "",
    trial: 1,
    usage: { models: [] },
  });
  const base = {
    generatedAt: new Date("2026-12-25T00:00:00Z"),
    repoName: "api",
    tasks: [],
    windowDays: 7,
  };
  const close: RunRecord[] = [];
  const far: RunRecord[] = [];
  for (let i = 0; i < 12; i += 1) {
    close.push(make("old", `t${i}`, i !== 0), make("new", `t${i}`, true));
    far.push(make("old", `t${i}`, i < 2), make("new", `t${i}`, true));
  }
  const quiet = renderMemo({ ...base, runs: close }, "old");
  assert.match(quiet, /no difference in solved tasks/);
  assert.match(quiet, /\| old \(current\) \| 11 of 12 \|/);
  assert.doesNotMatch(quiet, /favors a switch/);

  const loud = renderMemo({ ...base, runs: far }, "old");
  assert.match(
    loud,
    /favors a switch from old to new: it solved 10 tasks that old did not, against 0/,
  );

  const keep = renderMemo({ ...base, runs: far }, "new");
  assert.match(keep, /favors keeping new/);

  assert.match(
    renderMemo({ ...base, runs: [make("solo", "t1", true)] }),
    /not enough runs/,
  );

  // The memo describes the mode of its runs, not always the one with tests.
  assert.match(quiet, /had the failing tests of the original commit/);
  const blind = renderMemo(
    { ...base, runs: close.map((run) => ({ ...run, mode: "blind" as const })) },
    "old",
  );
  assert.doesNotMatch(blind, /had the failing tests/);
  assert.match(blind, /only the commit message/);
});

test("a line of runs.jsonl that is cut off does not stop every command", () => {
  const dir = mkdtempSync(join(tmpdir(), "homefield-store-"));
  try {
    const store = new Store(dir);
    const record = (runId: string) =>
      JSON.stringify({ outcome: "pass", runId });
    // The last append was cut off, and one line in the middle is damaged.
    writeFileSync(
      join(dir, "runs.jsonl"),
      `${record("a")}\n{"outcome": "pa\n${record("b")}\n{"outcome":`,
    );
    assert.deepEqual(
      store.loadRuns().map((run) => run.runId),
      ["a", "b"],
    );
    writeFileSync(join(dir, "tasks.json"), "[{");
    assert.throws(() => store.loadTasks(), /tasks\.json: /);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("scrubPaths hides the home directory and the sandbox directory", () => {
  const text =
    'File "/Users/someone/.local/lib/x.py", line 3\n/private/var/folders/3d/abc_1/T/homefield-Ab12Cd/repo/tests/test_a.py:9\n/tmp/homefield-grade-Zz9/repo/a.js';
  assert.equal(
    scrubPaths(text, "/Users/someone"),
    'File "~/.local/lib/x.py", line 3\n<tmp>/repo/tests/test_a.py:9\n<tmp>/repo/a.js',
  );
  assert.equal(scrubPaths("nothing to hide", "/"), "nothing to hide");
  assert.equal(
    scrubPaths(
      "/private/var/folders/3d/abc_1/T/pytest-of-someone/pytest-4/x and /private/var/folders/3d/abc_1...",
      "/Users/someone",
      "someone",
    ),
    // The dots of a shortened path go with it.
    "<tmp>/pytest-of-user/pytest-4/x and <tmp>",
  );
});

test("parseArgs handles the three flag forms", () => {
  const parsed = parseArgs(
    ["mine", "--repo", "x", "--scan=5", "--open", "--agents", "a,b"],
    ["open"],
  );
  assert.deepEqual(parsed.positional, ["mine"]);
  assert.equal(parsed.flags.get("repo"), "x");
  assert.equal(parsed.flags.get("scan"), "5");
  assert.equal(parsed.flags.get("open"), true);
  assert.equal(parsed.flags.get("agents"), "a,b");
});

test("plan alternates which agent goes first", () => {
  const tasks = [{ id: "t1" }, { id: "t2" }] as Task[];
  const agents = [resolveAgent("claude"), resolveAgent("codex")];
  const order = plan(tasks, agents, 1).map(
    (i) => `${i.task.id}:${i.agent.name}`,
  );
  assert.deepEqual(order, ["t1:codex", "t1:claude", "t2:claude", "t2:codex"]);
});

test("verdict does not name a winner on thin evidence", () => {
  const make = (agent: string, task: string, pass: boolean): RunRecord => ({
    agent,
    agentMs: 1,
    agentVersion: "1",
    diff: { added: 0, deleted: 0, files: 1 },
    finishedAt: "",
    outcome: pass ? "pass" : "fail",
    runId: `${agent}${task}`,
    startedAt: "2026-12-24T00:00:00Z",
    task,
    testExit: 0,
    testTail: "",
    trial: 1,
    usage: { models: [] },
  });
  const runs = [
    make("a", "t1", true),
    make("a", "t2", true),
    make("b", "t1", true),
    make("b", "t2", false),
  ];
  const text = verdict(summarize(runs), pairwise(runs));
  assert.match(text, /too few to call a winner/);
});
