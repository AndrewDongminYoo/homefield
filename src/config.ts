import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoConfig } from "./types.ts";

export const DEFAULT_TEST_PATTERNS = [
  String.raw`(^|/)(tests?|__tests__|specs?|testdata|fixtures|integration_test|e2e)/`,
  String.raw`(^|/)test_[^/]*\.py$`,
  String.raw`(^|/)conftest\.py$`,
  String.raw`_test\.(py|dart|go|rb|exs?)$`,
  String.raw`\.(test|spec)\.[cm]?[jt]sx?$`,
];

export const DEFAULT_TEST_TARGET_PATTERNS = [
  String.raw`^test_.*\.py$`,
  String.raw`_test\.(py|dart|go|rb|exs?)$`,
  String.raw`\.(test|spec)\.[cm]?[jt]sx?$`,
  // Cargo integration tests. Unit tests inside src/ are not detected.
  String.raw`(^|/)tests/[^/]+\.rs$`,
];

export const DEFAULT_IGNORE = [
  String.raw`\.(md|mdx|rst|txt)$`,
  String.raw`(^|/)(LICENSE|CHANGELOG|NOTICE)[^/]*$`,
  String.raw`(^|/)\.(github|trunk|vscode|idea|cspell|husky)/`,
  String.raw`(^|/)(uv\.lock|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|pubspec\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|poetry\.lock)$`,
  String.raw`(^|/)docs?/`,
  String.raw`(^|/)\.[^/]+$`,
  String.raw`\.(png|jpe?g|gif|svg|webp|ico|pdf)$`,
  String.raw`(^|/)cspell[^/]*\.(ya?ml|json)$`,
];

interface Detected {
  ecosystem: string;
  setup: string | null;
  /**
   * Which test files this ecosystem's runner can take. A repository can hold
   * tests in a second language, and those must not go to this runner.
   */
  targets?: string[];
  test: string;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Guess the setup and test commands from the files at the repository root. */
export function detect(repo: string): Detected | null {
  const has = (name: string) => existsSync(join(repo, name));
  if (has("pyproject.toml") || has("setup.py")) {
    // pytest only where the project names it. A project without it uses the
    // standard library runner, which also takes file paths.
    const manifests = [
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "requirements.txt",
      "requirements-dev.txt",
    ]
      .filter(has)
      .map((name) => readFileSync(join(repo, name), "utf8"))
      .join("\n");
    // The standard library runner imports a test file by its path and then
    // cannot find helper modules next to it. Discovery from the test
    // directory can, so the whole suite runs and `{files}` is not used.
    const suite = has("tests") ? " -s tests" : has("test") ? " -s test" : "";
    const pytest = /\bpytest\b/.test(manifests);
    const runner = pytest
      ? "pytest -q -x {files}"
      : `python -m unittest discover${suite}`;
    const targets = [String.raw`^test_.*\.py$`, String.raw`_test\.py$`];
    if (has("uv.lock")) {
      return {
        ecosystem: "python-uv",
        setup: "uv sync --quiet",
        targets,
        test: `uv run --quiet ${runner}`,
      };
    }
    return {
      ecosystem: "python",
      setup: null,
      targets,
      // `python` is missing on many machines; `python3` is the common name.
      test: `python3 -m ${runner.replace(/^python -m /, "")}`,
    };
  }
  if (has("pubspec.yaml")) {
    const pubspec = readFileSync(join(repo, "pubspec.yaml"), "utf8");
    const flutter = /^\s+sdk:\s*flutter\s*$/m.test(pubspec);
    const targets = [String.raw`_test\.dart$`];
    return flutter
      ? {
          ecosystem: "flutter",
          setup: "flutter pub get",
          targets,
          test: "flutter test {files}",
        }
      : {
          ecosystem: "dart",
          setup: "dart pub get",
          targets,
          test: "dart test {files}",
        };
  }
  if (has("package.json")) {
    const pkg = readJson(join(repo, "package.json")) ?? {};
    const deps = {
      ...(pkg["dependencies"] as Record<string, string> | undefined),
      ...(pkg["devDependencies"] as Record<string, string> | undefined),
    };
    const pm = has("pnpm-lock.yaml")
      ? "pnpm"
      : has("bun.lock") || has("bun.lockb")
        ? "bun"
        : has("yarn.lock")
          ? "yarn"
          : "npm";
    const setup =
      pm === "pnpm"
        ? "pnpm install --frozen-lockfile --silent"
        : pm === "bun"
          ? "bun install --frozen-lockfile"
          : pm === "yarn"
            ? "yarn install --immutable"
            : "npm ci --silent";
    const exec = pm === "npm" ? "npx" : pm === "bun" ? "bunx" : `${pm} exec`;
    const targets = [String.raw`\.(test|spec)\.[cm]?[jt]sx?$`];
    if ("vitest" in deps) {
      return {
        ecosystem: `node-${pm}`,
        setup,
        targets,
        test: `${exec} vitest run {files}`,
      };
    }
    if ("jest" in deps) {
      return {
        ecosystem: `node-${pm}`,
        setup,
        targets,
        test: `${exec} jest {files}`,
      };
    }
    if (pm === "bun") {
      return {
        ecosystem: "node-bun",
        setup,
        targets,
        test: "bun test {files}",
      };
    }
    // Some projects test the compiled output: their test scripts start with
    // a build. Then the build must run before the tests here too.
    const scripts = (pkg["scripts"] ?? {}) as Record<string, string>;
    const buildFirst =
      typeof scripts["build"] === "string" &&
      Object.entries(scripts).some(
        ([name, body]) =>
          /^(pre)?test/.test(name) &&
          /\b(pnpm|yarn|bun|npm)( run)? build\s*&&/.test(body),
      );
    const run = pm === "npm" ? "npm run" : `${pm} run`;
    return {
      ecosystem: `node-${pm}`,
      setup,
      targets,
      test: buildFirst
        ? `${run} build && node --test {files}`
        : "node --test {files}",
    };
  }
  if (has("Cargo.toml")) {
    return { ecosystem: "rust", setup: null, test: "cargo test --quiet" };
  }
  if (has("go.mod")) {
    return { ecosystem: "go", setup: null, test: "go test ./..." };
  }
  return null;
}

export function loadConfig(repo: string): RepoConfig & { ecosystem: string } {
  const file = readJson(join(repo, "homefield.json")) ?? {};
  const detected = detect(repo);
  const test = (file["test"] as string | undefined) ?? detected?.test;
  if (!test) {
    throw new Error(
      `Cannot detect how to run tests in ${repo}. Add homefield.json with a "test" command.`,
    );
  }
  return {
    agents: file["agents"] as RepoConfig["agents"],
    prices: file["prices"] as RepoConfig["prices"],
    ecosystem: detected?.ecosystem ?? "custom",
    ignore: (file["ignore"] as string[] | undefined) ?? DEFAULT_IGNORE,
    setup:
      "setup" in file
        ? (file["setup"] as string | null)
        : (detected?.setup ?? null),
    test,
    testPatterns:
      (file["testPatterns"] as string[] | undefined) ?? DEFAULT_TEST_PATTERNS,
    testTargetPatterns:
      (file["testTargetPatterns"] as string[] | undefined) ??
      detected?.targets ??
      DEFAULT_TEST_TARGET_PATTERNS,
  };
}
