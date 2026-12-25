import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { Classifier } from "./classify.ts";
import { run, runBytes, shell, shellQuote, tail } from "./proc.ts";
import type { ChangedFile, RepoConfig, Task } from "./types.ts";

// Trust model
//
// A sandbox has three parts inside one private directory:
//   repo/         the checkout that the agent works in. After the agent ran,
//                 nothing in it is trusted, including its .git directory.
//   trusted.git/  a git directory that only the harness uses. The agent never
//                 learns its path from the harness, and the harness never
//                 reads configuration from repo/.git.
//   checkout.index  a temporary file while the checkout is created.
//
// Grading happens in a second private directory that is created after the
// agent stopped, so a process that the agent left behind cannot have it open.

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
 * Variables that tie git to one repository. Git sets them for hooks, for
 * `rebase --exec` and for `!` aliases, and a process started from there
 * inherits them. With `GIT_DIR` set, git ignores the directory it runs in.
 *
 * The list is the output of `git rev-parse --local-env-vars` and the ref
 * namespace, without the variables that carry configuration
 * (`GIT_CONFIG_COUNT` and its pairs, `GIT_CONFIG_PARAMETERS`): a container
 * or a CI job has no other way to pass `safe.directory` or a credential
 * rewrite.
 */
const REPOSITORY_VARIABLES = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
]);

/**
 * Remove the variables that would send git to the repository of the process
 * that started homefield. Changes `env` and returns it.
 */
export function dropRepositoryVariables(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  for (const name of REPOSITORY_VARIABLES) delete env[name];
  return env;
}

/**
 * No user or system git configuration: no filter drivers, hooks or aliases.
 * No inherited repository either: harness git must act on the repository
 * that its arguments name and on nothing else.
 */
function trustedEnv(): NodeJS.ProcessEnv {
  return {
    ...dropRepositoryVariables({ ...process.env }),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // A replace ref would make git answer for one object with another.
    GIT_NO_REPLACE_OBJECTS: "1",
    // The attributes file of the machine, like its configuration.
    GIT_ATTR_NOSYSTEM: "1",
  };
}

/**
 * git reads `git/ignore` and `git/attributes` below the account's
 * configuration directory also when the global configuration file is off.
 * An ignore pattern there would keep a file that the agent wrote out of the
 * recorded tree, so the verdict would depend on the machine.
 */
const NO_ACCOUNT_FILES = [
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
];

export interface Sandbox {
  /** The checkout that the agent works in. */
  dir: string;
  dispose(): void;
  /** The private directory that holds everything. */
  root: string;
  /** The harness-owned git directory. */
  trusted: string;
  /** The configuration that `git init` wrote for it, kept in memory. */
  trustedConfig: string;
}

/** Private directories that exist right now, so that an interrupt can remove them. */
const liveRoots = new Set<string>();

export function disposeAllSandboxes(): void {
  for (const dir of liveRoots) rmSync(dir, { force: true, recursive: true });
  liveRoots.clear();
}

function privateDir(prefix: string): { dispose(): void; root: string } {
  // mkdtemp creates the directory with mode 0700.
  const root = mkdtempSync(join(tmpdir(), prefix));
  liveRoots.add(root);
  return {
    dispose: () => {
      rmSync(root, { force: true, recursive: true });
      liveRoots.delete(root);
    },
    root,
  };
}

async function must(
  label: string,
  promise: ReturnType<typeof run>,
): Promise<string> {
  const result = await promise;
  if (result.code !== 0) {
    throw new Error(
      `${label} failed (${result.code}): ${tail(result.stderr, 5)}`,
    );
  }
  return result.stdout;
}

/**
 * Put the harness-owned git directory back into a known shape before it is
 * used. The directory is outside the checkout, but it belongs to the same
 * user as the agent, so nothing in it is assumed to be untouched.
 *
 * Removed: everything that can make git run a program or look for objects
 * and settings somewhere else. The configuration is rewritten from the copy
 * that was read when the directory was created, which keeps the settings git
 * detected for this file system, such as case sensitivity.
 */
