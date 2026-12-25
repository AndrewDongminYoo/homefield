#!/usr/bin/env node
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { renderHtml, renderMarkdown, renderMemo } from "./report.ts";
import { drift, estimateCost } from "./stats.ts";
import {
  flagCount,
  flagNumber,
  flagString,
  parseArgs,
  unknownFlags,
} from "./args.ts";
import type { Parsed } from "./args.ts";
import {
  checkLicense,
  currentLicense,
  installedLicense,
  storeLicense,
} from "./license.ts";
import {
  cronLine,
  hasChange,
  LAUNCHD_LABEL,
  launchAgentPath,
  launchdPlist,
  loadPortfolio,
  needsLicense,
  nightMessage,
  parseTime,
  postWebhook,
  scheduleEnv,
} from "./team.ts";
import type { NightResult, Portfolio } from "./team.ts";
import { loadConfig } from "./config.ts";
import { DEFAULT_MINE_OPTIONS, findCandidates, validateTask } from "./mine.ts";
import { agentVersion, parseClaude, PRESETS, resolveAgent } from "./agents.ts";
import { makeClassifier } from "./classify.ts";
import { namesPath, patchStats, scrubPaths } from "./patch.ts";
import {
  hasLiveChildren,
  isShuttingDown,
  killAllChildren,
  killAllNow,
  run,
} from "./proc.ts";
import { disposeAllSandboxes, dropRepositoryVariables } from "./sandbox.ts";
import { execute, Interrupted } from "./runner.ts";
import { mineDecision, selectRuns, selectTasks } from "./select.ts";
import { defaultDataDir, Store } from "./store.ts";
import type { AgentSpec, RunRecord, Task } from "./types.ts";

