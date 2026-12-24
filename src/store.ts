import { createHash } from "node:crypto";
import {
  appendFileSync,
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

export class Store {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(join(dir, "patches"), { recursive: true });
  }

  private get tasksPath(): string {
    return join(this.dir, "tasks.json");
  }

  private get runsPath(): string {
    return join(this.dir, "runs.jsonl");
  }

  loadTasks(): Task[] {
    if (!existsSync(this.tasksPath)) return [];
    return JSON.parse(readFileSync(this.tasksPath, "utf8")) as Task[];
  }

  saveTasks(tasks: readonly Task[]): void {
    writeFileSync(this.tasksPath, `${JSON.stringify(tasks, null, 2)}\n`);
  }

  loadRuns(): RunRecord[] {
    if (!existsSync(this.runsPath)) return [];
    return readFileSync(this.runsPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as RunRecord);
  }

  appendRun(record: RunRecord): void {
    appendFileSync(this.runsPath, `${JSON.stringify(record)}\n`);
  }

  /** Keep what the agent printed, so that a failed run can be read afterwards. */
  saveTranscript(runId: string, stdout: string, stderr: string): string {
    const name = join("transcripts", `${runId}.log`);
    mkdirSync(join(this.dir, "transcripts"), { recursive: true });
    writeFileSync(
      join(this.dir, name),
      `${stdout}\n--- stderr ---\n${stderr}\n`,
    );
    return name;
  }

  readPatch(record: Pick<RunRecord, "patch">): string | undefined {
    if (!record.patch) return undefined;
    const path = join(this.dir, record.patch);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  savePatch(runId: string, patch: string): string {
    const name = join("patches", `${runId}.patch`);
    writeFileSync(join(this.dir, name), patch);
    return name;
  }
}
