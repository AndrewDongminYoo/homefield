import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { RunRecord, Task } from "./types.ts";

/** Results live outside the benchmarked repository, so a run never makes it dirty. */
export function defaultDataDir(repo: string): string {
  const base =
    process.env["HOMEFIELD_HOME"] ??
    join(
      process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share"),
      "homefield",
    );
  const abs = resolve(repo);
  const digest = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  return join(base, `${basename(abs)}-${digest}`);
}

/** Damaged lines that this process already named, so that each is named once. */
const reported = new Set<string>();

export class Store {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    // Patches and transcripts can hold anything the agent read, so the
    // data is readable by its owner only.
    mkdirSync(join(dir, "patches"), { mode: 0o700, recursive: true });
    chmodSync(dir, 0o700);
  }

  private get tasksPath(): string {
    return join(this.dir, "tasks.json");
  }

  private get runsPath(): string {
    return join(this.dir, "runs.jsonl");
  }

  loadTasks(): Task[] {
    if (!existsSync(this.tasksPath)) return [];
    try {
      return JSON.parse(readFileSync(this.tasksPath, "utf8")) as Task[];
    } catch (error) {
      throw new Error(`${this.tasksPath}: ${(error as Error).message}`);
    }
  }

  saveTasks(tasks: readonly Task[]): void {
    writeFileSync(this.tasksPath, `${JSON.stringify(tasks, null, 2)}\n`);
  }

  /**
   * The file is the only copy of the history, and it grows by one line for
   * each run. A line that does not parse, for example an append that a full
   * disk cut off, is left out and named once; the other runs stay usable.
   */
  loadRuns(): RunRecord[] {
    if (!existsSync(this.runsPath)) return [];
    const runs: RunRecord[] = [];
    const lines = readFileSync(this.runsPath, "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (line.trim() === "") continue;
      try {
        runs.push(JSON.parse(line) as RunRecord);
      } catch (error) {
        const place = `${this.runsPath}:${index + 1}`;
        if (!reported.has(place)) {
          reported.add(place);
          process.stderr.write(
            `homefield: ${place}: skipped a line that does not parse (${(error as Error).message})\n`,
          );
        }
      }
    }
    return runs;
  }

  appendRun(record: RunRecord): void {
    appendFileSync(this.runsPath, `${JSON.stringify(record)}\n`, {
      mode: 0o600,
    });
  }

  /** Keep what the agent printed, so that a failed run can be read afterwards. */
  saveTranscript(runId: string, stdout: string, stderr: string): string {
    const name = join("transcripts", `${runId}.log`);
    mkdirSync(join(this.dir, "transcripts"), { mode: 0o700, recursive: true });
    writeFileSync(
      join(this.dir, name),
      `${stdout}
--- stderr ---
${stderr}
`,
      { mode: 0o600 },
    );
    return name;
  }

  readTranscript(record: Pick<RunRecord, "transcript">): string | undefined {
    if (!record.transcript) return undefined;
    const path = join(this.dir, record.transcript);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  readPatch(record: Pick<RunRecord, "patch">): string | undefined {
    if (!record.patch) return undefined;
    const path = join(this.dir, record.patch);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  savePatch(runId: string, patch: string): string {
    const name = join("patches", `${runId}.patch`);
    writeFileSync(join(this.dir, name), patch, { mode: 0o600 });
    return name;
  }
}
