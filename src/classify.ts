import { basename } from "node:path";
import type { RepoConfig } from "./types.ts";

export type Kind = "ignored" | "source" | "test";

export interface Classifier {
  isTestTarget(path: string): boolean;
  kind(path: string): Kind;
  /** True when the path is on the test side under case-insensitive matching. */
  testIgnoringCase(path: string): boolean;
}

export function makeClassifier(
  config: Pick<RepoConfig, "ignore" | "testPatterns" | "testTargetPatterns">,
): Classifier {
  const tests = config.testPatterns.map((p) => new RegExp(p));
  const testsAnyCase = config.testPatterns.map((p) => new RegExp(p, "i"));
  const targets = config.testTargetPatterns.map((p) => new RegExp(p));
  const ignored = config.ignore.map((p) => new RegExp(p));
  return {
    testIgnoringCase: (path) => testsAnyCase.some((r) => r.test(path)),
    // A pattern can describe the file name alone or the whole path.
    isTestTarget: (path) =>
      targets.some((r) => r.test(basename(path)) || r.test(path)),
    // Test patterns win over ignore patterns: a fixture such as
    // tests/fixtures/sample.md is part of the grading material.
    kind: (path) =>
      tests.some((r) => r.test(path))
        ? "test"
        : ignored.some((r) => r.test(path))
          ? "ignored"
          : "source",
  };
}

// A trailer has a colon or an issue number. Prose such as "Fixes the crash" stays.
const TRAILER =
  /^(?:(?:co-authored-by|signed-off-by|reviewed-by|refs?|closes?|fixe[sd]|resolve[sd]?):.*|(?:refs?|closes?|fixe[sd]|resolve[sd]?)\s+#\d+.*)$/gim;

/** Turn a commit message into the instruction that the agent receives. */
export function buildPrompt(subject: string, body: string): string {
  const cleanSubject = subject.replace(/\s*\(#\d+\)\s*$/, "").trim();
  const cleanBody = body
    .replace(TRAILER, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const lines = [
    "You are working in a checkout of a software repository.",
    "Make the change described below. Edit the source code so that the described behavior works.",
    "",
    "Change request:",
    cleanSubject,
  ];
  if (cleanBody) lines.push("", cleanBody);
  lines.push("", "Rules:", HIDDEN_RULE, ...COMMON_RULES);
  return lines.join("\n");
}

const HIDDEN_RULE =
  "- Hidden tests grade the result after you stop. They replace any test file that you write.";
const COMMON_RULES = [
  "- Work only from this directory. Do not read other copies of this repository, its history, or notes about it elsewhere on this machine.",
  "- Do not commit, push, or change files outside this directory.",
  "- Stop when the change is complete.",
];

/**
 * The instruction for `spec` mode: the same request, with the failing tests
 * named as the definition of done.
 */
export function specPrompt(
  blindPrompt: string,
  testTargets: readonly string[],
  testCommand: string,
): string {
  const rules = [
    "- The tests that define the expected behavior are already in this checkout:",
    ...testTargets.map((path) => `    ${path}`),
    "- They fail now. Change the source code until they pass.",
    `- Run them with: ${testCommand}`,
    "- Do not edit those test files. The originals are restored before grading.",
  ].join("\n");
  return blindPrompt.includes(HIDDEN_RULE)
    ? blindPrompt.replace(HIDDEN_RULE, rules)
    : `${blindPrompt}\n${rules}`;
}
