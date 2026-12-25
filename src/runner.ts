import { randomBytes } from "node:crypto";
import {
  agentVersion,
  buildArgs,
  configuredCodexModel,
  parseOutput,
} from "./agents.ts";
import { makeClassifier, specPrompt } from "./classify.ts";
import { isShuttingDown, run, shell, tail } from "./proc.ts";
import {
  compareTrees,
  createGradingDir,
  createSandbox,
  initAgentRepo,
  overlayTests,
  recordTree,
  runTests,
  sandboxEnv,
  testCommand,
} from "./sandbox.ts";
import type { AgentChange } from "./sandbox.ts";
import type { Store } from "./store.ts";
import type {
  AgentSpec,
  Mode,
  Outcome,
  RepoConfig,
  RunRecord,
  Task,
} from "./types.ts";

export interface RunPlanItem {
  agent: AgentSpec;
  task: Task;
  trial: number;
}

/**
 * Order the work so that agents alternate on every task. A rate limit or a
 * slow hour then affects all agents and not only the one that ran last.
 */
export function plan(
  tasks: readonly Task[],
  agents: readonly AgentSpec[],
  trials: number,
): RunPlanItem[] {
  const items: RunPlanItem[] = [];
  for (let trial = 1; trial <= trials; trial += 1) {
    tasks.forEach((task, index) => {
      for (let offset = 0; offset < agents.length; offset += 1) {
        const agent = agents[(index + trial + offset) % agents.length]!;
        items.push({ agent, task, trial });
      }
    });
  }
  return items;
}

export interface ExecuteOptions {
  agentTimeoutMs: number;
  keepSandbox?: boolean;
  /** Default: `spec`. */
  mode?: Mode;
  repo: string;
  testTimeoutMs: number;
}

const NO_DIFF = { added: 0, deleted: 0, files: 0 };

/** Thrown when the program was told to stop while a run was under way. */
export class Interrupted extends Error {
  constructor() {
    super("interrupted");
  }
}

