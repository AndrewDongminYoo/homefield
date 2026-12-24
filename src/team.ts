// Team features: one scheduled job for several repositories, with alerts.
// These functions hold the logic; src/cli.ts starts the processes.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Drift } from "./stats.ts";
import type { Mode, RunRecord, Task } from "./types.ts";

export interface Portfolio {
  agents: string;
  mode: Mode;
  /** `always`, or `changes` to post only on a regression or a model change. */
  notify: "always" | "changes";
  /** Where the dated reports are written. */
  reportDir: string;
  repos: string[];
  /** Tasks per repository and night. */
  tasks: number;
  /** A URL that accepts a JSON body with a `text` field, as Slack webhooks do. */
  webhook?: string;
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function loadPortfolio(file: string): Portfolio {
  if (!existsSync(file)) throw new Error(`Portfolio file not found: ${file}`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const repos = raw["repos"];
  if (
    !Array.isArray(repos) ||
    repos.length === 0 ||
    !repos.every((r) => typeof r === "string")
  ) {
    throw new Error(`${file}: "repos" must be a list of repository paths`);
  }
  const mode = (raw["mode"] as string | undefined) ?? "spec";
  if (mode !== "spec" && mode !== "blind") {
    throw new Error(`${file}: "mode" must be "spec" or "blind"`);
  }
  const notify = (raw["notify"] as string | undefined) ?? "changes";
  if (notify !== "always" && notify !== "changes") {
    throw new Error(`${file}: "notify" must be "always" or "changes"`);
  }
  const webhook = raw["webhook"] as string | undefined;
  if (webhook !== undefined && !/^https:\/\//.test(webhook)) {
    throw new Error(`${file}: "webhook" must be an https URL`);
  }
  const abs = (p: string) => {
    const expanded = expandHome(p);
    return isAbsolute(expanded) ? expanded : resolve(file, "..", expanded);
  };
  return {
    agents: (raw["agents"] as string | undefined) ?? "claude,codex",
    mode,
    notify,
    reportDir: abs(
      (raw["reportDir"] as string | undefined) ?? "~/homefield-reports",
    ),
    repos: (repos as string[]).map(abs),
    tasks: Number(raw["tasks"] ?? 3),
    webhook,
  };
}

/** Whether this portfolio uses a paid feature: several repositories, or alerts. */
export function needsLicense(
  portfolio: Pick<Portfolio, "repos" | "webhook">,
): boolean {
  return portfolio.repos.length > 1 || portfolio.webhook !== undefined;
}

/**
 * Choose `count` tasks for a date so that successive days walk through the
 * whole list. The same date always gives the same tasks, which lets a failed
 * night be repeated.
 */
export function rotate<T extends Pick<Task, "id">>(
  tasks: readonly T[],
  count: number,
  date: Date,
): T[] {
  if (tasks.length <= count) return [...tasks];
  const sorted = [...tasks].sort((a, b) => a.id.localeCompare(b.id));
  const day = Math.floor(date.getTime() / 86400_000);
  const start = (day * count) % sorted.length;
  return Array.from(
    { length: count },
    (_, i) => sorted[(start + i) % sorted.length]!,
  );
}

/** The trial number for a new run of a task, one above every recorded trial. */
export function nextTrial(
  runs: readonly Pick<RunRecord, "agent" | "mode" | "task" | "trial">[],
  task: string,
  agent: string,
  mode: Mode,
): number {
  let max = 0;
  for (const r of runs) {
    if (r.task === task && r.agent === agent && (r.mode ?? "blind") === mode) {
      max = Math.max(max, r.trial);
    }
  }
  return max + 1;
}

export interface NightResult {
  drift: Drift[];
  repo: string;
  /** Runs recorded during this night. */
  runs: RunRecord[];
}

export function hasChange(results: readonly NightResult[]): boolean {
  return results.some((r) =>
    r.drift.some(
      (d) => d.verdict === "regressed" || d.verdict === "model-changed",
    ),
  );
}

/** The message that goes to the webhook: what ran, and what changed. */
export function nightMessage(
  results: readonly NightResult[],
  reportPath: string,
): string {
  const lines: string[] = [];
  const changed = hasChange(results);
  lines.push(
    changed
      ? "homefield: an agent changed on your code"
      : "homefield: no change on your code",
  );
  for (const result of results) {
    const byAgent = Map.groupBy(result.runs, (r) => r.agent);
    const tonight = [...byAgent]
      .map(([agent, list]) => {
        const passes = list.filter((r) => r.outcome === "pass").length;
        return `${agent} ${passes}/${list.length}`;
      })
      .join(", ");
    lines.push(`${result.repo}: ${tonight || "no runs"}`);
    for (const d of result.drift) {
      if (d.verdict === "regressed") {
        lines.push(
          `  ${d.agent} regressed: ${d.baseline.passes}/${d.baseline.n} before, ${d.recent.passes}/${d.recent.n} now (p=${d.p.toFixed(3)})`,
        );
      } else if (d.verdict === "model-changed") {
        const models = [
          ...d.modelsAdded.map((m) => `new ${m}`),
          ...d.modelsRemoved.map((m) => `gone ${m}`),
        ].join(", ");
        lines.push(`  ${d.agent} reports different models: ${models}`);
      }
    }
  }
  lines.push(`report: ${reportPath}`);
  return lines.join("\n");
}

export async function postWebhook(url: string, text: string): Promise<void> {
  const response = await fetch(url, {
    body: JSON.stringify({ text }),
    headers: { "content-type": "application/json" },
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Webhook answered ${response.status}`);
}

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export const LAUNCHD_LABEL = "dev.homefield.nightly";

/** A launchd job that runs `homefield nightly` once a day. */
export function launchdPlist(options: {
  cli: string;
  hour: number;
  logDir: string;
  minute: number;
  node: string;
  path: string;
  portfolio: string;
}): string {
  const args = [
    options.node,
    options.cli,
    "nightly",
    "--portfolio",
    options.portfolio,
  ]
    .map((a) => `    <string>${xml(a)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(options.path)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${options.hour}</integer>
    <key>Minute</key>
    <integer>${options.minute}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(join(options.logDir, "nightly.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(options.logDir, "nightly.log"))}</string>
</dict>
</plist>
`;
}

export function cronLine(options: {
  cli: string;
  hour: number;
  minute: number;
  node: string;
  portfolio: string;
}): string {
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  return `${options.minute} ${options.hour} * * * ${quote(options.node)} ${quote(options.cli)} nightly --portfolio ${quote(options.portfolio)}`;
}

export function parseTime(text: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2]);
  if (!match || hour > 23 || minute > 59) {
    throw new Error(`--at needs a time such as 03:30, got "${text}"`);
  }
  return { hour, minute };
}