function hardenTrusted(
  sandbox: Pick<Sandbox, "trusted" | "trustedConfig">,
): void {
  const trusted = sandbox.trusted;
  for (const path of [
    trusted,
    join(trusted, "objects"),
    join(trusted, "refs"),
  ]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("The harness git directory was changed during the run");
    }
  }
  for (const name of [
    "commondir",
    "config",
    "config.worktree",
    "hooks",
    "info",
    "packed-refs",
    join("objects", "info", "alternates"),
    join("objects", "info", "http-alternates"),
    join("refs", "replace"),
  ]) {
    rmSync(join(trusted, name), { force: true, recursive: true });
  }
  writeFileSync(join(trusted, "config"), sandbox.trustedConfig, { flag: "wx" });
}

const NO_PROGRAMS = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
  ...NO_ACCOUNT_FILES,
];

/** Run git on the harness-owned git directory with the agent checkout as work tree. */
function trustedGit(
  sandbox: Pick<Sandbox, "dir" | "trusted" | "trustedConfig">,
  args: readonly string[],
) {
  hardenTrusted(sandbox);
  return run(
    "git",
    [
      "--git-dir",
      sandbox.trusted,
      "--work-tree",
      sandbox.dir,
      ...NO_PROGRAMS,
      ...GIT_IDENTITY,
      ...args,
    ],
    {
      env: { ...trustedEnv(), GIT_COMMON_DIR: sandbox.trusted },
      maxBytes: 256 * 1024 * 1024,
    },
  );
}

async function extractTree(
  gitArgs: readonly string[],
  rev: string,
  dir: string,
  scratch: string,
): Promise<void> {
  // The tree goes through a private index and not through `git archive`,
  // which leaves out `export-ignore` paths and rewrites `export-subst` files.
  // The repository's own index is not read or written.
  const index = join(scratch, "checkout.index");
  const env = { ...trustedEnv(), GIT_INDEX_FILE: index };
  const args = [
    ...gitArgs,
    "--work-tree",
    dir,
    // The repository's own configuration must not start anything here: no
    // `post-index-change` hook, and no file system monitor, which would
    // serve the repository while it watches this directory.
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    // A link in the tree is a link in the checkout, also for a repository
    // that was created on a file system without links.
    "-c",
    "core.symlinks=true",
    ...NO_ACCOUNT_FILES,
  ];
  try {
    await must(
      `git read-tree ${rev}`,
      run("git", [...args, "read-tree", rev], { env }),
    );
    await must(
      "git checkout-index",
      // By force: where the file system folds case, two paths that differ
      // only by case are one file, and the later one stays.
      run("git", [...args, "checkout-index", "-a", "-f", `--prefix=${dir}/`], {
        env,
      }),
    );
  } finally {
    rmSync(index, { force: true });
    rmSync(`${index}.lock`, { force: true });
  }
}

/** Create a history-free checkout of `rev` in a new private directory. */
export async function createSandbox(
  repo: string,
  rev: string,
): Promise<Sandbox> {
  const { dispose: disposeRepo, root } = privateDir("homefield-");
  // The harness-owned git directory is not next to the checkout. Its path is
  // random and it is never given to the agent.
  const vault = privateDir("homefield-vault-");
  const dispose = () => {
    disposeRepo();
    vault.dispose();
  };
  const dir = join(root, "repo");
  const trusted = join(vault.root, "trusted.git");
  try {
    mkdirSync(dir);
    await extractTree(["-C", repo], rev, dir, root);
    await must(
      "git init",
      run("git", ["--git-dir", trusted, "init", "-q"], { env: trustedEnv() }),
    );
  } catch (error) {
    dispose();
    throw error;
  }
  // Read once, before any agent runs.
  const trustedConfig = readFileSync(join(trusted, "config"), "utf8");
  const sandbox = { dir, dispose, root, trusted, trustedConfig };
  try {
    // Put every file of the commit into the index now, by force. A file that
    // is tracked although an ignore rule matches it would otherwise be
    // missing from the recorded trees. Later, unforced `add -A` calls keep
    // such files and still leave out what setup generates.
    await must("git add -f", trustedGit(sandbox, ["add", "-A", "-f"]));
  } catch (error) {
    dispose();
    throw error;
  }
  return sandbox;
}

