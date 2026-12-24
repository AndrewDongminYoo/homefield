#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { renderHtml, renderMarkdown } from "./report.ts";
import { drift, estimateCost } from "./stats.ts";
import { flagNumber, flagString, parseArgs } from "./args.ts";
import type { Parsed } from "./args.ts";
import { loadConfig } from "./config.ts";
import {
  DEFAULT_MINE_OPTIONS,
  findCandidates,
  isFinal,
  validateTask,
} from "./mine.ts";
import { agentVersion, parseClaude, PRESETS, resolveAgent } from "./agents.ts";
import { makeClassifier } from "./classify.ts";
import { namesPath, patchStats } from "./patch.ts";
import { killAllChildren, run } from "./proc.ts";
import { disposeAllSandboxes } from "./sandbox.ts";
import { execute, plan } from "./runner.ts";
import { defaultDataDir, Store } from "./store.ts";
import type { AgentSpec, RunRecord, Task } from "./types.ts";

const HELP = `homefield - benchmark coding agents on your own repository

Usage:
  homefield doctor                    Check that the agent programs are installed.
  homefield mine    [--scan 400] [--limit 20] [--revalidate]
                                      Turn commits into graded tasks.
  homefield tasks   [--json]          List the tasks.
  homefield run     --agents claude,codex [--mode spec|blind] [--tasks 5] [--trials 1]
                    [--jobs 1] [--resume]
                                      Run agents on the tasks and grade them.
  homefield report  [--out report.html] [--open] [--repos a,b,c]
                                      Write the scoreboard.
  homefield show    <run id>          Print one run with its test output and patch.
  homefield drift   [--window-days 7] [--mode spec]
                                      Exit 3 when an agent regressed or changed model.

Common flags:
  --repo <dir>      Repository to benchmark. Default: current directory.
  --data <dir>      Where tasks and results are stored. Default: outside the repository.
  --timeout <sec>   Limit for one setup, test or agent step.
`;