const HELP = `homefield - benchmark coding agents on your own repository

Usage:
  homefield doctor                    Check that the agent programs are installed. [free]
  homefield mine    [--scan 400] [--limit 20] [--max-checks n] [--revalidate] [--why]
                                      Turn commits into graded tasks. [free: runs your tests]
  homefield tasks   [--json]          List the tasks. [free]
  homefield run     --agents claude,codex [--mode spec|blind] [--tasks 5] [--trials 1]
                    [--jobs 1] [--resume]
                                      Run agents on the tasks and grade them.
                                      [PAID: one agent session per task, agent and trial]
  homefield report  [--out report.html] [--open] [--repos a,b,c]
                    [--memo memo.md --current claude]
                                      Write the scoreboard and the memo. [free]
  homefield show    <run id>          Print one run with its test output and patch. [free]
  homefield drift   [--window-days 7] [--mode spec]
                                      Exit 3 when an agent regressed or changed model. [free]

Team:
  homefield nightly  --portfolio homefield.portfolio.json
                                      Run tonight's sample in every repository, report, alert.
                                      [PAID: it calls run]
  homefield schedule --portfolio <file> [--at 03:00] [--install]
                                      Print or install the daily job. [free; the job is PAID]
  homefield license  install <key> | status   [free]

PAID means that the command starts agent sessions, which the agent's vendor
bills to your subscription or API account. homefield itself charges nothing.

Common flags:
  --repo <dir>      Repository to benchmark. Default: current directory.
  --data <dir>      Where tasks and results are stored. Default: outside the repository.
  --timeout <sec>   Limit for one setup or test step. Agents use --agent-timeout.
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
      record.testTail = scrubPaths(
        record.testTail,
        homedir(),
        userInfo().username,
      );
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
    windowDays: flagCount(parsed, "window-days", 7),
  };
  const memoPath = flagString(parsed, "memo");
  if (memoPath !== undefined) {
    const target = resolve(memoPath);
    writeFileSync(target, renderMemo(input, flagString(parsed, "current")), {
      mode: 0o600,
    });
    log(`memo        ${target}`);
  }
  process.stdout.write(renderMarkdown(input));
  const fallback =
    sources.length === 1
      ? join(sources[0]!.store.dir, "report.html")
      : "homefield-report.html";
  const out = resolve(flagString(parsed, "out") ?? fallback);
  writeFileSync(out, renderHtml(input), { mode: 0o600 });
  chmodSync(out, 0o600);
  log(`report      ${out}`);
  if (parsed.flags.has("open")) await run("open", [out]);
  return 0;
}

/**
 * Say so when the checkouts will hold Git LFS pointer files and not the
 * content. The harness runs git without the account's configuration, which is
 * where `git lfs install` puts the filter, and git reports no error for it.
 */
async function warnAboutLfsPointers(repo: string): Promise<void> {
  const tracked = await run("git", [
    "-C",
    repo,
    "grep",
    "-q",
    "-I",
    "-e",
    "filter=lfs",
    "HEAD",
    "--",
    ":(glob)**/.gitattributes",
  ]);
  if (tracked.code !== 0) return;
  const local = await run("git", [
    "-C",
    repo,
    "config",
    "--local",
    "--get",
    "filter.lfs.smudge",
  ]);
  if (local.code === 0) return;
  log(
    "warning     this repository uses Git LFS, and the LFS filter is not in its own configuration.\n" +
      "            The checkouts will hold pointer files, not the content. If a test reads an LFS file,\n" +
      "            run `git lfs install --local` in the repository first.",
  );
}

/** Run tonight's sample in every repository, then report and alert. */
async function nightly(portfolio: Portfolio): Promise<number> {
  const startedAt = new Date().toISOString();
  const self = process.argv[1]!;
  const results: NightResult[] = [];
  const sources: ReportSource[] = [];
  for (const dir of portfolio.repos) {
    // One repository that is missing or broken must not cost the others
    // their report.
    try {
      const root = await repoRoot(dir);
      const store = new Store(defaultDataDir(root));
      if (!store.loadTasks().some((t) => t.validation?.failToPass)) {
        log(`${basename(root)}: no tasks yet, mining`);
        const mined = await run(
          process.execPath,
          [self, "mine", "--repo", root],
          {
            env: { ...process.env, HOMEFIELD_NESTED: "1" },
            timeoutMs: 8 * 3600_000,
          },
        );
        if (isShuttingDown()) break;
        if (mined.code !== 0) {
          throw new Error(
            `mining ended with status ${mined.code}: ${mined.stderr.trim().split("\n").at(-1) ?? ""}`,
          );
        }
      }
      loadConfig(root);
      log(
        `${basename(root)}: running ${portfolio.tasks} tasks with ${portfolio.agents}`,
      );
      const child = await run(
        process.execPath,
        [
          self,
          "run",
          "--repo",
          root,
          "--agents",
          portfolio.agents,
          "--mode",
          portfolio.mode,
          "--tasks",
          String(portfolio.tasks),
          "--rotate",
          "--next-trial",
        ],
        {
          env: { ...process.env, HOMEFIELD_NESTED: "1" },
          timeoutMs: 8 * 3600_000,
        },
      );
      if (isShuttingDown()) break;
      const runs = store.loadRuns();
      results.push({
        drift: drift(
          runs.filter((r) => (r.mode ?? "blind") === portfolio.mode),
          {
            alpha: 0.05,
            baselineDays: 28,
            minRuns: 5,
            now: new Date(),
            windowDays: 7,
          },
        ),
        error:
          child.code === 0
            ? undefined
            : `the run ended with status ${child.code}: ${child.stderr.trim().split("\n").at(-1) ?? ""}`,
        repo: basename(root),
        runs: runs.filter((r) => r.startedAt >= startedAt),
      });
      sources.push({ repo: root, store });
    } catch (error) {
      results.push({
        drift: [],
        error: error instanceof Error ? error.message : String(error),
        repo: basename(dir),
        runs: [],
      });
    }
  }
  // A night that an interrupt cut short is not a result: no report, and no
  // message to the team about repositories that were never measured.
  if (isShuttingDown()) return 130;
  // Reports show test output and commit subjects of private code.
  mkdirSync(portfolio.reportDir, { mode: 0o700, recursive: true });
  const out = join(
    portfolio.reportDir,
    `homefield-${startedAt.slice(0, 10)}.html`,
  );
  const anyFailed = results.some((r) => r.error !== undefined);
  if (sources.some((source) => source.store.loadRuns().length > 0)) {
    await report({ flags: new Map([["out", out]]), positional: [] }, sources);
  }
  const message = nightMessage(results, out);
  log(message);
  if (
    portfolio.webhook &&
    (portfolio.notify === "always" || hasChange(results))
  ) {
    try {
      await postWebhook(portfolio.webhook, message);
    } catch (error) {
      log(
        `The webhook was not reached: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  // 3: something changed. 1: a repository could not be measured. 0: quiet night.
  return hasChange(results) ? 3 : anyFailed ? 1 : 0;
}

