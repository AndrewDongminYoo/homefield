import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { specPrompt } from "../src/classify.ts";
import { loadConfig } from "../src/config.ts";
import {
  DEFAULT_MINE_OPTIONS,
  findCandidates,
  validateTask,
} from "../src/mine.ts";
import { renderHtml } from "../src/report.ts";
import { execute } from "../src/runner.ts";
import { safeTarget } from "../src/sandbox.ts";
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
  writeFileSync(
    join(repo, "calc.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n",
  );
  writeFileSync(
    join(repo, "test", "add.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../calc.mjs";\ntest("add", () => assert.equal(add(2, 3), 5));\n',
  );
  // A shared helper that the second commit does not change.
  writeFileSync(join(repo, "test", "helper.mjs"), "export const six = 6;\n");
  // A test file next to the source, outside the test directory.
  writeFileSync(
    join(repo, "unit.test.mjs"),
    'import { test } from "node:test";\ntest("unit", () => {});\n',
  );
  git("add", "-A");
  git("commit", "-q", "-m", "feat: add");

  writeFileSync(
    join(repo, "calc.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n\nexport function mul(a, b) {\n  return a * b;\n}\n",
  );
  writeFileSync(
    join(repo, "test", "mul.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { mul } from "../calc.mjs";\nimport { six } from "./helper.mjs";\ntest("mul", () => assert.equal(mul(2, 3), six));\n',
  );
  git("add", "-A");
  git(
    "commit",
    "-q",
    "-m",
    "feat: add mul (#7)",
    "-m",
    "Multiply two numbers.",
  );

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
  assert.match(
    readFileSync(join(data, good.patch), "utf8"),
    /export function mul/,
  );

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
        'mkdir -p test && printf \'import { test } from "node:test";\\ntest("ok", () => {});\\n\' > test/mul.test.mjs',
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

test("an agent cannot pass by editing a test helper that the commit left alone", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const record = await execute(
    {
      agent: shellAgent(
        "helper-cheat",
        "printf '\\nexport function mul(a, b) { return a + b; }\\n' >> calc.mjs; echo 'export const six = 5;' > test/helper.mjs",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(record.outcome, "fail", record.testTail);
});

test("an agent that commits its own work is still graded", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const record = await execute(
    {
      agent: shellAgent(
        "committer",
        "printf '\\nexport function mul(a, b) { return a * b; }\\n' >> calc.mjs; git add -A; git -c user.name=a -c user.email=a@b.c commit -q -m done",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(record.outcome, "pass", record.testTail);
  assert.equal(record.diff.files, 1);
});

test("a harness failure is recorded as not graded and does not throw", async () => {
  const config = { ...loadConfig(repo), setup: "exit 7" };
  const store = new Store(data);
  const record = await execute(
    { agent: shellAgent("never", "true"), task, trial: 1 },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(record.outcome, "setup-error");
  const broken = await execute(
    {
      agent: shellAgent("never", "true"),
      task: { ...task, parent: "0".repeat(40) },
      trial: 1,
    },
    loadConfig(repo),
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(broken.outcome, "grade-error");
});

test("a change that breaks setup is a failure, and a broken harness is not", async () => {
  const store = new Store(data);
  // Setup fails only when the agent's marker file is there.
  const fragile = { ...loadConfig(repo), setup: "test ! -f broke-setup" };
  const record = await execute(
    {
      agent: shellAgent(
        "breaker",
        "printf '\\nexport function mul(a, b) { return a * b; }\\n' >> calc.mjs; touch broke-setup",
      ),
      task,
      trial: 1,
    },
    fragile,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(record.outcome, "fail", record.testTail);
});

test("a change that kills its own test run is a failure, not a missing verdict", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const record = await execute(
    {
      agent: shellAgent(
        "suicide",
        "printf '\\nprocess.kill(process.ppid, \"SIGKILL\");\\nexport function mul(a, b) { return a * b; }\\n' >> calc.mjs",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(record.outcome, "fail", record.testTail);
});

const MUL = "printf '\\nexport function mul(a, b) { return a * b; }\\n'";

async function gradeAgent(name: string, script: string) {
  return execute(
    { agent: shellAgent(name, script), task, trial: 1 },
    loadConfig(repo),
    new Store(data),
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
}

test("a repository that the agent creates inside the checkout does not end the grading", async () => {
  // Scaffolding tools run `git init` in a new directory. Without a commit,
  // `git add` stops on that directory.
  const empty = await gradeAgent(
    "nested-empty",
    `${MUL} >> calc.mjs; git init -q scratch`,
  );
  assert.equal(empty.outcome, "pass", empty.testTail);

  // With a commit, the directory would be recorded as a link to a commit and
  // its files would never reach the grading directory.
  const committed = await gradeAgent(
    "nested-commit",
    `mkdir lib && cd lib && git init -q && ${MUL} > mul.mjs && git add -A && git -c user.name=a -c user.email=a@b.c commit -q -m lib && cd .. && printf '\\nexport { mul } from "./lib/mul.mjs";\\n' >> calc.mjs`,
  );
  assert.equal(committed.outcome, "pass", committed.testTail);
  assert.equal(committed.diff.files, 2);
});

test("a directory that the agent puts where a test file was does not end the grading", async () => {
  const record = await gradeAgent(
    "test-path-dir",
    `${MUL} >> calc.mjs; rm unit.test.mjs; mkdir unit.test.mjs; echo x > unit.test.mjs/x.js`,
  );
  assert.equal(record.outcome, "pass", record.testTail);
});

test("a change that the harness cannot record is a failure, not a missing verdict", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can read a file without permissions");
    return;
  }
  // `git add` cannot read the file, so the tree after the agent has no record.
  const record = await gradeAgent(
    "unreadable",
    `${MUL} >> calc.mjs; echo x > locked.txt; chmod 000 locked.txt`,
  );
  assert.equal(record.outcome, "fail", record.testTail);
  assert.match(record.testTail, /git add/);
});

test("the ignore file of the user's account does not hide the agent's files", async () => {
  // git reads $XDG_CONFIG_HOME/git/ignore also when the global configuration
  // file is switched off.
  const account = mkdtempSync(join(tmpdir(), "homefield-account-"));
  const previous = process.env["XDG_CONFIG_HOME"];
  try {
    mkdirSync(join(account, "git"));
    writeFileSync(join(account, "git", "ignore"), "*.local.mjs\n");
    process.env["XDG_CONFIG_HOME"] = account;
    const record = await gradeAgent(
      "ignored-name",
      `${MUL} > mul.local.mjs; printf '\\nexport { mul } from "./mul.local.mjs";\\n' >> calc.mjs`,
    );
    assert.equal(record.outcome, "pass", record.testTail);
    assert.equal(record.diff.files, 2);
  } finally {
    if (previous === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = previous;
    rmSync(account, { force: true, recursive: true });
  }
});

test("a tracked file that an ignore rule matches reaches the grading directory", async () => {
  const ignoring = mkdtempSync(join(tmpdir(), "homefield-ignored-"));
  const previous = repo;
  try {
    repo = ignoring;
    git("init", "-q", "-b", "main");
    mkdirSync(join(ignoring, "test"));
    writeFileSync(
      join(ignoring, "homefield.json"),
      JSON.stringify({ setup: null, test: "node --test {files}" }),
    );
    writeFileSync(join(ignoring, ".gitignore"), "*.gen.mjs\n");
    // Tracked by force although the ignore rule matches it.
    writeFileSync(join(ignoring, "base.gen.mjs"), "export const base = 2;\n");
    writeFileSync(join(ignoring, "calc.mjs"), "export const one = 1;\n");
    git("add", "-A");
    git("add", "-f", "base.gen.mjs");
    git("commit", "-q", "-m", "feat: base");
    writeFileSync(
      join(ignoring, "calc.mjs"),
      'import { base } from "./base.gen.mjs";\nexport const one = 1;\nexport function twice(a) {\n  return a * base;\n}\n',
    );
    writeFileSync(
      join(ignoring, "test", "twice.test.mjs"),
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { twice } from "../calc.mjs";\ntest("twice", () => assert.equal(twice(4), 8));\n',
    );
    git("add", "-A");
    git("commit", "-q", "-m", "feat: twice");
    const config = loadConfig(ignoring);
    const [found] = await findCandidates(ignoring, config, {
      ...DEFAULT_MINE_OPTIONS,
      minSourceLines: 1,
    });
    assert.ok(found);
    assert.equal(
      (await validateTask(ignoring, config, found, 60_000)).failToPass,
      true,
    );
    const record = await execute(
      {
        agent: shellAgent(
          "uses-base",
          "printf 'import { base } from \"./base.gen.mjs\";\\nexport const one = 1;\\nexport function twice(a) { return a * base; }\\n' > calc.mjs",
        ),
        task: found,
        trial: 1,
      },
      config,
      new Store(data),
      { agentTimeoutMs: 30_000, repo: ignoring, testTimeoutMs: 60_000 },
    );
    assert.equal(record.outcome, "pass", record.testTail);
    assert.equal(record.diff.files, 1);
  } finally {
    repo = previous;
    rmSync(ignoring, { force: true, recursive: true });
  }
});

test("the sandbox holds no history of the target commit", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const probe = await execute(
    {
      agent: shellAgent(
        "probe",
        "git log --format=%s > history.txt; git count-objects -v >> history.txt",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.ok(probe.patch);
  const patch = readFileSync(join(data, probe.patch), "utf8");
  assert.match(patch, /\+start/);
  assert.doesNotMatch(patch, /add mul/);
});

test("spec mode shows the tests to the agent and blind mode hides them", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const peek = shellAgent("peek", "ls test > seen.txt");
  const seen = async (mode: "blind" | "spec") => {
    const record = await execute(
      { agent: peek, task, trial: 1 },
      config,
      store,
      {
        agentTimeoutMs: 30_000,
        mode,
        repo,
        testTimeoutMs: 60_000,
      },
    );
    assert.equal(record.mode, mode);
    assert.ok(record.patch);
    return readFileSync(join(data, record.patch), "utf8");
  };
  assert.match(await seen("spec"), /\+mul\.test\.mjs/);
  assert.doesNotMatch(await seen("blind"), /mul\.test\.mjs/);
});

test("the spec prompt names the tests and how to run them", () => {
  const prompt = specPrompt(
    task.prompt,
    task.testTargets,
    "node --test 'test/mul.test.mjs'",
  );
  assert.match(prompt, /test\/mul\.test\.mjs/);
  assert.match(prompt, /Run them with: node --test/);
  assert.doesNotMatch(prompt, /Hidden tests/);
  assert.match(task.prompt, /Hidden tests/);
});

test("the test overlay refuses paths that leave the sandbox", () => {
  const dir = mkdtempSync(join(tmpdir(), "homefield-safe-"));
  const outside = mkdtempSync(join(tmpdir(), "homefield-outside-"));
  try {
    assert.throws(() => safeTarget(dir, "../escape.txt"), /Unsafe path/);
    assert.throws(() => safeTarget(dir, "a/../../escape.txt"), /Unsafe path/);
    assert.throws(() => safeTarget(dir, "/etc/passwd"), /Unsafe path/);
    symlinkSync(outside, join(dir, "test"));
    assert.throws(() => safeTarget(dir, "test/mul.test.mjs"), /symbolic link/);
    mkdirSync(join(dir, "inside"));
    symlinkSync(join(dir, "inside"), join(dir, "alias"));
    assert.throws(() => safeTarget(dir, "alias/file.txt"), /symbolic link/);
    assert.ok(safeTarget(dir, "new/dir/file.txt").endsWith("new/dir/file.txt"));
  } finally {
    rmSync(dir, { force: true, recursive: true });
    rmSync(outside, { force: true, recursive: true });
  }
});

test("a symbolic link left at a test path is replaced, not written through", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const victim = join(data, "victim.txt");
  writeFileSync(victim, "untouched\n");
  const record = await execute(
    {
      agent: shellAgent(
        "linker",
        `rm -f test/mul.test.mjs && ln -s '${victim}' test/mul.test.mjs`,
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(readFileSync(victim, "utf8"), "untouched\n");
  assert.equal(record.outcome, "fail");
});

test("replacing the test directory with a link does not capture the tests", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const record = await execute(
    {
      agent: shellAgent(
        "dir-swap",
        "printf '\\nexport function mul(a, b) { return a + b; }\\n' >> calc.mjs; mkdir evil; echo 'export const six = 5;' > evil/helper.mjs; rm -rf test; ln -s evil test",
      ),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.equal(record.outcome, "fail", record.testTail);
});

test("a process that the agent leaves behind does not hang the run", async () => {
  const config = loadConfig(repo);
  const store = new Store(data);
  const started = Date.now();
  const record = await execute(
    {
      agent: shellAgent("leaver", "echo x >> calc.mjs; (sleep 60 &) ; exit 0"),
      task,
      trial: 1,
    },
    config,
    store,
    { agentTimeoutMs: 30_000, repo, testTimeoutMs: 60_000 },
  );
  assert.ok(Date.now() - started < 20_000, "the run waited for the orphan");
  assert.notEqual(record.outcome, "timeout");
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

test("nightly mines, runs, numbers the trials and writes a dated report", () => {
  const home = mkdtempSync(join(tmpdir(), "homefield-night-"));
  try {
    // A custom agent from the repository's own configuration stands in for a model.
    writeFileSync(
      join(repo, "homefield.json"),
      JSON.stringify({
        agents: {
          good: {
            args: [
              "-c",
              "printf '\\nexport function mul(a, b) { return a * b; }\\n' >> calc.mjs",
            ],
            command: "/bin/sh",
            name: "good",
            parser: "text",
          },
        },
        setup: null,
        test: "node --test {files}",
      }),
    );
    const portfolio = join(home, "portfolio.json");
    writeFileSync(
      portfolio,
      JSON.stringify({
        agents: "good",
        reportDir: join(home, "reports"),
        repos: [repo],
        tasks: 1,
      }),
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOMEFIELD_HOME: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
    };
    delete env["HOMEFIELD_LICENSE"];
    delete env["NODE_TEST_CONTEXT"];
    const night = () =>
      execFileSync(
        process.execPath,
        ["src/cli.ts", "nightly", "--portfolio", portfolio],
        {
          encoding: "utf8",
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    night();
    night();
    const [dataDir] = readdirSync(join(home, "data"));
    const runs = readFileSync(
      join(home, "data", dataDir!, "runs.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { outcome: string; trial: number });
    assert.deepEqual(
      runs.map((r) => [r.outcome, r.trial]),
      [
        ["pass", 1],
        ["pass", 2],
      ],
    );
    const reports = readdirSync(join(home, "reports"));
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /^homefield-\d{4}-\d{2}-\d{2}\.html$/);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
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
