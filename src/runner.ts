import { randomBytes } from "node:crypto";
import {
  agentVersion,
  buildArgs,
  configuredCodexModel,
  parseOutput,
} from "./agents.ts";
import { run, tail } from "./proc.ts";
import { specPrompt } from "./classify.ts";
import {
  createSandbox,
  diffAgainstBaseline,
  overlayTests,
  runTests,
  testCommand,
} from "./sandbox.ts";
import type { Store } from "./store.ts";
import type { AgentSpec, Mode, Outcome, RepoConfig, RunRecord, Task } from "./types.ts";

async function snapshot(dir: string, message: string): Promise<void> {
  await run("git", ["add", "-A"], { cwd: dir });
  await run(
    "git",
    [
      "-c",
      "user.name=homefield",
      "-c",
      "user.email=homefield@localhost",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      message,
    ],
    { cwd: dir },
  );
}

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
  /** Default: `spec`. */
  mode?: Mode;
  keepSandbox?: boolean;
  repo: string;
  testTimeoutMs: number;
}

export async function execute(
  item: RunPlanItem,
  config: RepoConfig,
  store: Store,
  options: ExecuteOptions,
): Promise<RunRecord> {
  const { agent, task, trial } = item;
  const runId = `${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}-${randomBytes(3).toString("hex")}`;
  const startedAt = new Date().toISOString();
  const version = await agentVersion(agent);
  const sandbox = await createSandbox(options.repo, task.parent);
  const mode: Mode = options.mode ?? "spec";
  const base = {
    agent: agent.name,
    mode,
    agentVersion: version,
    requestedModel: agent.model,
    runId,
    startedAt,
    task: task.id,
    trial,
  };
  try {
    // Dependencies are installed before the agent starts, so that install
    // time is not charged to the agent and its own test runs work.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of agent.dropEnv ?? []) delete env[name];
    delete env["VIRTUAL_ENV"];
    if (config.setup) {
      const setup = await run("/bin/sh", ["-c", config.setup], {
        cwd: sandbox.dir,
        env,
        timeoutMs: options.testTimeoutMs,
      });
      if (setup.code !== 0) {
        return {
          ...base,
          agentMs: 0,
          diff: { added: 0, deleted: 0, files: 0 },
          finishedAt: new Date().toISOString(),
          outcome: "setup-error",
          testExit: setup.code,
          testTail: tail(`${setup.stdout}\n${setup.stderr}`, 20),
          usage: { models: [] },
        };
      }
      // Setup output such as a virtual environment must not count as agent work.
      await snapshot(sandbox.dir, "setup");
    }

    let prompt = task.prompt;
    if (mode === "spec") {
      // The tests become part of the starting point, so the recorded diff
      // holds only what the agent changed.
      await overlayTests(options.repo, task.sha, task.testFiles, sandbox.dir);
      await snapshot(sandbox.dir, "tests");
      prompt = specPrompt(task.prompt, task.testTargets, testCommand(config, task));
    }

    const agentRun = await run(agent.command, buildArgs(agent, prompt, sandbox.dir), {
      cwd: sandbox.dir,
      env,
      input: agent.promptVia === "stdin" ? prompt : undefined,
      timeoutMs: options.agentTimeoutMs,
    });
    const transcript = store.saveTranscript(runId, agentRun.stdout, agentRun.stderr);
    const parsed = parseOutput(agent, agentRun.stdout);
    const { error, ...usage } = parsed;
    if (usage.models.length === 0) {
      const fallback =
        agent.model ?? (agent.parser === "codex-jsonl" ? configuredCodexModel() : undefined);
      if (fallback) usage.models = [`${fallback} (configured)`];
    }

    const diff = await diffAgainstBaseline(sandbox.dir);
    const patch = diff.files > 0 ? store.savePatch(runId, diff.patch) : undefined;

    let outcome: Outcome;
    let testExit: number | null = null;
    let testTail = "";
    if (agentRun.timedOut) {
      outcome = "timeout";
    } else if (diff.files === 0) {
      outcome = agentRun.code === 0 && !error ? "no-change" : "agent-error";
      testTail = tail(`${error ?? ""}\n${agentRun.stderr}`, 20);
    } else {
      outcome = "fail";
    }
    // A partial change is still graded: an agent that ran out of time or
    // exited with an error may have finished the work.
    if (diff.files > 0) {
      await overlayTests(options.repo, task.sha, task.testFiles, sandbox.dir);
      const tests = await runTests(config, task, sandbox.dir, options.testTimeoutMs);
      testExit = tests.exit;
      testTail = tests.output;
      if (!tests.setupFailed && !tests.timedOut && tests.exit === 0) {
        outcome = agentRun.timedOut ? "timeout" : "pass";
      }
    }
    return {
      ...base,
      agentMs: agentRun.ms,
      diff: { added: diff.added, deleted: diff.deleted, files: diff.files },
      finishedAt: new Date().toISOString(),
      outcome,
      patch,
      testExit,
      testTail,
      transcript,
      usage,
    };
  } finally {
    if (!options.keepSandbox) sandbox.dispose();
  }
}
