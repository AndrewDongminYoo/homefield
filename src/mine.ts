import { buildPrompt, makeClassifier } from "./classify.ts";
import { isShuttingDown, run, tail } from "./proc.ts";
import {
  createSandbox,
  materialize,
  overlayTests,
  runTests,
} from "./sandbox.ts";
import type {
  ChangedFile,
  FileStatus,
  RepoConfig,
  Task,
  Validation,
} from "./types.ts";

export interface MineOptions {
  maxFiles: number;
  maxSourceLines: number;
  minSourceLines: number;
  /** Number of commits to read from the tip of the history. */
  scan: number;
}

export const DEFAULT_MINE_OPTIONS: MineOptions = {
  maxFiles: 12,
  maxSourceLines: 400,
  minSourceLines: 3,
  scan: 400,
};

export interface RawCommit {
  body: string;
  date: string;
  files: ChangedFile[];
  parents: string[];
  sha: string;
  subject: string;
}

const HASH = /^[0-9a-f]{40,64}$/;

/** Parse `git diff-tree --name-status -z` output: status, NUL, path, NUL, and so on. */
export function parseNameStatus(text: string): ChangedFile[] {
  const tokens = text.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]!;
    const path = tokens[i + 1]!;
    if ((status === "A" || status === "D" || status === "M") && path !== "") {
      files.push({ path, status: status as FileStatus });
    }
  }
  return files;
}

/**
 * Read the history in separate, unambiguous steps. Hashes come from one call
 * and are checked. File lists use NUL separators, which a commit message
 * cannot contain, so message text can never be read as a file path.
 */
export async function readHistory(
  repo: string,
  scan: number,
): Promise<RawCommit[]> {
  const log = await run(
    "git",
    [
      "-C",
      repo,
      "log",
      "--no-merges",
      "--max-count",
      String(scan),
      "--format=%H %P",
    ],
    { maxBytes: 64 * 1024 * 1024 },
  );
  if (log.code !== 0) throw new Error(`git log failed: ${log.stderr}`);
  const commits: RawCommit[] = [];
  for (const line of log.stdout.split("\n")) {
    const [sha, ...parents] = line.trim().split(" ");
    if (
      !sha ||
      !HASH.test(sha) ||
      parents.length !== 1 ||
      !HASH.test(parents[0]!)
    )
      continue;
    const tree = await run(
      "git",
      [
        "-C",
        repo,
        "diff-tree",
        "--no-commit-id",
        "--name-status",
        "--no-renames",
        "-r",
        "-z",
        sha,
      ],
      { maxBytes: 64 * 1024 * 1024 },
    );
    if (tree.code !== 0) continue;
    commits.push({
      body: "",
      date: "",
      files: parseNameStatus(tree.stdout),
      parents,
      sha,
      subject: "",
    });
  }
  return commits;
}

/** Fill in the date and message of a commit. Called only for candidates. */
export async function readMessage(
  repo: string,
  commit: RawCommit,
): Promise<void> {
  const result = await run("git", [
    "-C",
    repo,
    "show",
    "-s",
    "--format=%cI%x00%s%x00%b",
    commit.sha,
  ]);
  const [date = "", subject = "", body = ""] = result.stdout.split("\0");
  commit.date = date.trim();
  commit.subject = subject;
  commit.body = body.trim();
}

async function sourceLineCount(
  repo: string,
  sha: string,
  sourceFiles: ReadonlySet<string>,
): Promise<number> {
  const result = await run("git", [
    "-C",
    repo,
    // Without this, git quotes paths that are not ASCII and they match nothing.
    "-c",
    "core.quotePath=false",
    "show",
    "--no-renames",
    "--numstat",
    "--format=",
    sha,
  ]);
  let total = 0;
  for (const line of result.stdout.split("\n")) {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(line);
    if (match && sourceFiles.has(match[3]!))
      total += Number(match[1]) + Number(match[2]);
  }
  return total;
}

/**
 * Select the commits that can become tasks: one parent, at least one source
 * change, and at least one test file that the test command can take.
 */