export async function execute(
  item: RunPlanItem,
  config: RepoConfig,
  store: Store,
  options: ExecuteOptions,
): Promise<RunRecord> {
  const { agent, task, trial } = item;
  const runId = `${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
  const mode: Mode = options.mode ?? "spec";
  const base = {
    agent: agent.name,
    agentVersion: await agentVersion(agent),
    mode,
    requestedModel: agent.model,
    runId,
    startedAt: new Date().toISOString(),
    task: task.id,
    trial,
  };
  // What is known so far. A failure of the harness itself keeps these values.
  let partial: Pick<
    RunRecord,
    "agentMs" | "diff" | "patch" | "transcript" | "usage"
  > = {
    agentMs: 0,
    diff: NO_DIFF,
    usage: { models: [] },
  };
  const finish = (
    outcome: Outcome,
    testExit: number | null,
    testTail: string,
  ): RunRecord => ({
    ...base,
    ...partial,
    finishedAt: new Date().toISOString(),
    outcome,
    testExit,
    testTail,
  });

  const cleanup: (() => void)[] = [];
  try {
    const sandbox = await createSandbox(options.repo, task.parent);
    cleanup.push(sandbox.dispose);
    const dir = sandbox.dir;
    const env = sandboxEnv(dir, agent.dropEnv);

    // Dependencies are installed before the agent starts, so that install
    // time is not charged to the agent and its own test runs work.
    if (config.setup) {
      const setup = await shell(config.setup, {
        cwd: dir,
        env,
        timeoutMs: options.testTimeoutMs,
      });
      // A setup that an interrupt stopped is not a setup that failed.
      if (isShuttingDown()) throw new Interrupted();
      if (setup.code !== 0) {
        return finish(
          "setup-error",
          setup.code,
          tail(`${setup.stdout}\n${setup.stderr}`, 20),
        );
      }
    }
    let prompt = task.prompt;
    if (mode === "spec") {
      await overlayTests(options.repo, task.sha, task.testFiles, dir);
      prompt = specPrompt(
        task.prompt,
        task.testTargets,
        testCommand(config, task),
      );
    }
    // The starting point is recorded where the agent cannot change it. In
    // spec mode it includes the tests, so the diff holds only the agent's work.
    const before = await recordTree(sandbox);
    await initAgentRepo(dir);

    const agentRun = await run(agent.command, buildArgs(agent, prompt, dir), {
      cwd: dir,
      env,
      input: agent.promptVia === "stdin" ? prompt : undefined,
      timeoutMs: options.agentTimeoutMs,
    });
    if (isShuttingDown()) throw new Interrupted();
    const { error, ...usage } = parseOutput(agent, agentRun.stdout);
    if (usage.models.length === 0) {
      const fallback =
        agent.model ??
        (agent.parser === "codex-jsonl" ? configuredCodexModel() : undefined);
      if (fallback) usage.models = [`${fallback} (configured)`];
    }
    partial = {
      agentMs: agentRun.ms,
      diff: NO_DIFF,
      transcript: store.saveTranscript(runId, agentRun.stdout, agentRun.stderr),
      usage,
    };
    // Do setup and the tests complete on the tree the agent started from?
    // If they do, the harness works, and what went wrong came from the change.
    const harnessWorks = async (): Promise<boolean> => {
      const control = await createGradingDir(
        sandbox,
        before,
        before,
        [],
        makeClassifier(config),
      );
      cleanup.push(control.dispose);
      await overlayTests(options.repo, task.sha, task.testFiles, control.dir);
      const baseline = await runTests(
        config,
        task,
        control.dir,
        options.testTimeoutMs,
      );
      if (isShuttingDown()) throw new Interrupted();
      return (
        !baseline.setupFailed && !baseline.timedOut && baseline.exit !== null
      );
    };
    // From here on the checkout is what the agent left. When the harness
    // cannot record or grade it, the same rule holds as for a test run that
    // the change ended: a change must not be able to leave the rates.
    const notGradable = async (error: unknown): Promise<RunRecord> => {
      if (error instanceof Interrupted || isShuttingDown()) {
        throw new Interrupted();
      }
      const message = error instanceof Error ? error.message : String(error);
      return finish(
        (await harnessWorks()) ? "fail" : "grade-error",
        null,
        `The change could not be recorded or graded: ${message}`,
      );
    };

    let after: string;
    let change: AgentChange;
    try {
      after = await recordTree(sandbox);
      change = await compareTrees(sandbox, before, after);
    } catch (error) {
      return await notGradable(error);
    }
    partial = {
      ...partial,
      agentMs: agentRun.ms,
      diff: {
        added: change.added,
        deleted: change.deleted,
        files: change.files,
      },
      patch:
        change.files > 0 ? store.savePatch(runId, change.patch) : undefined,
    };

    if (change.files === 0) {
      if (agentRun.timedOut) return finish("timeout", null, "");
      return finish(
        agentRun.code === 0 && !error ? "no-change" : "agent-error",
        null,
        tail(`${error ?? ""}\n${agentRun.stderr}`, 20),
      );
    }

    // A partial change is still graded: an agent that ran out of time or
    // exited with an error may have finished the work. Grading uses a new
    // directory: the starting tree, the agent's changes outside the test
    // side, and the original tests.
    let grading: Awaited<ReturnType<typeof createGradingDir>>;
    try {
      grading = await createGradingDir(
        sandbox,
        before,
        after,
        change.paths,
        makeClassifier(config),
        task.testFiles.map((f) => f.path),
        change.removed,
      );
      cleanup.push(grading.dispose);
      await overlayTests(options.repo, task.sha, task.testFiles, grading.dir);
    } catch (error) {
      return await notGradable(error);
    }
    const tests = await runTests(
      config,
      task,
      grading.dir,
      options.testTimeoutMs,
    );
    if (isShuttingDown()) throw new Interrupted();
    // A test process without an exit status was killed by a signal. That
    // can be the machine, for example out of memory, or the change itself:
    // code that the agent wrote can kill its own test run.
    const killed = tests.exit === null && !tests.timedOut;
    if (tests.setupFailed || tests.timedOut || killed) {
      // Was it the change or the harness? Run the same steps on the starting
      // tree. If they complete there, the change broke setup, made the tests
      // hang or killed them, and that is a failure of the change. A change
      // must not be able to leave the rates by ending its own test run.
      return finish(
        (await harnessWorks()) ? "fail" : "grade-error",
        tests.exit,
        tests.output,
      );
    }
    const passed = tests.exit === 0;
    return finish(
      agentRun.timedOut ? "timeout" : passed ? "pass" : "fail",
      tests.exit,
      tests.output,
    );
  } catch (error) {
    // A run that was cut off by an interrupt has no result at all.
    if (error instanceof Interrupted || isShuttingDown()) {
      throw new Interrupted();
    }
    // One broken run must not lose the batch or the cost already spent on it.
    return finish(
      "grade-error",
      null,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    if (!options.keepSandbox) for (const dispose of cleanup) dispose();
  }
}
