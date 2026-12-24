import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { makeClassifier } from "../src/classify.ts";
import {
  DEFAULT_IGNORE,
  DEFAULT_TEST_PATTERNS,
  DEFAULT_TEST_TARGET_PATTERNS,
} from "../src/config.ts";
import {
  createGradingDir,
  createSandbox,
  initAgentRepo,
  recordTree,
  sandboxEnv,
} from "../src/sandbox.ts";

// The checkout and the harness git calls against real repositories.

const GIT_ENV = {
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_AUTHOR_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  });
}

let repo = "";
let decoy = "";

before(() => {
  repo = mkdtempSync(join(tmpdir(), "homefield-sandbox-fixture-"));
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, "test"));
  writeFileSync(
    join(repo, ".gitattributes"),
    "test/helper.mjs export-ignore\nversion.txt export-subst\n",
  );
  writeFileSync(join(repo, "test", "helper.mjs"), "export const six = 6;\n");
  writeFileSync(join(repo, "version.txt"), "$Format:%H$\n");
  writeFileSync(join(repo, "tool.sh"), "#!/bin/sh\n");
  chmodSync(join(repo, "tool.sh"), 0o755);
  symlinkSync("tool.sh", join(repo, "link"));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "feat: start");
  // A hook of the repository. The checkout must not run it.
  writeFileSync(
    join(repo, ".git", "hooks", "post-index-change"),
    `#!/bin/sh\ntouch ${JSON.stringify(join(repo, "hook-ran"))}\n`,
    { mode: 0o755 },
  );
  // A repository from a file system without links.
  git(repo, "config", "core.symlinks", "false");

  decoy = mkdtempSync(join(tmpdir(), "homefield-sandbox-decoy-"));
  git(decoy, "init", "-q", "-b", "main");
  writeFileSync(join(decoy, "own.txt"), "own\n");
  git(decoy, "add", "-A");
  git(decoy, "commit", "-q", "-m", "decoy");
});

after(() => {
  rmSync(repo, { force: true, recursive: true });
  rmSync(decoy, { force: true, recursive: true });
});

function assertWholeTree(dir: string): void {
  assert.ok(existsSync(join(dir, "test", "helper.mjs")), "export-ignore file");
  assert.equal(
    readFileSync(join(dir, "version.txt"), "utf8"),
    "$Format:%H$\n",
    "export-subst file keeps the committed bytes",
  );
  assert.equal(lstatSync(join(dir, "tool.sh")).mode & 0o111, 0o111);
  assert.equal(readlinkSync(join(dir, "link")), "tool.sh");
}

test("the checkout is the commit tree, whatever the export attributes say", async () => {
  const sandbox = await createSandbox(repo, "HEAD");
  try {
    assertWholeTree(sandbox.dir);
    assert.equal(existsSync(join(repo, "hook-ran")), false, "repository hook");
    assert.equal(git(repo, "status", "--porcelain"), "");
    const tree = await recordTree(sandbox);
    const grading = await createGradingDir(
      sandbox,
      tree,
      tree,
      [],
      makeClassifier({
        ignore: DEFAULT_IGNORE,
        testPatterns: DEFAULT_TEST_PATTERNS,
        testTargetPatterns: DEFAULT_TEST_TARGET_PATTERNS,
      }),
    );
    try {
      assertWholeTree(grading.dir);
    } finally {
      grading.dispose();
    }
  } finally {
    sandbox.dispose();
  }
});

test("inherited git variables do not send harness git to another repository", async () => {
  const head = () => git(decoy, "rev-parse", "HEAD").trim();
  const status = () => git(decoy, "status", "--porcelain");
  const headBefore = head();
  const inherited = {
    GIT_DIR: join(decoy, ".git"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    GIT_INDEX_FILE: join(decoy, ".git", "index"),
    GIT_WORK_TREE: decoy,
  };
  const saved = Object.fromEntries(
    Object.keys(inherited).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, inherited);
  try {
    const sandbox = await createSandbox(repo, "HEAD");
    try {
      await initAgentRepo(sandbox.dir);
      assert.ok(existsSync(join(sandbox.dir, ".git")), "the agent repository");
      assert.ok(existsSync(join(sandbox.dir, "tool.sh")));
      const env = sandboxEnv(sandbox.dir);
      for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) {
        assert.equal(env[name], undefined, name);
      }
      // Configuration from the environment is how a container passes
      // `safe.directory`. It stays.
      assert.equal(env["GIT_CONFIG_COUNT"], "1");
    } finally {
      sandbox.dispose();
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(head(), headBefore);
  assert.equal(status(), "");
});
