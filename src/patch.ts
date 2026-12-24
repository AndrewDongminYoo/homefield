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