/**
 * Give the agent an ordinary git repository to work in. It holds one commit
 * and no history, so the target commit cannot be read from it. The harness
 * does not use this repository again.
 */
export async function initAgentRepo(dir: string): Promise<void> {
  const env = trustedEnv();
  await must(
    "git init",
    run("git", ["init", "-q", "-b", "main"], { cwd: dir, env }),
  );
  await must("git add", run("git", ["add", "-A"], { cwd: dir, env }));
  await must(
    "git commit",
    run(
      "git",
      [...GIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", "start"],
      {
        cwd: dir,
        env,
      },
    ),
  );
}

/** Record the checkout in the harness-owned git directory and return the tree hash. */
export async function recordTree(sandbox: Sandbox): Promise<string> {
  // Every stored object must still match its hash: a tree recorded before the
  // agent ran is trusted afterwards only by its hash.
  await must(
    "git fsck",
    trustedGit(sandbox, ["fsck", "--no-dangling", "--no-progress"]),
  );
  let add = await trustedGit(sandbox, ["add", "-A"]);
  // A directory with its own `.git` is a repository to git: without a commit
  // it stops `git add`, and with one it is recorded as a link to that commit,
  // so its files would not be in the tree. Scaffolding tools create such
  // directories. Their files are the agent's work like any other file.
  const links = add.code === 0 ? await embeddedLinks(sandbox) : [];
  if (add.code !== 0 || links.length > 0) {
    for (const path of embeddedGitEntries(sandbox.dir)) {
      rmSync(path, { force: true, recursive: true });
    }
    if (links.length > 0) {
      await must(
        "git rm --cached",
        trustedGit(sandbox, ["rm", "--cached", "-q", "--", ...links]),
      );
    }
    add = await trustedGit(sandbox, ["add", "-A"]);
  }
  await must("git add", Promise.resolve(add));
  return (
    await must("git write-tree", trustedGit(sandbox, ["write-tree"]))
  ).trim();
}

/** The paths that the index holds as a link to a commit of another repository. */
async function embeddedLinks(sandbox: Sandbox): Promise<string[]> {
  const listing = await must(
    "git ls-files",
    trustedGit(sandbox, ["ls-files", "-s", "-z"]),
  );
  return listing
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

/**
 * Every `.git` entry below the top of `dir`. The one at the top belongs to
 * the repository that the harness gave the agent, and git leaves it out by
 * itself. Links are not followed.
 */
function embeddedGitEntries(dir: string): string[] {
  const found: string[] = [];
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.name === ".git") {
        if (current !== dir) found.push(path);
      } else if (entry.isDirectory()) {
        pending.push(path);
      }
    }
  }
  return found;
}

/**
 * Resolve a repository path inside `dir` and refuse anything that would land
 * outside it: an absolute path, a `..` segment, or a parent directory that is
 * a symbolic link.
 */
export function safeTarget(dir: string, path: string): string {
  const parts = path.split("/");
  if (isAbsolute(path) || parts.includes("..") || parts.includes("")) {
    throw new Error(`Unsafe path in commit: ${path}`);
  }
  const root = realpathSync(dir);
  // No parent component may be a symbolic link, even one that stays inside
  // the root: a link named like the test directory would send the original
  // tests next to helpers that the agent wrote.
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (stat.isSymbolicLink()) {
      throw new Error(`Path goes through a symbolic link: ${path}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Path goes through a file: ${path}`);
    }
  }
  return join(root, path);
}

/**
 * Make `path` in `dir` equal to its state at `rev`: same bytes, same
 * executable bit, a symbolic link where the tree has one, and no file where
 * the tree has none. `gitArgs` selects the repository, for example
 * `["-C", repo]`. The blob is read with `cat-file`, which runs no filter.
 */