/** Print, or with --install write, the job that runs `nightly` every day. */
function schedule(parsed: Parsed, portfolioFile: string): number {
  const { hour, minute } = parseTime(flagString(parsed, "at") ?? "03:00");
  const cli = resolve(process.argv[1]!);
  if (process.platform !== "darwin") {
    process.stdout.write(
      `${cronLine({
        cli,
        env: scheduleEnv(process.env),
        hour,
        minute,
        node: process.execPath,
        path: process.env["PATH"] ?? "/usr/bin:/bin",
        portfolio: portfolioFile,
      })}\n`,
    );
    log("Add this line with `crontab -e`.");
    return 0;
  }
  const logDir = join(homedir(), "Library", "Logs", "homefield");
  const plist = launchdPlist({
    cli,
    env: scheduleEnv(process.env),
    hour,
    logDir,
    minute,
    node: process.execPath,
    path: process.env["PATH"] ?? "/usr/bin:/bin",
    portfolio: portfolioFile,
  });
  if (!parsed.flags.has("install")) {
    process.stdout.write(plist);
    log("Add --install to write this to ~/Library/LaunchAgents.");
    return 0;
  }
  const target = launchAgentPath(homedir());
  mkdirSync(logDir, { recursive: true });
  // A new account has no LaunchAgents directory yet.
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, plist, { mode: 0o644 });
  log(`wrote ${target}`);
  log(`start it with: launchctl bootstrap gui/$(id -u) ${target}`);
  log(`stop it with:  launchctl bootout gui/$(id -u)/${LAUNCHD_LABEL}`);
  return 0;
}

/**
 * On an interrupt, stop the agents and remove the sandboxes before leaving.
 * The first signal waits a moment for the agents to stop. A second one does
 * not wait. A closed terminal (SIGHUP) is handled like Ctrl-C, because the
 * agents run in their own process groups and would otherwise live on.
 */
function installInterruptHandler(): void {
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const code = 128 + osConstants.signals[signal];
    process.on(signal, () => {
      if (stopping) {
        killAllNow();
        disposeAllSandboxes();
        process.exit(code);
      }
      stopping = true;
      process.stderr.write(
        `\nhomefield: ${signal} received, stopping agents... finished runs are saved\n`,
      );
      void killAllChildren().then(() => {
        disposeAllSandboxes();
        process.exit(code);
      });
    });
  }
}

/** The flags each command takes. Anything else is refused before work starts. */
const COMMON_FLAGS = ["help", "repo", "data", "timeout"];
const FLAGS: Record<string, readonly string[]> = {
  doctor: [],
  drift: ["alpha", "baseline-days", "json", "min-runs", "mode", "window-days"],
  license: [],
  mine: ["limit", "max-checks", "max-lines", "revalidate", "scan", "why"],
  nightly: ["portfolio"],
  report: ["current", "memo", "open", "out", "repos", "window-days"],
  run: [
    "agent-timeout",
    "agents",
    "jobs",
    "keep",
    "mode",
    "next-trial",
    "only",
    "resume",
    "rotate",
    "tasks",
    "trials",
  ],
  schedule: ["at", "install", "portfolio"],
  show: [],
  tasks: ["json"],
};

/**
 * A reader that closes the pipe early, as `homefield tasks | head` does, is
 * not an error. Without this, the next write ends the program with a stack
 * trace. While an agent or a test still runs, the batch is not finished, and
 * the status is the one of a program that SIGPIPE ended.
 */
function ignoreClosedPipe(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE") {
        process.exit(hasLiveChildren() ? 128 + osConstants.signals.SIGPIPE : 0);
      }
      throw error;
    });
  }
}

/** Set when `main` returned. A kept sandbox must outlive that exit. */
let completed = false;

/**
 * Every other way out (a closed pipe, an error that nothing caught) must not
 * leave agents running, which costs money and records nothing, or checkouts
 * of the repository in the temporary directory.
 */
function installExitCleanup(): void {
  process.on("exit", () => {
    if (completed) return;
    killAllNow();
    disposeAllSandboxes();
  });
}

