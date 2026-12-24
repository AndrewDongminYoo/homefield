import { buildPrompt, makeClassifier } from "./classify.ts";
import { run } from "./proc.ts";
import { createSandbox, overlayTests, overlayTree, runTests } from "./sandbox.ts";
import type { ChangedFile, FileStatus, RepoConfig, Task, Validation } from "./types.ts";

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

const RECORD = "\x1e";
const FIELD = "\x1f";

export function parseLog(text: string): RawCommit[] {
  const commits: RawCommit[] = [];
  for (const record of text.split(RECORD)) {
    const parts = record.split(FIELD);
    if (parts.length < 6) continue;
    const [sha, parents, date, subject, body, rest] = parts as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const files: ChangedFile[] = [];
    for (const line of rest.split("\n")) {
      const match = /^([ADM])\t(.+)$/.exec(line);
      if (match) files.push({ path: match[2]!, status: match[1] as FileStatus });
    }
    commits.push({
      body: body.trim(),
      date,
      files,
      parents: parents.split(" ").filter(Boolean),
      sha: sha.trim(),
      subject,
    });
  }
  return commits;
}

export async function readHistory(repo: string, scan: number): Promise<RawCommit[]> {
  const result = await run(
    "git",
    [
      "-C",
      repo,
      "log",
      "--no-merges",
      "--no-renames",
      "--name-status",
      `-n${scan}`,
      `--format=${RECORD}%H${FIELD}%P${FIELD}%cI${FIELD}%s${FIELD}%b${FIELD}`,
    ],
    { maxBytes: 256 * 1024 * 1024 },
  );
  if (result.code !== 0) throw new Error(`git log failed: ${result.stderr}`);
  return parseLog(result.stdout);
}

async function sourceLineCount(
  repo: string,
  sha: string,
  sourceFiles: ReadonlySet<string>,
): Promise<number> {
  const result = await run("git", [
    "-C",
    repo,
    "show",
    "--no-renames",
    "--numstat",
    "--format=",
    sha,
  ]);
  let total = 0;
  for (const line of result.stdout.split("\n")) {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(line);
    if (match && sourceFiles.has(match[3]!)) total += Number(match[1]) + Number(match[2]);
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
    const testFiles = commit.files.filter((f) => classifier.kind(f.path) === "test");
    const sourceFiles = commit.files
      .filter((f) => classifier.kind(f.path) === "source")
      .map((f) => f.path);
    const testTargets = testFiles
      .filter((f) => f.status !== "D" && classifier.isTestTarget(f.path))
      .map((f) => f.path);
    if (testTargets.length === 0 || sourceFiles.length === 0) continue;
    if (sourceFiles.length + testFiles.length > options.maxFiles) continue;
    const sourceLines = await sourceLineCount(repo, commit.sha, new Set(sourceFiles));
    if (sourceLines < options.minSourceLines || sourceLines > options.maxSourceLines) {
      continue;
    }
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

/**
 * Check that the task can be graded: the tests of the target commit fail on
 * the parent tree and pass on the target tree.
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
    if (before.setupFailed || before.timedOut) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: before.exit,
        reason: before.setupFailed ? "setup failed at parent" : "timeout at parent",
        targetExit: null,
      };
    }
    if (before.exit === 0) {
      return {
        checkedAt,
        failToPass: false,
        parentExit: 0,
        reason: "tests already pass at parent",
        targetExit: null,
      };
    }
    const deleted = await deletedPaths(repo, task);
    await overlayTree(repo, task.sha, deleted, sandbox.dir);
    const after = await runTests(config, task, sandbox.dir, timeoutMs);
    const ok = !after.setupFailed && !after.timedOut && after.exit === 0;
    return {
      checkedAt,
      failToPass: ok,
      parentExit: before.exit,
      reason: ok ? undefined : "tests do not pass at target commit",
      targetExit: after.exit,
    };
  } finally {
    sandbox.dispose();
  }
}

async function deletedPaths(repo: string, task: Task): Promise<string[]> {
  const result = await run("git", [
    "-C",
    repo,
    "diff",
    "--no-renames",
    "--name-only",
    "--diff-filter=D",
    task.parent,
    task.sha,
  ]);
  return result.stdout.split("\n").filter(Boolean);
}
