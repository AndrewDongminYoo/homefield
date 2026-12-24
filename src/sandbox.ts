import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run, shell, shellQuote, tail } from "./proc.ts";
import type { ChangedFile, RepoConfig, Task } from "./types.ts";

// The sandbox is a new repository with one commit. It holds no history, so an
// agent cannot read the target commit out of the object database.
const GIT_IDENTITY = [
  "-c",
  "user.name=homefield",
  "-c",
  "user.email=homefield@localhost",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];

export interface Sandbox {
  dir: string;
  dispose(): void;
}

async function must(
  label: string,
  promise: ReturnType<typeof run>,
): Promise<string> {
  const result = await promise;
  if (result.code !== 0) {
    throw new Error(`${label} failed (${result.code}): ${tail(result.stderr, 5)}`);
  }
  return result.stdout;
}

async function extract(repo: string, rev: string, dir: string): Promise<void> {
  await must(
    `git archive ${rev}`,
    shell(
      `git -C ${shellQuote(repo)} archive --format=tar ${shellQuote(rev)} | tar -x -C ${shellQuote(dir)}`,
    ),
  );
}

/** Create a history-free checkout of `rev` in a new temporary directory. */
export async function createSandbox(repo: string, rev: string): Promise<Sandbox> {
  const dir = mkdtempSync(join(tmpdir(), "homefield-"));
  try {
    await extract(repo, rev, dir);
    await must("git init", run("git", ["init", "-q", "-b", "main"], { cwd: dir }));
    await must("git add", run("git", ["add", "-A"], { cwd: dir }));
    await must(
      "git commit",
      run("git", [...GIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", "baseline"], {
        cwd: dir,
      }),
    );
  } catch (error) {
    rmSync(dir, { force: true, recursive: true });
    throw error;
  }
  return { dir, dispose: () => rmSync(dir, { force: true, recursive: true }) };
}

/** Write the test-side files of the target commit over whatever is in the sandbox. */
export async function overlayTests(
  repo: string,
  sha: string,
  files: readonly ChangedFile[],
  dir: string,
): Promise<void> {
  for (const file of files) {
    const target = join(dir, file.path);
    if (file.status === "D") {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    // The shell redirect keeps binary fixtures byte-exact.
    const blob = await shell(
      `git -C ${shellQuote(repo)} show ${shellQuote(`${sha}:${file.path}`)} > ${shellQuote(target)}`,
    );
    if (blob.code !== 0) {
      throw new Error(`Cannot read ${file.path} at ${sha}: ${tail(blob.stderr, 3)}`);
    }
  }
}

/** Replace the working tree with the full tree of `rev`. Used to check the reference solution. */
export async function overlayTree(
  repo: string,
  rev: string,
  deleted: readonly string[],
  dir: string,
): Promise<void> {
  await extract(repo, rev, dir);
  for (const path of deleted) rmSync(join(dir, path), { force: true });
}

export interface TestRun {
  exit: number | null;
  ms: number;
  output: string;
  setupFailed: boolean;
  timedOut: boolean;
}

export function testCommand(config: RepoConfig, task: Pick<Task, "testTargets">): string {
  return config.test.replaceAll(
    "{files}",
    task.testTargets.map(shellQuote).join(" "),
  );
}

export async function runTests(
  config: RepoConfig,
  task: Pick<Task, "testTargets">,
  dir: string,
  timeoutMs: number,
): Promise<TestRun> {
  // Agents run inside another agent session in some setups. These variables
  // would point the test tooling at the caller's virtual environment.
  const env = { ...process.env };
  delete env["VIRTUAL_ENV"];
  // Inside `node --test`, this variable makes a nested `node --test` exit 0
  // even when its tests fail.
  delete env["NODE_TEST_CONTEXT"];
  if (config.setup) {
    const setup = await shell(config.setup, { cwd: dir, env, timeoutMs });
    if (setup.code !== 0) {
      return {
        exit: setup.code,
        ms: setup.ms,
        output: tail(`${setup.stdout}\n${setup.stderr}`, 40),
        setupFailed: true,
        timedOut: setup.timedOut,
      };
    }
  }
  const result = await shell(testCommand(config, task), { cwd: dir, env, timeoutMs });
  return {
    exit: result.code,
    ms: result.ms,
    output: tail(`${result.stdout}\n${result.stderr}`, 40),
    setupFailed: false,
    timedOut: result.timedOut,
  };
}

export interface DiffStat {
  added: number;
  deleted: number;
  files: number;
  patch: string;
}

/** Stage everything and measure the change against the baseline commit. */
export async function diffAgainstBaseline(dir: string): Promise<DiffStat> {
  await run("git", ["add", "-A"], { cwd: dir });
  const numstat = await run("git", ["diff", "--cached", "--numstat", "HEAD"], {
    cwd: dir,
  });
  let added = 0;
  let deleted = 0;
  let files = 0;
  for (const line of numstat.stdout.split("\n")) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!match) continue;
    files += 1;
    added += match[1] === "-" ? 0 : Number(match[1]);
    deleted += match[2] === "-" ? 0 : Number(match[2]);
  }
  const patch = await run("git", ["diff", "--cached", "HEAD"], { cwd: dir });
  return { added, deleted, files, patch: patch.stdout };
}