export async function materialize(
  gitArgs: readonly string[],
  rev: string,
  path: string,
  dir: string,
  options: { insideLinksOnly?: boolean } = {},
): Promise<void> {
  const target = safeTarget(dir, path);
  // Remove first: writing through a symbolic link would change another file.
  rmSync(target, { force: true, recursive: true });
  const listing = await run(
    "git",
    [...gitArgs, "ls-tree", "-z", rev, "--", path],
    {
      env: trustedEnv(),
    },
  );
  if (listing.code !== 0) {
    throw new Error(
      `Cannot list ${path} at ${rev}: ${tail(listing.stderr, 3)}`,
    );
  }
  const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(listing.stdout);
  if (!match) return;
  const [, mode, blobId] = match as unknown as [string, string, string];
  const blob = await runBytes(
    "git",
    [...gitArgs, "cat-file", "blob", blobId],
    trustedEnv(),
  );
  if (mode === "120000") {
    const link = blob.toString("utf8");
    // A link from the agent's tree may point only to a place inside the tree.
    if (
      options.insideLinksOnly &&
      (isAbsolute(link) ||
        normalize(join(dirname(path), link)).split("/")[0] === "..")
    ) {
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(link, target);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blob, {
      flag: "wx",
      mode: mode === "100755" ? 0o755 : 0o644,
    });
  }
}

/** Put the test-side files of the target commit into `dir`. */
export async function overlayTests(
  repo: string,
  sha: string,
  files: readonly ChangedFile[],
  dir: string,
): Promise<void> {
  for (const file of files)
    await materialize(["-C", repo], sha, file.path, dir);
}

export interface AgentChange {
  added: number;
  deleted: number;
  files: number;
  patch: string;
  /** Every path that differs between the two trees. */
  paths: string[];
  /** The paths among them that the second tree no longer has. */
  removed: string[];
}

/** Compare two trees that the harness recorded. Nothing here reads the agent's own repository. */
export async function compareTrees(
  sandbox: Sandbox,
  before: string,
  after: string,
): Promise<AgentChange> {
  const common = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const numstat = await must(
    "git diff --numstat",
    trustedGit(sandbox, [...common, "--numstat", before, after]),
  );
  let added = 0;
  let deleted = 0;
  let files = 0;
  for (const line of numstat.split("\n")) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!match) continue;
    files += 1;
    added += match[1] === "-" ? 0 : Number(match[1]);
    deleted += match[2] === "-" ? 0 : Number(match[2]);
  }
  const names = await must(
    "git diff --name-only",
    trustedGit(sandbox, [...common, "--name-only", "-z", before, after]),
  );
  const gone = await must(
    "git diff --diff-filter=D",
    trustedGit(sandbox, [
      ...common,
      "--name-only",
      "--diff-filter=D",
      "-z",
      before,
      after,
    ]),
  );
  const patch = await must(
    "git diff",
    trustedGit(sandbox, [...common, before, after]),
  );
  return {
    added,
    deleted,
    files,
    patch,
    paths: names.split("\0").filter(Boolean),
    removed: gone.split("\0").filter(Boolean),
  };
}

/**
 * Build the directory in which the change is graded. It starts as the tree
 * the agent started from, then receives the agent's changes to files that are
 * not on the test side. Edits to test helpers and test files that the agent
 * added never arrive here, and the caller overlays the original tests last.
 *
 * The directory is new, so nothing the agent started can be holding it open.
 */
