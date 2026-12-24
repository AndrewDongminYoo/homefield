import type { Classifier } from "./classify.ts";

export interface PatchStats {
  /** Added plus deleted lines in files that are neither tests nor ignored. */
  sourceLines: number;
  testLines: number;
}

/** Count changed lines of a unified diff, split by what kind of file they are in. */
export function patchStats(patch: string, classifier: Classifier): PatchStats {
  let kind: ReturnType<Classifier["kind"]> = "ignored";
  let inHunk = false;
  let sourceLines = 0;
  let testLines = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = / b\/(.+)$/.exec(line);
      kind = match ? classifier.kind(match[1]!) : "ignored";
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") || line.startsWith("-")) {
      if (kind === "source") sourceLines += 1;
      else if (kind === "test") testLines += 1;
    }
  }
  return { sourceLines, testLines };
}

/** True when `text` names `path` itself, and not a longer path that starts the same way. */
export function namesPath(text: string, path: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(path, from);
    if (at === -1) return false;
    const next = text[at + path.length] ?? "";
    if (!/[\w.-]/.test(next)) return true;
    from = at + 1;
  }
}

/**
 * Take machine-specific paths out of text that goes into a report: the home
 * directory becomes `~` and a temporary sandbox directory becomes `<tmp>`.
 * A report is made to be shared, and test output is full of such paths.
 */
export function scrubPaths(text: string, home: string, user = ""): string {
  let out = text;
  if (home.length > 1) out = out.replaceAll(home, "~");
  out = out
    .replace(
      /(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+\/T\/homefield-[^/\s]+/g,
      "<tmp>",
    )
    .replace(/(?:\/private)?\/tmp\/homefield-[^/\s]+/g, "<tmp>")
    // Any other per-user temporary directory, also when a tool cut it short.
    .replace(
      /(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+(?:\/T)?/g,
      "<tmp>",
    );
  // Tools such as pytest name their directories after the account.
  if (user.length > 2) out = out.replaceAll(`-of-${user}`, "-of-user");
  return out;
}
