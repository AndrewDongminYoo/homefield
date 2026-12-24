import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { Classifier } from "./classify.ts";
import { run, runBytes, shell, shellQuote, tail } from "./proc.ts";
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

/**
 * Options for git commands that run after the agent. The agent can edit the
 * sandbox's git configuration, so every setting that makes git start a
 * program is switched off.
 */
export const UNTRUSTED_REPO = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.pager=cat",
  "-c",
  "diff.external=",
  "-c",
  "core.sshCommand=false",
];

export interface Sandbox {
  dir: string;
  dispose(): void;
}

/** Sandboxes that exist right now, so that an interrupt can remove them. */
const liveSandboxes = new Set<string>();

export function disposeAllSandboxes(): void {
  for (const dir of liveSandboxes) rmSync(dir, { force: true, recursive: true });
  liveSandboxes.clear();
}

async function must(label: string, promise: ReturnType<typeof run>): Promise<string> {
  const result = await promise;
  if (result.code !== 0) {
    throw new Error(`${label} failed (${result.code}): ${tail(result.stderr, 5)}`);
  }
  return result.stdout;
}

/** Create a history-free checkout of `rev` in a new temporary directory. */
export async function createSandbox(repo: string, rev: string): Promise<Sandbox> {
  const dir = mkdtempSync(join(tmpdir(), "homefield-"));
  liveSandboxes.add(dir);
  const dispose = () => {
    rmSync(dir, { force: true, recursive: true });
    liveSandboxes.delete(dir);
  };
  // The archive goes through a file, so that a failure of `git archive` is
  // seen and not hidden behind the exit status of `tar`.
  const archive = `${dir}.tar`;
  try {
    await must(
      `git archive ${rev}`,
      run("git", ["-C", repo, "archive", "--format=tar", "-o", archive, rev]),
    );
    await must("tar", run("tar", ["-xf", archive, "-C", dir]));
    await must("git init", run("git", ["init", "-q", "-b", "main"], { cwd: dir }));
    await snapshot(dir, "baseline");
  } catch (error) {
    dispose();
    throw error;
  } finally {
    rmSync(archive, { force: true });
  }
  return { dir, dispose };
}

/** Commit everything in the sandbox and return the new commit hash. */
export async function snapshot(dir: string, message: string): Promise<string> {
  await must("git add", run("git", [...UNTRUSTED_REPO, "add", "-A"], { cwd: dir }));
  await must(
    "git commit",
    run(
      "git",
      [...UNTRUSTED_REPO, ...GIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", message],
      { cwd: dir },
    ),
  );
  return (await must("git rev-parse", run("git", ["rev-parse", "HEAD"], { cwd: dir }))).trim();
}

/**
 * Resolve a repository path inside the sandbox and refuse anything that would
 * land outside it: an absolute path, a `..` segment, or a parent directory
 * that the agent replaced with a symbolic link.
 */
export function safeTarget(dir: string, path: string): string {
  if (isAbsolute(path) || path.split("/").includes("..")) {
    throw new Error(`Unsafe path in commit: ${path}`);
  }
  const root = realpathSync(dir);
  const target = join(root, path);
  let existing = dirname(target);
  while (!existsSync(existing)) existing = dirname(existing);
  const real = realpathSync(existing);
  if (real !== root && !real.startsWith(`${root}${sep}`)) {
    throw new Error(`Path leaves the sandbox through a link: ${path}`);
  }
  return target;
}

/**
 * Make `path` in the sandbox equal to its state at `rev` of the repository in
 * `gitDir`: same bytes, same executable bit, a symbolic link where the commit
 * has one, and no file where the commit has none.
 *
 * The blob is read with `cat-file`, which runs no filter and no hook.
 */
export async function materialize(
  gitDir: string,
  rev: string,
  path: string,
  dir: string,
): Promise<void> {
  const target = safeTarget(dir, path);
  // Remove first: if a symbolic link is here, writing through it would change
  // a file outside the sandbox.
  rmSync(target, { force: true, recursive: true });
  const listing = await run("git", [
    ...UNTRUSTED_REPO,
    "-C",
    gitDir,
    "ls-tree",
    "-z",
    rev,
    "--",
    path,
  ]);
  if (listing.code !== 0) throw new Error(`Cannot list ${path} at ${rev}: ${tail(listing.stderr, 3)}`);
  const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(listing.stdout);
  if (!match) return;
  const [, mode, blobId] = match as unknown as [string, string, string];
  const blob = await runBytes("git", [...UNTRUSTED_REPO, "-C", gitDir, "cat-file", "blob", blobId]);
  mkdirSync(dirname(target), { recursive: true });
  if (mode === "120000") {
    symlinkSync(blob.toString("utf8"), target);
  } else {
    writeFileSync(target, blob, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
  }
}

/** Put the test-side files of the target commit into the sandbox. */
export async function overlayTests(
  repo: string,
  sha: string,
  files: readonly ChangedFile[],
  dir: string,
): Promise<void> {
  for (const file of files) await materialize(repo, sha, file.path, dir);
}

/**
 * Undo everything the agent did to test-side files: edits to helpers such as
 * conftest.py or shared fixtures are reverted, and test files that the agent
 * added are removed. Without this an agent could pass by changing a helper
 * that the commit never touched.
 *
 * Returns the paths that were restored.
 */
export async function restoreTestSide(
  dir: string,
  base: string,
  classifier: Classifier,
): Promise<string[]> {
  await run("git", [...UNTRUSTED_REPO, "add", "-A"], { cwd: dir });
  const changed = await run(
    "git",
    [...UNTRUSTED_REPO, "diff", "--cached", "--name-only", "--no-renames", "-z", base],
    { cwd: dir },
  );
  const restored: string[] = [];
  for (const path of changed.stdout.split("\0")) {
    if (path === "" || classifier.kind(path) !== "test") continue;
    await materialize(dir, base, path, dir);
    restored.push(path);
  }
  return restored;
}

export interface TestRun {
  exit: number | null;
  ms: number;
  output: string;
  setupFailed: boolean;
  timedOut: boolean;
}

export function testCommand(config: RepoConfig, task: Pick<Task, "testTargets">): string {
  return config.test.replaceAll("{files}", task.testTargets.map(shellQuote).join(" "));
}

/** The environment for setup, agents and tests inside the sandbox. */
export function sandboxEnv(dir: string, drop: readonly string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PWD: dir };
  // These would point tools at the directory or the virtual environment of
  // the session that started homefield.
  for (const name of ["OLDPWD", "VIRTUAL_ENV", ...drop]) delete env[name];
  // Inside `node --test`, this variable makes a nested `node --test` exit 0
  // even when its tests fail.
  delete env["NODE_TEST_CONTEXT"];
  return env;
}

export async function runTests(
  config: RepoConfig,
  task: Pick<Task, "testTargets">,
  dir: string,
  timeoutMs: number,
): Promise<TestRun> {
  const env = sandboxEnv(dir);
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

/**
 * Stage everything and measure the change against `base`. The comparison uses
 * the saved commit and not HEAD, so an agent that commits its work is still
 * measured.
 */
export async function diffAgainstBaseline(dir: string, base: string): Promise<DiffStat> {
  await run("git", [...UNTRUSTED_REPO, "add", "-A"], { cwd: dir });
  const common = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const numstat = await run("git", [...UNTRUSTED_REPO, ...common, "--numstat", base], {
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
  const patch = await run("git", [...UNTRUSTED_REPO, ...common, base], { cwd: dir });
  return { added, deleted, files, patch: patch.stdout };
}
