import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSpec, RepoConfig } from "./types.ts";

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

const CONFIG_FILE = "homefield.json";

const PARSERS: readonly AgentSpec["parser"][] = [
  "agy-json",
  "claude-json",
  "codex-jsonl",
  "opencode-json",
  "text",
];

const SETTINGS: readonly string[] = [
  "agents",
  "ignore",
  "prices",
  "setup",
  "test",
  "testPatterns",
  "testTargetPatterns",
];

/** `$schema` is the key that editors read to find a schema; it sets nothing. */
const KEYS: readonly string[] = ["$schema", ...SETTINGS];

function invalid(key: string, expected: string): Error {
  return new Error(`${CONFIG_FILE}: "${key}" must be ${expected}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * The user's file, or an empty object when there is none. A file that exists
 * and cannot be used is an error: falling back to the detected commands would
 * start runs with settings that the user did not choose.
 */
function readConfigFile(repo: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(join(repo, CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${CONFIG_FILE}: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${CONFIG_FILE}: ${(error as Error).message}`);
  }
  if (!isRecord(value)) {
    throw new Error(`${CONFIG_FILE}: the file must hold a JSON object`);
  }
  // A mistyped key, such as "tests" for "test", would leave the detected
  // command in place and start runs that the user did not configure.
  const unknown = Object.keys(value)
    .filter((key) => !KEYS.includes(key))
    .sort();
  if (unknown.length > 0) {
    const names = unknown.map((key) => `"${key}"`).join(", ");
    const verb = unknown.length === 1 ? "is not a setting" : "are not settings";
    throw new Error(
      `${CONFIG_FILE}: ${names} ${verb}. The settings are ${SETTINGS.join(", ")}.`,
    );
  }
  return value;
}

function optionalCommand(
  file: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = file[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(key, "a command, as a string that is not empty");
  }
  return value;
}

function optionalPatterns(
  file: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = file[key];
  if (value === undefined) return undefined;
  if (!isStrings(value)) throw invalid(key, "a list of regular expressions");
  for (const pattern of value) {
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new Error(`${CONFIG_FILE}: "${key}": ${(error as Error).message}`);
    }
  }
  return value;
}

function optionalAgents(value: unknown): RepoConfig["agents"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid("agents", "an object keyed by name");
  for (const [name, spec] of Object.entries(value)) {
    const key = `agents.${name}`;
    if (!isRecord(spec)) throw invalid(key, "an object");
    if (typeof spec["command"] !== "string" || spec["command"] === "") {
      throw invalid(`${key}.command`, "a string that is not empty");
    }
    if (!isStrings(spec["args"])) {
      throw invalid(`${key}.args`, "a list of strings");
    }
    if (!PARSERS.includes(spec["parser"] as AgentSpec["parser"])) {
      throw invalid(`${key}.parser`, `one of ${PARSERS.join(", ")}`);
    }
    if (spec["dropEnv"] !== undefined && !isStrings(spec["dropEnv"])) {
      throw invalid(`${key}.dropEnv`, "a list of strings");
    }
    if (spec["model"] !== undefined && typeof spec["model"] !== "string") {
      throw invalid(`${key}.model`, "a string");
    }
    if (
      spec["promptVia"] !== undefined &&
      spec["promptVia"] !== "arg" &&
      spec["promptVia"] !== "stdin"
    ) {
      throw invalid(`${key}.promptVia`, '"arg" or "stdin"');
    }
  }
  return value as RepoConfig["agents"];
}

function optionalPrices(value: unknown): RepoConfig["prices"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid("prices", "an object keyed by model");
  const isPrice = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  for (const [model, price] of Object.entries(value)) {
    const key = `prices.${model}`;
    if (!isRecord(price)) throw invalid(key, "an object");
    for (const field of ["input", "output"]) {
      if (!isPrice(price[field])) {
        throw invalid(`${key}.${field}`, "a number that is not negative");
      }
    }
    if (price["cachedInput"] !== undefined && !isPrice(price["cachedInput"])) {
      throw invalid(`${key}.cachedInput`, "a number that is not negative");
    }
  }
  return value as RepoConfig["prices"];
}

export function loadConfig(repo: string): RepoConfig & { ecosystem: string } {
  const file = readConfigFile(repo);
  const detected = detect(repo);
  const test = optionalCommand(file, "test") ?? detected?.test;
  if (!test) {
    throw new Error(
      `Cannot detect how to run tests in ${repo}. Add ${CONFIG_FILE} with a "test" command.`,
    );
  }
  return {
    agents: optionalAgents(file["agents"]),
    prices: optionalPrices(file["prices"]),
    ecosystem: detected?.ecosystem ?? "custom",
    ignore: optionalPatterns(file, "ignore") ?? DEFAULT_IGNORE,
    // `"setup": null` turns the detected setup off.
    setup:
      file["setup"] === null
        ? null
        : (optionalCommand(file, "setup") ?? detected?.setup ?? null),
    test,
    testPatterns:
      optionalPatterns(file, "testPatterns") ?? DEFAULT_TEST_PATTERNS,
    testTargetPatterns:
      optionalPatterns(file, "testTargetPatterns") ??
      detected?.targets ??
      DEFAULT_TEST_TARGET_PATTERNS,
  };
}