export async function createGradingDir(
  sandbox: Sandbox,
  before: string,
  after: string,
  changedPaths: readonly string[],
  classifier: Classifier,
  testPaths: readonly string[] = [],
  removedPaths: readonly string[] = [],
): Promise<{ dir: string; dispose(): void }> {
  const { dispose, root } = privateDir("homefield-grade-");
  const dir = join(root, "repo");
  const gitArgs = ["--git-dir", sandbox.trusted];
  try {
    mkdirSync(dir);
    const listing = await must(
      "git ls-tree",
      trustedGit(sandbox, ["ls-tree", "-r", "--name-only", "-z", before]),
    );
    // The protected set: every test-side path of the starting tree and of the
    // task. Names are compared after case folding, because the file system
    // may treat `Tests/` and `tests/` as one directory.
    const protectedPaths = [
      ...listing
        .split("\0")
        .filter((p) => p !== "" && classifier.kind(p) === "test"),
      ...testPaths,
    ].map(fold);
    await extractTree(gitArgs, before, dir, root);
    const caseBlind = /^\s*ignorecase\s*=\s*true\s*$/im.test(
      sandbox.trustedConfig,
    );
    // Removals first: a directory that became a file, or the reverse,
    // needs the old entries gone before the new one is written.
    const gone = new Set(removedPaths);
    const ordered = [
      ...changedPaths.filter((p) => gone.has(p)),
      ...changedPaths.filter((p) => !gone.has(p)),
    ];
    const applied: string[] = [];
    for (const path of ordered) {
      const folded = fold(path);
      // The rule from mining decides what is a test, on the path as written.
      // Where the file system does not tell `Tests/` from `tests/`, the
      // folded path is classified too: a differently cased name would land
      // in the test directory.
      if (classifier.kind(path) === "test") continue;
      if (
        caseBlind &&
        (classifier.testIgnoringCase(path) ||
          classifier.testIgnoringCase(folded))
      )
        continue;
      // A file or link placed at a test path, or where a test directory
      // belongs, would capture the tests that are written afterwards. A path
      // below a test file has no place either: the file is put back there.
      if (
        protectedPaths.some(
          (t) =>
            t === folded ||
            t.startsWith(`${folded}/`) ||
            folded.startsWith(`${t}/`),
        )
      )
        continue;
      await materialize(gitArgs, after, path, dir, { insideLinksOnly: true });
      applied.push(path);
    }
    // The text of a link was checked above. Now check where each of the
    // agent's links really leads, through any other link on the way.
    const realRoot = realpathSync(dir);
    // Only paths that were written above are looked at, and each one is
    // reached through real directories, never through another link.
    for (const path of applied) {
      let target: string;
      try {
        target = safeTarget(dir, path);
      } catch {
        continue;
      }
      if (!lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
        continue;
      }
      let resolved: string | undefined;
      try {
        resolved = realpathSync(target);
      } catch {
        resolved = undefined;
      }
      const inside =
        resolved !== undefined &&
        (resolved === realRoot || resolved.startsWith(`${realRoot}/`));
      // A link that leads out, or nowhere, is of no use to a fair test run.
      if (!inside) rmSync(target, { force: true });
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return { dir, dispose };
}

export function fold(path: string): string {
  // Lower, upper, lower approximates full case folding: the long s becomes
  // "s", and both forms of the sharp s become "ss".
  return path
    .normalize("NFD")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize("NFC");
}

export interface TestRun {
  exit: number | null;
  ms: number;
  output: string;
  setupFailed: boolean;
  timedOut: boolean;
}

export function testCommand(
  config: RepoConfig,
  task: Pick<Task, "testTargets">,
): string {
  return config.test.replaceAll(
    "{files}",
    task.testTargets.map(shellQuote).join(" "),
  );
}

/** The environment for setup, agents and tests inside a checkout. */
export function sandboxEnv(
  dir: string,
  drop: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PWD: dir };
  // These would point tools at the directory or the virtual environment of
  // the session that started homefield.
  for (const name of ["OLDPWD", "VIRTUAL_ENV", ...drop]) delete env[name];
  // And these would point git at the repository of that session. Identity,
  // credential and configuration variables stay.
  dropRepositoryVariables(env);
  // Inside `node --test`, this variable makes a nested `node --test` exit 0
  // even when its tests fail.
  delete env["NODE_TEST_CONTEXT"];
  // Agents and tests have no use for the license key.
  delete env["HOMEFIELD_LICENSE"];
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
  const result = await shell(testCommand(config, task), {
    cwd: dir,
    env,
    timeoutMs,
  });
  return {
    exit: result.code,
    ms: result.ms,
    output: tail(`${result.stdout}\n${result.stderr}`, 40),
    setupFailed: false,
    timedOut: result.timedOut,
  };
}
