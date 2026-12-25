// Team features: one scheduled job for several repositories, with alerts.
// These functions hold the logic; src/cli.ts starts the processes.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isGraded } from "./stats.ts";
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

const PORTFOLIO_SETTINGS: readonly string[] = [
  "agents",
  "mode",
  "notify",
  "reportDir",
  "repos",
  "tasks",
  "webhook",
];

/** The file as an object. A file that cannot be used is an error that names it. */
function readPortfolioFile(file: string): Record<string, unknown> {
  if (!existsSync(file)) throw new Error(`Portfolio file not found: ${file}`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${file}: the file must hold a JSON object`);
  }
  // A mistyped key would fall back to a default: "webhok" gives a night
  // without an alert, and "agent" starts sessions with agents nobody chose.
  // `$schema` is the key that editors read to find a schema; it sets nothing.
  const unknown = Object.keys(value)
    .filter((key) => key !== "$schema" && !PORTFOLIO_SETTINGS.includes(key))
    .sort();
  if (unknown.length > 0) {
    const names = unknown.map((key) => `"${key}"`).join(", ");
    const verb = unknown.length === 1 ? "is not a setting" : "are not settings";
    throw new Error(
      `${file}: ${names} ${verb}. The settings are ${PORTFOLIO_SETTINGS.join(", ")}.`,
    );
  }
  return value as Record<string, unknown>;
}

function optionalText(
  file: string,
  raw: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${file}: "${key}" must be a string that is not empty`);
  }
  return value;
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function loadPortfolio(file: string): Portfolio {
  const raw = readPortfolioFile(file);
  const repos = raw["repos"];
  if (
    !Array.isArray(repos) ||
    repos.length === 0 ||
    !repos.every((r) => typeof r === "string")
  ) {
    throw new Error(`${file}: "repos" must be a list of repository paths`);
  }
  const mode = raw["mode"] ?? "spec";
  if (mode !== "spec" && mode !== "blind") {
    throw new Error(`${file}: "mode" must be "spec" or "blind"`);
  }
  const notify = raw["notify"] ?? "changes";
  if (notify !== "always" && notify !== "changes") {
    throw new Error(`${file}: "notify" must be "always" or "changes"`);
  }
  const webhook = raw["webhook"];
  if (webhook !== undefined && !isHttpsUrl(webhook)) {
    throw new Error(`${file}: "webhook" must be an https URL`);
  }
  const tasks = raw["tasks"] ?? 3;
  if (typeof tasks !== "number" || !Number.isInteger(tasks) || tasks < 1) {
    throw new Error(`${file}: "tasks" must be a whole number of 1 or more`);
  }
  const abs = (p: string) => {
    const expanded = expandHome(p);
    return isAbsolute(expanded) ? expanded : resolve(file, "..", expanded);
  };
  return {
    agents: optionalText(file, raw, "agents") ?? "claude,codex",
    mode,
    notify,
    reportDir: abs(
      optionalText(file, raw, "reportDir") ?? "~/homefield-reports",
    ),
    repos: (repos as string[]).map(abs),
    tasks,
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
  /** Why this repository could not be run or measured, when it could not. */
  error?: string;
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
  const failed = results.filter((r) => r.error !== undefined).length;
  lines.push(
    changed
      ? "homefield: an agent changed on your code"
      : failed > 0
        ? `homefield: ${failed} of ${results.length} repositories could not be measured`
        : "homefield: no change on your code",
  );
  for (const result of results) {
    const byAgent = Map.groupBy(result.runs, (r) => r.agent);
    const tonight = [...byAgent]
      .map(([agent, list]) => {
        // A usage limit or a broken setup is not a failed task.
        const graded = list.filter(isGraded);
        const passes = graded.filter((r) => r.outcome === "pass").length;
        const errors = list.length - graded.length;
        return `${agent} ${passes}/${graded.length}${errors > 0 ? ` (${errors} not graded)` : ""}`;
      })
      .join(", ");
    lines.push(
      result.error
        ? `${result.repo}: FAILED, ${result.error}`
        : `${result.repo}: ${tonight || "no runs"}`,
    );
    for (const d of result.drift) {
      const models = [
        ...d.modelsAdded.map((m) => `new ${m}`),
        ...d.modelsRemoved.map((m) => `gone ${m}`),
      ].join(", ");
      if (d.verdict === "regressed") {
        // A regression has the verdict to itself. When the agent also reports
        // another model, that is the first thing the reader wants to know.
        lines.push(
          `  ${d.agent} regressed: ${d.baseline.passes}/${d.baseline.n} before, ${d.recent.passes}/${d.recent.n} now (p=${d.p.toFixed(3)})${models ? `; models: ${models}` : ""}`,
        );
      } else if (d.verdict === "model-changed") {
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

/** Where the launchd job of an account lives. */
export function launchAgentPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

/** A launchd job that runs `homefield nightly` once a day. */
export function launchdPlist(options: {
  cli: string;
  hour: number;
  logDir: string;
  minute: number;
  node: string;
  env?: Record<string, string>;
  path: string;
  portfolio: string;
}): string {
  const extra = Object.entries(options.env ?? {})
    .map(
      ([k, v]) => `\n    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`,
    )
    .join("");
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
    <string>${xml(options.path)}</string>${extra}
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
  env?: Record<string, string>;
  hour: number;
  minute: number;
  node: string;
  path: string;
  portfolio: string;
}): string {
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  // cron starts jobs with a minimal PATH, which does not hold the agents.
  const env = Object.entries({ PATH: options.path, ...options.env })
    .map(([k, v]) => `${k}=${quote(v)}`)
    .join(" ");
  return `${options.minute} ${options.hour} * * * ${env} ${quote(options.node)} ${quote(options.cli)} nightly --portfolio ${quote(options.portfolio)}`;
}

/** The variables that decide where homefield and the agents keep their state. */
export function scheduleEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [
    "HOMEFIELD_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "CODEX_HOME",
  ]) {
    const value = env[name];
    if (value) out[name] = value;
  }
  return out;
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