async function repoRoot(dir: string): Promise<string> {
  const result = await run("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  if (result.code !== 0)
    throw new Error(`${dir} is not inside a git repository`);
  return result.stdout.trim();
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

interface ReportSource {
  repo: string;
  store: Store;
}

/** Write the report for one repository, or one combined report for several. */
async function report(
  parsed: Parsed,
  sources: readonly ReportSource[],
): Promise<number> {
  const runs: RunRecord[] = [];
  const tasks: Task[] = [];
  const sourceLinesByRun: Record<string, number> = {};
  for (const { repo, store } of sources) {
    const config = loadConfig(repo);
    const classifier = makeClassifier(config);
    for (const record of store.loadRuns()) {
      if (record.usage.costUsd === undefined && config.prices) {
        record.usage.costUsd = estimateCost(record.usage, config.prices);
      }
      const transcript = store.readTranscript(record);
      if (transcript !== undefined) {
        record.readOriginal = namesPath(transcript, repo);
        // Older records lack the timing split; the transcript still has it.
        if (
          record.usage.wallMs === undefined &&
          record.agentVersion.includes("Claude Code")
        ) {
          const parsed = parseClaude(
            transcript.split("\n--- stderr ---")[0] ?? "",
          );
          record.usage.modelMs = parsed.modelMs;
          record.usage.wallMs = parsed.wallMs;
        }
      }
      runs.push(record);
      const patch = store.readPatch(record);
      if (patch !== undefined) {
        sourceLinesByRun[record.runId] = patchStats(
          patch,
          classifier,
        ).sourceLines;
      }
    }
    for (const task of store.loadTasks())
      tasks.push({ ...task, repo: basename(repo) });
  }
  if (runs.length === 0) {
    log("No runs recorded. Run `homefield run` first.");
    return 1;
  }
  const names = sources.map((s) => basename(s.repo));
  const input = {
    generatedAt: new Date(),
    repoName:
      names.length === 1
        ? names[0]!
        : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`,
    runs,
    sourceLinesByRun,
    tasks,
    windowDays: flagNumber(parsed, "window-days", 7),
  };
  process.stdout.write(renderMarkdown(input));
  const fallback =
    sources.length === 1
      ? join(sources[0]!.store.dir, "report.html")
      : "homefield-report.html";
  const out = resolve(flagString(parsed, "out") ?? fallback);
  writeFileSync(out, renderHtml(input));
  log(`report      ${out}`);
  if (parsed.flags.has("open")) await run("open", [out]);
  return 0;
}

/** On Ctrl-C, stop the agents and remove the sandboxes before leaving. */
function installInterruptHandler(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      killAllChildren();
      disposeAllSandboxes();
      process.stderr.write(
        `\nhomefield: stopped by ${signal}; finished runs are saved\n`,
      );
      process.exit(130);
    });
  }
}

async function main(): Promise<number> {
  installInterruptHandler();
  const [command, ...rest] = process.argv.slice(2);
  const parsed = parseArgs(rest, [
    "revalidate",
    "open",
    "json",
    "help",
    "keep",
    "resume",
  ]);
  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    parsed.flags.has("help")
  ) {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === "doctor") {
    let ok = true;
    for (const [name, preset] of Object.entries(PRESETS)) {
      const version = await agentVersion(preset);
      const found = version !== "unknown";
      process.stdout.write(
        `${found ? "ok     " : "missing"} ${name.padEnd(9)} ${found ? version : `"${preset.command}" is not on PATH`}\n`,
      );
      if (name !== "opencode") ok &&= found;
    }
    const git = await run("git", ["--version"]);
    process.stdout.write(
      `${git.code === 0 ? "ok     " : "missing"} git       ${git.stdout.trim()}\n`,
    );
    return ok && git.code === 0 ? 0 : 1;
  }

  const repoList = flagString(parsed, "repos");
  if (command === "report" && repoList !== undefined) {
    const sources: ReportSource[] = [];
    for (const dir of repoList.split(",")) {
      const root = await repoRoot(resolve(dir.trim()));
      sources.push({ repo: root, store: new Store(defaultDataDir(root)) });
    }
    return report(parsed, sources);
  }

  const repo = await repoRoot(resolve(flagString(parsed, "repo") ?? "."));
  const store = new Store(
    resolve(flagString(parsed, "data") ?? defaultDataDir(repo)),
  );
  const timeoutMs = flagNumber(parsed, "timeout", 600) * 1000;

  if (command === "mine") {
    const config = loadConfig(repo);
    log(`repository  ${repo}`);
    log(`ecosystem   ${config.ecosystem}`);
    log(`setup       ${config.setup ?? "(none)"}`);
    log(`test        ${config.test}`);
    const candidates = await findCandidates(repo, config, {
      ...DEFAULT_MINE_OPTIONS,
      maxSourceLines: flagNumber(
        parsed,
        "max-lines",
        DEFAULT_MINE_OPTIONS.maxSourceLines,
      ),
      scan: flagNumber(parsed, "scan", DEFAULT_MINE_OPTIONS.scan),
    });
    log(
      `candidates  ${candidates.length} commits change source and tests together`,
    );
    const limit = flagNumber(parsed, "limit", 20);
    const known = new Map(store.loadTasks().map((t) => [t.id, t]));
    const accepted: Task[] = [];
    for (const candidate of candidates) {
      if (accepted.length >= limit) break;
      const previous = known.get(candidate.id);
      // A setup failure or a timeout is checked again; a real verdict is kept.
      if (
        previous?.validation &&
        isFinal(previous.validation) &&
        !parsed.flags.has("revalidate")
      ) {
        if (previous.validation.failToPass) accepted.push(previous);
        continue;
      }
      const validation = await validateTask(repo, config, candidate, timeoutMs);
      candidate.validation = validation;
      known.set(candidate.id, candidate);
      const mark = validation.failToPass ? "ok  " : "skip";
      log(
        `  ${mark} ${candidate.id} ${candidate.subject.slice(0, 70)}${validation.reason ? ` [${validation.reason}]` : ""}`,
      );
      if (validation.failToPass) accepted.push(candidate);
      store.saveTasks([...known.values()]);
    }
    store.saveTasks([...known.values()]);
    log(`tasks       ${accepted.length} gradable tasks saved to ${store.dir}`);
    return accepted.length > 0 ? 0 : 1;
  }

  if (command === "tasks") {
    const tasks = store.loadTasks().filter((t) => t.validation?.failToPass);
    if (parsed.flags.has("json")) {
      process.stdout.write(`${JSON.stringify(tasks, null, 2)}\n`);
      return 0;
    }
    for (const task of tasks) {
      process.stdout.write(
        `${task.id}  ${task.date.slice(0, 10)}  ${String(task.sourceLines).padStart(4)} lines  ${task.subject}\n`,
      );
    }
    log(`${tasks.length} gradable tasks in ${store.dir}`);
    return 0;
  }

  if (command === "run") {
    const config = loadConfig(repo);
    const custom = (config.agents ?? {}) as Record<string, AgentSpec>;
    const agents = (flagString(parsed, "agents") ?? "claude,codex")
      .split(",")
      .map((name) => resolveAgent(name.trim(), custom));
    const only = flagString(parsed, "only")?.split(",");
    let tasks = store.loadTasks().filter((t) => t.validation?.failToPass);
    if (only)
      tasks = tasks.filter((t) => only.some((id) => t.id.startsWith(id)));
    tasks = tasks.slice(0, flagNumber(parsed, "tasks", 5));
    if (tasks.length === 0) {
      log("No gradable tasks. Run `homefield mine` first.");
      return 1;
    }
    const mode = flagString(parsed, "mode") ?? "spec";
    if (mode !== "spec" && mode !== "blind") {
      log(`--mode must be "spec" or "blind", got "${mode}"`);
      return 2;
    }
    let items = plan(tasks, agents, flagNumber(parsed, "trials", 1));
    if (parsed.flags.has("resume")) {
      // Continue an interrupted batch: skip what the log already holds.
      const recorded = new Set(
        store
          .loadRuns()
          .map((r) => `${r.task} ${r.agent} ${r.trial} ${r.mode ?? "blind"}`),
      );
      items = items.filter(
        (i) => !recorded.has(`${i.task.id} ${i.agent.name} ${i.trial} ${mode}`),
      );
    }
    log(
      `${items.length} runs to do: ${tasks.length} tasks x ${agents.length} agents x ${flagNumber(parsed, "trials", 1)} trials`,
    );
    let done = 0;
    const queue = [...items];
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const record = await execute(item, config, store, {
          agentTimeoutMs: flagNumber(parsed, "agent-timeout", 1200) * 1000,
          keepSandbox: parsed.flags.has("keep"),
          mode,
          repo,
          testTimeoutMs: timeoutMs,
        });
        store.appendRun(record);
        done += 1;
        const cost =
          record.usage.costUsd === undefined
            ? ""
            : ` $${record.usage.costUsd.toFixed(2)}`;
        log(
          `[${done}/${items.length}] ${mode.padEnd(5)} ${record.outcome.padEnd(11)} ${record.agent.padEnd(10)} ${record.task} ${(record.agentMs / 1000).toFixed(0)}s${cost} ${record.usage.models.join("+")}`,
        );
      }
    };
    // One job by default: agent sessions are heavy, and parallel runs share rate limits.
    const jobs = Math.max(1, Math.min(8, flagNumber(parsed, "jobs", 1)));
    await Promise.all(Array.from({ length: jobs }, worker));
    log(`results     ${store.dir}`);
    return 0;
  }

  if (command === "report") {
    return report(parsed, [{ repo, store }]);
  }

  if (command === "show") {
    const id = parsed.positional[0];
    const record = store
      .loadRuns()
      .find((r) => id !== undefined && r.runId.startsWith(id));
    if (!record) {
      log(
        "Usage: homefield show <run id>. Run ids are in runs.jsonl and in the report.",
      );
      return 1;
    }
    const { testTail, ...summary } = record;
    process.stdout.write(
      `${JSON.stringify(summary, null, 2)}\n\n--- test output ---\n${testTail}\n`,
    );
    const patch = store.readPatch(record);
    if (patch !== undefined) process.stdout.write(`\n--- patch ---\n${patch}`);
    return 0;
  }

  if (command === "drift") {
    const windowDays = flagNumber(parsed, "window-days", 7);
    // One mode at a time: a blind batch after spec batches is not a regression.
    const driftMode = flagString(parsed, "mode") ?? "spec";
    const sameMode = store
      .loadRuns()
      .filter((r) => (r.mode ?? "blind") === driftMode);
    const rows = drift(sameMode, {
      alpha: flagNumber(parsed, "alpha", 0.05),
      baselineDays: flagNumber(parsed, "baseline-days", 28),
      minRuns: flagNumber(parsed, "min-runs", 5),
      now: new Date(),
      windowDays,
    });
    if (parsed.flags.has("json")) {
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    } else {
      for (const d of rows) {
        const models = [
          ...d.modelsAdded.map((m) => `+${m}`),
          ...d.modelsRemoved.map((m) => `-${m}`),
        ].join(" ");
        process.stdout.write(
          `${d.verdict.padEnd(18)} ${d.agent.padEnd(12)} before ${d.baseline.passes}/${d.baseline.n}  last ${windowDays}d ${d.recent.passes}/${d.recent.n}  p=${d.p.toFixed(3)} ${models}\n`,
        );
      }
    }
    // Exit 3 lets a scheduled job alert on a regression or a silent model change.
    return rows.some(
      (d) => d.verdict === "regressed" || d.verdict === "model-changed",
    )
      ? 3
      : 0;
  }

  log(`Unknown command: ${command}\n`);
  process.stdout.write(HELP);
  return 2;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(
      `homefield: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);
