import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { specPrompt } from "../src/classify.ts";
import { loadConfig } from "../src/config.ts";
import { DEFAULT_MINE_OPTIONS, findCandidates, validateTask } from "../src/mine.ts";
import { renderHtml } from "../src/report.ts";
import { execute } from "../src/runner.ts";
import { Store } from "../src/store.ts";
import type { AgentSpec, Task } from "../src/types.ts";

// The whole pipeline against a real git repository, with shell scripts in the
// place of the agents. No model is called.

let repo = "";
let data = "";
let task: Task;

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_AUTHOR_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

function shellAgent(name: string, script: string): AgentSpec {
  return { args: ["-c", script], command: "/bin/sh", name, parser: "text" };
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), "homefield-fixture-"));
  data = mkdtempSync(join(tmpdir(), "homefield-data-"));
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, "test"));
  writeFileSync(
    join(repo, "homefield.json"),
    JSON.stringify({ setup: null, test: "node --test {files}" }),
  );
  writeFileSync(join(repo, "calc.mjs"), "export function add(a, b) {\n  return a + b;\n}\n");
  writeFileSync(
    join(repo, "test", "add.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../calc.mjs";\ntest("add", () => assert.equal(add(2, 3), 5));\n',
  );
  git("add", "-A");
  git("commit", "-q", "-m", "feat: add");

  writeFileSync(
    join(repo, "calc.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n",
  );
  writeFileSync(
    join(repo, "test", "mul.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { mul } from "../calc.mjs";\ntest("mul", () => assert.equal(mul(2, 3), 6));\n',
  );
  git("add", "-A");
  git("commit", "-q", "-m", "feat: add mul (#7)", "-m", "Multiply two numbers.");

  writeFileSync(join(repo, "README.md"), "docs only\n");
  git("add", "-A");
  git("commit", "-q", "-m", "docs: readme");
});

after(() => {
  rmSync(repo, { force: true, recursive: true });
  rmSync(data, { force: true, recursive: true });
});

test("mine finds the one commit that changes source and tests, and validates it", async () => {
  const config = loadConfig(repo);
  const candidates = await findCandidates(repo, config, {
    ...DEFAULT_MINE_OPTIONS,
    minSourceLines: 1,
  });
  // The first commit has no parent tree to start from in this fixture's
  // terms: it is a root commit, so it has zero parents and is skipped.
  assert.equal(candidates.length, 1);
  task = candidates[0]!;
  assert.equal(task.subject, "feat: add mul (#7)");
  assert.deepEqual(task.testTargets, ["test/mul.test.mjs"]);
  assert.deepEqual(task.sourceFiles, ["calc.mjs"]);
  assert.doesNotMatch(task.prompt, /#7/);
  const validation = await validateTask(repo, config, task, 60_000);
  assert.equal(validation.failToPass, true, JSON.stringify(validation));
  task.validation = validation;
});

test("a correct change passes, a wrong one fails, and an idle agent is no-change", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const options = { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 };
  const good = await execute(
    {
      agent: shellAgent(
        "good",
        "printf '\\nexport function mul(a, b) { return a * b; }\\n' >> calc.mjs",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    options,
  );
  assert.equal(good.outcome, "pass", good.testTail);
  assert.equal(good.diff.files, 1);
  assert.ok(good.patch && existsSync(join(data, good.patch)));
  assert.match(readFileSync(join(data, good.patch), "utf8"), /export function mul/);

  const wrong = await execute(
    {
      agent: shellAgent(
        "wrong",
        "printf '\\nexport function mul(a, b) { return a + b; }\\n' >> calc.mjs",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    options,
  );
  assert.equal(wrong.outcome, "fail");

  const idle = await execute(
    { agent: shellAgent("idle", "true"), task, trial: 1 },
    config,
    store,
    options,
  );
  assert.equal(idle.outcome, "no-change");

  for (const record of [good, wrong, idle]) store.appendRun(record);
  assert.equal(store.loadRuns().length, 3);
});

test("an agent cannot pass by rewriting the tests", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const cheat = await execute(
    {
      agent: shellAgent(
        "cheat",
        "mkdir -p test && printf 'import { test } from \"node:test\";\\ntest(\"ok\", () => {});\\n' > test/mul.test.mjs",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(cheat.outcome, "fail");
});

test("the sandbox holds no history of the target commit", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const probe = await execute(
    {
      agent: shellAgent("probe", "git log --format=%s > history.txt; git count-objects -v >> history.txt"),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.ok(probe.patch);
  const patch = readFileSync(join(data, probe.patch), "utf8");
  assert.match(patch, /\+baseline/);
  assert.doesNotMatch(patch, /add mul/);
});

test("spec mode shows the tests to the agent and blind mode hides them", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const peek = shellAgent("peek", "ls test > seen.txt");
  const seen = async (mode: "blind" | "spec") => {
    const record = await execute({ agent: peek, task, trial: 1 }, config, store, {
      agentTimeoutMs: 30_000,
      mode,
      repo,
      testTimeoutMs: 60_000,
    });
    assert.equal(record.mode, mode);
    assert.ok(record.patch);
    return readFileSync(join(data, record.patch), "utf8");
  };
  assert.match(await seen("spec"), /\+mul\.test\.mjs/);
  assert.doesNotMatch(await seen("blind"), /mul\.test\.mjs/);
});

test("the spec prompt names the tests and how to run them", () => {
  const prompt = specPrompt(task.prompt, task.testTargets, "node --test 'test/mul.test.mjs'");
  assert.match(prompt, /test\/mul\.test\.mjs/);
  assert.match(prompt, /Run them with: node --test/);
  assert.doesNotMatch(prompt, /Hidden tests/);
  assert.match(task.prompt, /Hidden tests/);
});

test("an agent that runs past the limit is recorded as a timeout", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const slow = await execute(
    { agent: shellAgent("slow", "sleep 30"), task, trial: 1 },
    config,
    store,
    { agentTimeoutMs: 500, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(slow.outcome, "timeout");
  assert.ok(slow.agentMs < 10_000);
});

test("the report renders the recorded runs", () => {
  const store = new Store(data);
  const html = renderHtml({
    generatedAt: new Date("2026-12-24T12:00:00Z"),
    repoName: "fixture <repo>",
    runs: store.loadRuns(),
    tasks: [task],
    windowDays: 7,
  });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /fixture &lt;repo&gt;/);
  assert.match(html, /feat: add mul/);
  assert.match(html, /chip pass/);
  assert.match(html, /chip fail/);
});
