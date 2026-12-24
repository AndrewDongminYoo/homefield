// Which runs a `run` command starts, and which commits `mine` checks again.
// These decide what is billed, so they are pure functions with tests.
import { isFinal } from "./mine.ts";
import { plan } from "./runner.ts";
import type { RunPlanItem } from "./runner.ts";
import { isGraded } from "./stats.ts";
import { nextTrial, rotate } from "./team.ts";
import type { AgentSpec, Mode, RunRecord, Task } from "./types.ts";

export interface TaskSelection {
  /** How many tasks to take. */
  count: number;
  now: Date;
  /** Task id prefixes. When set, only matching tasks are considered. */
  only?: readonly string[];
  /** Take the tasks of the day in rotation, not the first ones. */
  rotate: boolean;
}

export function selectTasks(
  tasks: readonly Task[],
  selection: TaskSelection,
): Task[] {
  let pool = tasks.filter((t) => t.validation?.failToPass);
  const only = selection.only;
  if (only) {
    pool = pool.filter((t) => only.some((id) => t.id.startsWith(id)));
  }
  return selection.rotate
    ? rotate(pool, selection.count, selection.now)
    : pool.slice(0, selection.count);
}

export interface RunSelection {
  mode: Mode;
  /** Number each run after the trials that are already recorded. */
  nextTrial: boolean;
  /** Leave out runs that already have a verdict. */
  resume: boolean;
  trials: number;
}

/**
 * The runs to start. With `resume`, a run is left out only when the log holds
 * a verdict for it. A record of a harness error, a usage limit or an
 * interrupt is not a verdict, so that run is done again.
 */
export function selectRuns(
  tasks: readonly Task[],
  agents: readonly AgentSpec[],
  recorded: readonly RunRecord[],
  selection: RunSelection,
): RunPlanItem[] {
  let items = plan(tasks, agents, selection.trials);
  if (selection.nextTrial) {
    // Number after the recorded trials. Several trials in one batch get
    // successive numbers.
    for (const item of items) {
      const first = nextTrial(
        recorded,
        item.task.id,
        item.agent.name,
        selection.mode,
      );
      item.trial = first + item.trial - 1;
    }
  }
  if (selection.resume) {
    const key = (task: string, agent: string, trial: number) =>
      `${task} ${agent} ${trial}`;
    const done = new Set(
      recorded
        .filter((r) => (r.mode ?? "blind") === selection.mode && isGraded(r))
        .map((r) => key(r.task, r.agent, r.trial)),
    );
    items = items.filter(
      (i) => !done.has(key(i.task.id, i.agent.name, i.trial)),
    );
  }
  return items;
}

/**
 * What `mine` does with a commit it has seen before: `keep` it as a task,
 * `skip` it as rejected, or `check` it again. Only a verdict that a retry
 * cannot change is reused.
 */
export function mineDecision(
  previous: Task | undefined,
  revalidate: boolean,
): "check" | "keep" | "skip" {
  if (!previous?.validation || revalidate || !isFinal(previous.validation)) {
    return "check";
  }
  return previous.validation.failToPass ? "keep" : "skip";
}