export async function findCandidates(
  repo: string,
  config: RepoConfig,
  options: MineOptions,
): Promise<Task[]> {
  const classifier = makeClassifier(config);
  const tasks: Task[] = [];
  for (const commit of await readHistory(repo, options.scan)) {
    if (commit.parents.length !== 1) continue;
    const testFiles = commit.files.filter(
      (f) => classifier.kind(f.path) === "test",
    );
    const sourceFiles = commit.files
      .filter((f) => classifier.kind(f.path) === "source")
      .map((f) => f.path);
    const testTargets = testFiles
      .filter((f) => f.status !== "D" && classifier.isTestTarget(f.path))
      .map((f) => f.path);
    if (testTargets.length === 0 || sourceFiles.length === 0) continue;
    if (sourceFiles.length + testFiles.length > options.maxFiles) continue;
    const sourceLines = await sourceLineCount(
      repo,
      commit.sha,
      new Set(sourceFiles),
    );
    if (
      sourceLines < options.minSourceLines ||
      sourceLines > options.maxSourceLines
    ) {
      continue;
    }
    await readMessage(repo, commit);
    tasks.push({
      date: commit.date,
      id: commit.sha.slice(0, 10),
      parent: commit.parents[0]!,
      prompt: buildPrompt(commit.subject, commit.body),
      sha: commit.sha,
      sourceFiles,
      sourceLines,
      subject: commit.subject,
      testFiles,
      testTargets,
    });
  }
  return tasks;
}

/** Why a commit is not a task. `isFinal` reads these, so they are named once. */
export const REASON = {
  alreadyPasses: "tests already pass at parent",
  interrupted: "test run was interrupted",
  sourceDoesNotPass: "tests do not pass with the commit's source changes",
} as const;

/**
 * True when a test run has no meaning: the program is stopping, or the test
 * process was killed from outside and has no exit status.
 */
function wasCutOff(result: {
  exit: number | null;
  timedOut: boolean;
}): boolean {
  return isShuttingDown() || (result.exit === null && !result.timedOut);
}

/**
 * Check that the task can be graded: the tests of the target commit fail on
 * the parent tree, and pass once the commit's source changes are applied.
 *
 * The second check applies only source and test files, which is what a run
 * can produce. A commit that also needs an ignored file, such as a lockfile
 * change, is rejected here and does not fail every agent later.
 */
export async function validateTask(
  repo: string,
  config: RepoConfig,
  task: Task,
  timeoutMs: number,
): Promise<Validation> {
  const checkedAt = new Date().toISOString();
  const sandbox = await createSandbox(repo, task.parent);
  try {
    await overlayTests(repo, task.sha, task.testFiles, sandbox.dir);
    const before = await runTests(config, task, sandbox.dir, timeoutMs);
    if (wasCutOff(before)) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: null,
        reason: REASON.interrupted,
        targetExit: null,
      };
    }
    if (before.setupFailed || before.timedOut) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: before.exit,
        reason: before.setupFailed
          ? "setup failed at parent"
          : "timeout at parent",
        targetExit: null,
      };
    }
    if (before.exit === 0) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: 0,
        reason: REASON.alreadyPasses,
        targetExit: null,
      };
    }
    for (const path of task.sourceFiles)
      await materialize(["-C", repo], task.sha, path, sandbox.dir);
    const after = await runTests(config, task, sandbox.dir, timeoutMs);
    if (wasCutOff(after)) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: before.exit,
        reason: REASON.interrupted,
        targetExit: null,
      };
    }
    if (after.setupFailed || after.timedOut) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: before.exit,
        reason: after.setupFailed
          ? "setup failed at target"
          : "timeout at target",
        targetExit: after.exit,
      };
    }
    const ok = after.exit === 0;
    return {
      checkedAt,
      detail: ok ? undefined : tail(after.output, 12),
      failToPass: ok,
      parentExit: before.exit,
      reason: ok ? undefined : REASON.sourceDoesNotPass,
      targetExit: after.exit,
    };
  } finally {
    sandbox.dispose();
  }
}

/** A rejection that a retry cannot change. Setup failures and timeouts are retried. */
export function isFinal(validation: Validation): boolean {
  return (
    validation.failToPass ||
    validation.reason === REASON.alreadyPasses ||
    validation.reason === REASON.sourceDoesNotPass
  );
}
