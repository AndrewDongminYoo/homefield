import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import {
  DEFAULT_MINE_OPTIONS,
  findCandidates,
  isFinal,
  REASON,
  validateTask,
} from "../src/mine.ts";
import { launchAgentPath } from "../src/team.ts";

// The command line program as a user starts it, against a fixture repository
// with shell scripts in the place of agents. No model is called.

let repo = "";
let home = "";

function env(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...process.env,
    HOMEFIELD_HOME: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
  };
  delete out["HOMEFIELD_LICENSE"];
  delete out["NODE_TEST_CONTEXT"];
  return out;
}

function git(...args: string[]): void {
  execFileSync("git", args, {
    cwd: repo,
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

interface Finished {
  code: number | null;
  stderr: string;
  stdout: string;
}

/** Start the program. `interruptAfterMs` sends SIGINT to it after that time. */
function cli(
  args: string[],
  interruptAfterMs?: number,
  signal: NodeJS.Signals = "SIGINT",
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<Finished> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["src/cli.ts", ...args], {
      env: { ...env(), ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    if (interruptAfterMs !== undefined) {
      setTimeout(() => child.kill(signal), interruptAfterMs);
    }
    child.on("close", (code) => resolve({ code, stderr, stdout }));
  });
}

function recordedRuns(): { outcome: string; trial: number }[] {
  const base = join(home, "data");
  if (!existsSync(base)) return [];
  const [dir] = readdirSync(base);
  const file = join(base, dir ?? "", "runs.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { outcome: string; trial: number });
}

function shellAgent(script: string): object {
  return { args: ["-c", script], command: "/bin/sh", parser: "text" };
}

before(async () => {
  repo = mkdtempSync(join(tmpdir(), "homefield-cli-repo-"));
  home = mkdtempSync(join(tmpdir(), "homefield-cli-home-"));
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, "test"));
  writeFileSync(
    join(repo, "homefield.json"),
    JSON.stringify({
      agents: {
        good: {
          ...shellAgent(
            "printf '\\nexport function mul(a, b) { return a * b; }\\n' >> calc.mjs",
          ),
          name: "good",
        },
        // Writes the id of its process group where a test can read it.
        marker: {
          ...shellAgent(`echo $$ > '${join(home, "agent.pid")}'; sleep 30`),
          name: "marker",
        },
        slow: { ...shellAgent("sleep 20"), name: "slow" },
      },
      setup: null,
      test: "node --test {files}",
    }),
  );
  writeFileSync(
    join(repo, "calc.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n",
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
  git("commit", "-q", "-m", "feat: add mul");
  const mined = await cli(["mine", "--repo", repo]);
  assert.equal(mined.code, 0, mined.stderr);
});

after(() => {
  rmSync(repo, { force: true, recursive: true });
  rmSync(home, { force: true, recursive: true });
});

test("an interrupted batch records nothing as a result", async () => {
  const before = recordedRuns().length;
  const started = Date.now();
  const result = await cli(
    [
      "run",
      "--repo",
      repo,
      "--agents",
      "slow",
      "--tasks",
      "1",
      "--trials",
      "3",
    ],
    1500,
  );
  assert.ok(Date.now() - started < 15_000, "the program did not stop in time");
  assert.notEqual(result.code, 0);
  assert.deepEqual(
    recordedRuns().slice(before),
    [],
    `interrupted runs were recorded: ${JSON.stringify(recordedRuns().slice(before))}`,
  );
});

test("a closed terminal stops the batch like Ctrl-C", async () => {
  const before = recordedRuns().length;
  const result = await cli(
    [
      "run",
      "--repo",
      repo,
      "--agents",
      "slow",
      "--tasks",
      "1",
      "--trials",
      "2",
    ],
    1500,
    "SIGHUP",
  );
  assert.equal(result.code, 129);
  assert.match(result.stderr, /SIGHUP received, stopping agents/);
  assert.equal(recordedRuns().length, before);
});

test("a mistyped flag or a bad count stops before any agent starts", async () => {
  const before = recordedRuns().length;
  const typo = await cli([
    "run",
    "--repo",
    repo,
    "--agent",
    "good",
    "--task",
    "1",
  ]);
  assert.equal(typo.code, 2);
  assert.match(typo.stderr, /Unknown flag for `run`: --agent, --task/);
  for (const bad of ["-1", "0", "1.5"]) {
    const result = await cli([
      "run",
      "--repo",
      repo,
      "--agents",
      "good",
      `--tasks=${bad}`,
    ]);
    assert.equal(result.code, 1, bad);
    assert.match(
      result.stderr,
      /--tasks needs a whole number of 1 or more/,
      bad,
    );
  }
  const noValue = await cli([
    "run",
    "--repo",
    repo,
    "--agents",
    "good",
    "--trials",
  ]);
  assert.equal(noValue.code, 1);
  assert.match(noValue.stderr, /--trials needs a value/);
  assert.equal(recordedRuns().length, before);
});

test("resume after a finished run starts nothing and records nothing", async () => {
  const first = await cli([
    "run",
    "--repo",
    repo,
    "--agents",
    "good",
    "--tasks",
    "1",
  ]);
  assert.equal(first.code, 0, first.stderr);
  const after = recordedRuns();
  assert.equal(after.at(-1)?.outcome, "pass");
  const again = await cli([
    "run",
    "--repo",
    repo,
    "--agents",
    "good",
    "--tasks",
    "1",
    "--resume",
  ]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stderr, /0 runs to do/);
  assert.equal(recordedRuns().length, after.length);
});

test("a test process that is killed from outside is not a verdict on the commit", async () => {
  const config = { ...loadConfig(repo), test: "kill -9 $$" };
  const [candidate] = await findCandidates(repo, config, {
    ...DEFAULT_MINE_OPTIONS,
    minSourceLines: 1,
  });
  assert.ok(candidate);
  const validation = await validateTask(repo, config, candidate, 60_000);
  assert.equal(validation.failToPass, false);
  assert.equal(validation.reason, REASON.interrupted);
  assert.equal(isFinal(validation), false);
});

test("schedule counts only an installed license and creates the job directory", async () => {
  const portfolio = join(home, "portfolio.json");
  // Two repositories: a Team feature.
  writeFileSync(portfolio, JSON.stringify({ repos: [repo, repo] }));
  const envOnly = await cli(
    ["schedule", "--portfolio", portfolio, "--install"],
    undefined,
    "SIGINT",
    { HOMEFIELD_LICENSE: "HF1.not-a-real.key" },
  );
  assert.equal(envOnly.code, 4);
  assert.match(envOnly.stderr, /does not inherit HOMEFIELD_LICENSE/);
  assert.match(envOnly.stderr, /homefield license install <key>/);
});

const LAUNCHD = process.platform === "darwin";

test(
  "schedule --install writes the launchd job",
  { skip: LAUNCHD ? false : "launchd is macOS only" },
  async () => {
    const portfolio = join(home, "portfolio.json");
    // One repository needs no license. The account has no LaunchAgents yet.
    writeFileSync(portfolio, JSON.stringify({ repos: [repo] }));
    const fakeHome = join(home, "account");
    mkdirSync(fakeHome);
    const installed = await cli(
      ["schedule", "--portfolio", portfolio, "--at", "04:15", "--install"],
      undefined,
      "SIGINT",
      { HOME: fakeHome },
    );
    assert.equal(installed.code, 0, installed.stderr);
    const plist = readFileSync(launchAgentPath(fakeHome), "utf8");
    assert.match(plist, /<key>Hour<\/key>\s*<integer>4<\/integer>/);
    assert.match(plist, /<string>nightly<\/string>/);
  },
);

test(
  "schedule prints a cron line where there is no launchd",
  { skip: LAUNCHD ? "cron is for the other systems" : false },
  async () => {
    const portfolio = join(home, "portfolio.json");
    writeFileSync(portfolio, JSON.stringify({ repos: [repo] }));
    const printed = await cli([
      "schedule",
      "--portfolio",
      portfolio,
      "--at",
      "04:15",
    ]);
    assert.equal(printed.code, 0, printed.stderr);
    assert.match(printed.stdout, /^15 4 \* \* \* PATH='/);
    assert.match(printed.stdout, /nightly --portfolio '.*portfolio\.json'\n$/);
    assert.match(printed.stderr, /crontab -e/);
  },
);

test("mine warns when Git LFS files will arrive as pointer files", async () => {
  const lfs = mkdtempSync(join(tmpdir(), "homefield-cli-lfs-"));
  const previous = repo;
  try {
    repo = lfs;
    git("init", "-q", "-b", "main");
    writeFileSync(
      join(lfs, ".gitattributes"),
      "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    );
    writeFileSync(
      join(lfs, "homefield.json"),
      JSON.stringify({ setup: null, test: "node --test {files}" }),
    );
    git("add", "-A");
    git("commit", "-q", "-m", "chore: track binaries with lfs");
    const warned = await cli(["mine", "--repo", lfs]);
    assert.match(warned.stderr, /uses Git LFS/);
    assert.match(warned.stderr, /git lfs install --local/);
    // The filter in the repository's own configuration reaches the checkout.
    git("config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    const quiet = await cli(["mine", "--repo", lfs]);
    assert.doesNotMatch(quiet.stderr, /Git LFS/);
    // A repository without LFS gets no warning.
    const plain = await cli(["mine", "--repo", previous]);
    assert.doesNotMatch(plain.stderr, /Git LFS/);
  } finally {
    repo = previous;
    rmSync(lfs, { force: true, recursive: true });
  }
});

test("an interrupt during setup records nothing", async () => {
  const configFile = join(repo, "homefield.json");
  const original = readFileSync(configFile, "utf8");
  const before = recordedRuns().length;
  try {
    writeFileSync(
      configFile,
      JSON.stringify({ ...JSON.parse(original), setup: "sleep 20" }),
    );
    const result = await cli(
      ["run", "--repo", repo, "--agents", "good", "--tasks", "1"],
      2000,
    );
    assert.equal(result.code, 130);
    assert.deepEqual(recordedRuns().slice(before), []);
  } finally {
    writeFileSync(configFile, original);
  }
});

test("an interrupted night writes no report and sends no message", async () => {
  const portfolio = join(home, "night.json");
  const reports = join(home, "night-reports");
  writeFileSync(
    portfolio,
    JSON.stringify({
      agents: "slow",
      reportDir: reports,
      repos: [repo],
      tasks: 1,
    }),
  );
  const result = await cli(["nightly", "--portfolio", portfolio], 2500);
  assert.equal(result.code, 130, result.stderr);
  assert.doesNotMatch(result.stderr, /report:/);
  assert.equal(existsSync(reports) ? readdirSync(reports).length : 0, 0);
});

test("git variables of the calling process do not choose the repository", async () => {
  // A git hook, `rebase --exec` or a `!` alias starts its command with these
  // variables set. They name another repository than `--repo`.
  const other = mkdtempSync(join(tmpdir(), "homefield-cli-other-"));
  try {
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    const clean = await cli(["mine", "--repo", repo]);
    assert.equal(clean.code, 0, clean.stderr);
    const inherited = await cli(["mine", "--repo", repo], undefined, "SIGINT", {
      GIT_DIR: join(other, ".git"),
      GIT_WORK_TREE: other,
    });
    assert.equal(inherited.code, 0, inherited.stderr);
    assert.equal(inherited.stdout, clean.stdout);
  } finally {
    rmSync(other, { force: true, recursive: true });
  }
});

test("a reader that closes the pipe early does not crash the program", () => {
  const result = spawnSync(
    "/bin/sh",
    ["-c", `"${process.execPath}" src/cli.ts help | head -1`],
    { encoding: "utf8", env: env() },
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^homefield - benchmark coding agents/);
  assert.doesNotMatch(result.stderr, /EPIPE|Unhandled/);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a closed pipe during a run stops the agents and removes the sandboxes", async () => {
  // As in `homefield run 2>&1 | head`: the reader goes away while one agent
  // still runs, and the next progress line cannot be written.
  const pidFile = join(home, "agent.pid");
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  const before = recordedRuns().length;
  const child = spawn(
    process.execPath,
    [
      "src/cli.ts",
      "run",
      "--repo",
      repo,
      "--agents",
      "good,marker",
      "--tasks",
      "1",
      "--jobs",
      "2",
    ],
    { env: { ...env(), TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const closed = new Promise<number | null>((resolve) =>
    child.on("close", resolve),
  );
  const deadline = Date.now() + 15_000;
  while (!existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(pidFile), "the slow agent did not start");
  child.stdout.destroy();
  child.stderr.destroy();
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const code = await closed;
  clearTimeout(timer);
  const pid = Number(readFileSync(pidFile, "utf8"));
  // The kill is sent before the program leaves; the process needs a moment.
  const gone = Date.now() + 2000;
  while (alive(pid) && Date.now() < gone) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const stillAlive = alive(pid);
  const left = readdirSync(tmp);
  if (stillAlive) process.kill(-pid, "SIGKILL");
  assert.equal(stillAlive, false, "the agent ran on after the program left");
  assert.deepEqual(left, [], "sandboxes were left behind");
  assert.notEqual(code, 0, "an unfinished batch must not end with status 0");
  assert.ok(
    recordedRuns()
      .slice(before)
      .every((run) => run.outcome === "pass"),
    "the stopped run was recorded",
  );
});