async function main(): Promise<number> {
  ignoreClosedPipe();
  installExitCleanup();
  installInterruptHandler();
  // Started from a git hook or from `git rebase --exec`, the program inherits
  // variables that name the repository of that git process. `--repo` and the
  // current directory choose the repository here, for every child process.
  dropRepositoryVariables(process.env);
  const [command, ...rest] = process.argv.slice(2);
  const parsed = parseArgs(rest, [
    "revalidate",
    "open",
    "json",
    "help",
    "keep",
    "resume",
    "rotate",
    "next-trial",
    "install",
    "why",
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
  const allowed = FLAGS[command];
  if (allowed !== undefined) {
    const unknown = unknownFlags(parsed, [...COMMON_FLAGS, ...allowed]);
    if (unknown.length > 0) {
      // A mistyped flag must not fall back to a default that starts paid runs.
      log(
        `Unknown flag for \`${command}\`: ${unknown.map((f) => `--${f}`).join(", ")}. See \`homefield help\`.`,
      );
      return 2;
    }
  }
  if (command === "doctor") {
    let ok = true;
    for (const [name, preset] of Object.entries(PRESETS)) {
      const version = await agentVersion(preset);
      const found = version !== "unknown";
      process.stdout.write(
        `${found ? "ok     " : "missing"} ${name.padEnd(9)} ${found ? version : `"${preset.command}" is not on PATH`}\n`,
      );
      // Only the two default agents are required; the others are optional.
      if (name === "claude" || name === "codex") ok &&= found;
    }
    const git = await run("git", ["--version"]);
    process.stdout.write(
      `${git.code === 0 ? "ok     " : "missing"} git       ${git.stdout.trim()}\n`,
    );
    return ok && git.code === 0 ? 0 : 1;
  }

  if (command === "license") {
    const [action, key] = parsed.positional;
    if (action === "install" && key) {
      const check = checkLicense(key);
      if (!check.ok) {
        log(`This key was not accepted: ${check.reason}.`);
        return 1;
      }
      log(
        `Team license for ${check.payload.licensee} saved to ${storeLicense(key)}`,
      );
      return 0;
    }
    const check = currentLicense();
    if (!check.ok) {
      process.stdout.write(`No valid Team license: ${check.reason}.\n`);
      return 1;
    }
    process.stdout.write(
      `Team license: ${check.payload.licensee}, ${check.payload.seats} seats, valid through ${check.payload.expires}\n`,
    );
    return 0;
  }

  if (command === "nightly" || command === "schedule") {
    const file = resolve(
      flagString(parsed, "portfolio") ?? "homefield.portfolio.json",
    );
    const portfolio = loadPortfolio(file);
    if (needsLicense(portfolio)) {
      // The scheduled job will not see HOMEFIELD_LICENSE, so `schedule`
      // counts only a key that is installed.
      const check =
        command === "schedule" ? installedLicense() : currentLicense();
      if (!check.ok) {
        log(
          `A portfolio with several repositories or a webhook is a Team feature, and ${check.reason}.\n` +
            (command === "schedule" && process.env["HOMEFIELD_LICENSE"]
              ? "The scheduled job does not inherit HOMEFIELD_LICENSE.\n"
              : "") +
            "Install a key with: homefield license install <key>\n" +
            "One repository without a webhook runs without a license.",
        );
        return 4;
      }
    }
    if (command === "schedule") return schedule(parsed, file);
    return nightly(portfolio);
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
  const timeoutMs = flagNumber(parsed, "timeout", 600, { min: 1 }) * 1000;

  if (command === "mine") {
    const config = loadConfig(repo);
    log(`repository  ${repo}`);
    log(`ecosystem   ${config.ecosystem}`);
    log(`setup       ${config.setup ?? "(none)"}`);
    log(`test        ${config.test}`);
    await warnAboutLfsPointers(repo);
    const candidates = await findCandidates(repo, config, {
      ...DEFAULT_MINE_OPTIONS,
      maxSourceLines: flagCount(
        parsed,
        "max-lines",
        DEFAULT_MINE_OPTIONS.maxSourceLines,
      ),
      scan: flagCount(parsed, "scan", DEFAULT_MINE_OPTIONS.scan),
    });
    log(
      `candidates  ${candidates.length} commits change source and tests together`,
    );
    const limit = flagCount(parsed, "limit", 20);
    const known = new Map(store.loadTasks().map((t) => [t.id, t]));
    const accepted: Task[] = [];
    const maxChecks = flagCount(parsed, "max-checks", Number.POSITIVE_INFINITY);
    let checks = 0;
    for (const candidate of candidates) {
      if (accepted.length >= limit) break;
      const previous = known.get(candidate.id);
      // A setup failure, a timeout or an interrupt is checked again; a real
      // verdict is kept.
      const decision = mineDecision(previous, parsed.flags.has("revalidate"));
      if (decision === "keep" && previous) accepted.push(previous);
      if (decision !== "check") continue;
      // A cap on the work: validation runs the test suite twice per commit.
      if (checks >= maxChecks) break;
      checks += 1;
      const validation = await validateTask(repo, config, candidate, timeoutMs);
      // A check that was cut off says nothing about the commit.
      if (isShuttingDown()) break;
      candidate.validation = validation;
      known.set(candidate.id, candidate);
      const mark = validation.failToPass ? "ok  " : "skip";
      log(
        `  ${mark} ${candidate.id} ${candidate.subject.slice(0, 70)}${validation.reason ? ` [${validation.reason}]` : ""}`,
      );
      if (parsed.flags.has("why") && validation.detail) {
        log(validation.detail.replace(/^/gm, "         "));
      }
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
    await warnAboutLfsPointers(repo);
    const custom = (config.agents ?? {}) as Record<string, AgentSpec>;
    const agents = (flagString(parsed, "agents") ?? "claude,codex")
      .split(",")
      .map((name) => resolveAgent(name.trim(), custom));
    const mode = flagString(parsed, "mode") ?? "spec";
    if (mode !== "spec" && mode !== "blind") {
      log(`--mode must be "spec" or "blind", got "${mode}"`);
      return 2;
    }
    const trials = flagCount(parsed, "trials", 1);
    const jobs = Math.min(8, flagCount(parsed, "jobs", 1));
    const agentTimeoutMs =
      flagNumber(parsed, "agent-timeout", 1200, { min: 1 }) * 1000;
    const tasks = selectTasks(store.loadTasks(), {
      count: flagCount(parsed, "tasks", 5),
      now: new Date(),
      only: flagString(parsed, "only")?.split(","),
      rotate: parsed.flags.has("rotate"),
    });
    if (tasks.length === 0) {
      log("No gradable tasks. Run `homefield mine` first.");
      return 1;
    }
    const items = selectRuns(tasks, agents, store.loadRuns(), {
      mode,
      nextTrial: parsed.flags.has("next-trial"),
      resume: parsed.flags.has("resume"),
      trials,
    });
    log(
      `${items.length} runs to do: ${tasks.length} tasks x ${agents.length} agents x ${trials} trials`,
    );
    if (items.length > 0) {
      log(
        `this starts ${items.length} agent session${items.length === 1 ? "" : "s"}, billed by the agent's vendor to your account`,
      );
    }
    let done = 0;
    const queue = [...items];
    const worker = async () => {
      for (;;) {
        // After an interrupt nothing new starts and nothing is recorded: a
        // run that was cut off is not a result.
        if (isShuttingDown()) return;
        const item = queue.shift();
        if (!item) return;
        let record: RunRecord;
        try {
          record = await execute(item, config, store, {
            agentTimeoutMs,
            keepSandbox: parsed.flags.has("keep"),
            mode,
            repo,
            testTimeoutMs: timeoutMs,
          });
        } catch (error) {
          if (error instanceof Interrupted) return;
          throw error;
        }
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
    await Promise.all(Array.from({ length: jobs }, worker));
    if (isShuttingDown()) return 130;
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
    const windowDays = flagCount(parsed, "window-days", 7);
    // One mode at a time: a blind batch after spec batches is not a regression.
    const driftMode = flagString(parsed, "mode") ?? "spec";
    const sameMode = store
      .loadRuns()
      .filter((r) => (r.mode ?? "blind") === driftMode);
    const rows = drift(sameMode, {
      alpha: flagNumber(parsed, "alpha", 0.05),
      baselineDays: flagCount(parsed, "baseline-days", 28),
      minRuns: flagCount(parsed, "min-runs", 5),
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
    completed = true;
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(
      `homefield: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  },
);
