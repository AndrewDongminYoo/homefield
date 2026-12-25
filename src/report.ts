import { drift, isGraded, median, pairwise, summarize } from "./stats.ts";
import type { AgentSummary, Drift, Pairwise } from "./stats.ts";
import type { Mode, Outcome, RunRecord, Task } from "./types.ts";

export interface ReportInput {
  generatedAt: Date;
  repoName: string;
  runs: RunRecord[];
  /** Changed source lines of each run's patch, keyed by run identifier. */
  sourceLinesByRun?: Record<string, number>;
  tasks: Task[];
  windowDays: number;
}

/**
 * How large the agent's passing changes are next to the human commit that
 * solved the same task: the median of (agent source lines / original source lines).
 */
export function sizeRatios(
  input: Pick<ReportInput, "runs" | "sourceLinesByRun" | "tasks">,
): Map<string, number> {
  const original = new Map(input.tasks.map((t) => [t.id, t.sourceLines]));
  const out = new Map<string, number>();
  for (const [agent, list] of Map.groupBy(input.runs, (r) => r.agent)) {
    const ratios = list.flatMap((r) => {
      const lines = input.sourceLinesByRun?.[r.runId];
      const base = original.get(r.task);
      return r.outcome === "pass" && lines !== undefined && base
        ? [lines / base]
        : [];
    });
    const mid = median(ratios);
    if (mid !== undefined) out.set(agent, mid);
  }
  return out;
}

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function seconds(ms: number | undefined): string {
  if (ms === undefined) return "n/a";
  const s = Math.round(ms / 1000);
  return s >= 60
    ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
    : `${s}s`;
}

function money(value: number | undefined): string {
  return value === undefined ? "n/a" : `$${value.toFixed(2)}`;
}

function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
}

function pValue(p: number): string {
  return p < 0.001 ? "p < 0.001" : `p = ${p.toFixed(p < 0.1 ? 3 : 2)}`;
}

const OUTCOME_LABEL: Record<Outcome, string> = {
  "agent-error": "agent error",
  fail: "fail",
  "grade-error": "not graded",
  "no-change": "no change",
  pass: "pass",
  "setup-error": "setup",
  timeout: "timeout",
};

/** The most telling line of a failed test run: the first one that names a failure. */
export function failureLine(testTail: string): string {
  const lines = testTail
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const named = lines.find((l) =>
    /^(FAILED|FAIL|ERROR|not ok|✖|error\b)/i.test(l),
  );
  return (named ?? lines.at(-1) ?? "").slice(0, 160);
}

/** One sentence that says what the data supports, and no more than that. */
export function verdict(
  summaries: readonly AgentSummary[],
  pairs: readonly Pairwise[],
): string {
  if (summaries.length === 0) return "No runs recorded yet.";
  const [first, second] = summaries;
  if (!first) return "No runs recorded yet.";
  if (!second) {
    return `${first.agent} solved ${first.passes} of ${first.n} runs. Add a second agent to compare.`;
  }
  if (first.rate === second.rate) {
    // Name every agent that shares the top rate, not only the first two.
    const tied = summaries.filter((s) => s.rate === first.rate);
    const names = tied.map((s) => s.agent);
    const list = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    return tied.every((s) => s.n === first.n)
      ? `${list} are tied at ${first.passes} of ${first.n} solved.`
      : `${list} solved the same share: ${tied.map((s) => `${s.passes} of ${s.n}`).join(", ")}.`;
  }
  const pair = pairs.find(
    (p) =>
      (p.a === first.agent && p.b === second.agent) ||
      (p.a === second.agent && p.b === first.agent),
  );
  const lead = `${first.agent} solved ${first.passes} of ${first.n}, ${second.agent} solved ${second.passes} of ${second.n}.`;
  if (!pair) return lead;
  const discordant = pair.onlyA + pair.onlyB;
  // The paired test counts shared tasks only. Name a winner only when it
  // agrees with the overall ranking.
  const leaderWins =
    pair.a === first.agent ? pair.onlyA > pair.onlyB : pair.onlyB > pair.onlyA;
  return pair.p < 0.05 && leaderWins
    ? `${lead} On the ${pair.tasks} shared tasks the gap is unlikely to be chance (${pValue(pair.p)}).`
    : `${lead} They disagree on ${discordant} of ${pair.tasks} shared tasks, which is too few to call a winner (${pValue(pair.p)}).`;
}

/** The models that answered, with each one's share of the cost when it is known. */
export function modelLine(
  s: Pick<AgentSummary, "modelCostShare" | "models">,
): string {
  if (s.models.length === 0) return "model not reported";
  const shares = Object.entries(s.modelCostShare).sort((x, y) => y[1] - x[1]);
  if (shares.length < 2) return s.models.join(", ");
  return shares
    .map(([model, share]) => `${model} ${pct(share)} of cost`)
    .join(", ");
}

function leaderboard(
  summaries: readonly AgentSummary[],
  sizes: ReadonlyMap<string, number>,
): string {
  const rows = summaries
    .map((s, index) => {
      const [lo, hi] = s.ci;
      const other = Object.entries(s.outcomes)
        .filter(([name]) => name !== "pass")
        .map(([name, count]) => `${count} ${OUTCOME_LABEL[name as Outcome]}`)
        .join(", ");
      return `
      <tr>
        <td class="rank">${index + 1}</td>
        <th scope="row">
          <span class="agent">${esc(s.agent)}</span>
          <span class="models">${esc(modelLine(s))}</span>
        </th>
        <td class="rate">
          <div class="ratehead"><strong>${pct(s.rate)}</strong><span>${s.passes} of ${s.n} graded${other ? `, ${esc(other)}` : ""}</span></div>
          <div class="bar" role="img" aria-label="Pass rate ${pct(s.rate)}, 95% interval ${pct(lo)} to ${pct(hi)}">
            <i class="fill" style="width:${(s.rate * 100).toFixed(1)}%"></i>
            <i class="ci" style="left:${(lo * 100).toFixed(1)}%;width:${((hi - lo) * 100).toFixed(1)}%"></i>
          </div>
          <div class="cinote">95% interval ${pct(lo)} to ${pct(hi)}</div>
        </td>
        <td class="num">${seconds(s.medianMs)}${s.modelTimeShare === undefined ? "" : `<br><span class="sub">${pct(s.modelTimeShare)} in the model</span>`}</td>
        <td class="num">${s.costIsLowerBound && s.costPerPass !== undefined ? "at least " : ""}${money(s.costPerPass)}</td>
        <td class="num">${sizes.has(s.agent) ? `${sizes.get(s.agent)!.toFixed(1)}×` : "n/a"}</td>
        <td class="num">${tokens(s.totalInputTokens)} in<br>${tokens(s.totalOutputTokens)} out</td>
      </tr>`;
    })
    .join("");
  return `
  <div class="scroll">
  <table class="board">
    <thead>
      <tr><th></th><th scope="col">Agent</th><th scope="col">Solved</th><th scope="col" class="num">Median time</th><th scope="col" class="num">Cost per solved task</th><th scope="col" class="num">Change size vs. yours</th><th scope="col" class="num">Tokens</th></tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
  </div>`;
}

function matrix(
  tasks: readonly Task[],
  runs: readonly RunRecord[],
  agents: readonly string[],
): string {
  const byKey = Map.groupBy(runs, (r) => `${r.task}\u0000${r.agent}`);
  const attempted = new Set(runs.map((r) => r.task));
  const shown = tasks.filter((t) => attempted.has(t.id));
  const unsolved = (id: string) =>
    agents.length > 1 &&
    agents.every(
      (agent) => (byKey.get(`${id}\u0000${agent}`) ?? []).length > 0,
    ) &&
    // Only when every agent got a verdict on it: an error is not a failed attempt.
    agents.every((agent) =>
      (byKey.get(`${id}\u0000${agent}`) ?? []).some(isGraded),
    ) &&
    !runs.some((r) => r.task === id && r.outcome === "pass");
  const grouped = new Set(shown.map((t) => t.repo)).size > 1;
  let lastRepo: string | undefined;
  const rows = shown
    .map((task) => {
      let group = "";
      if (grouped && task.repo !== lastRepo) {
        lastRepo = task.repo;
        group = `<tr class="group"><th scope="rowgroup" colspan="${agents.length + 1}">${esc(task.repo ?? "")}</th></tr>`;
      }
      const cells = agents
        .map((agent) => {
          const trials = byKey.get(`${task.id}\u0000${agent}`) ?? [];
          if (trials.length === 0)
            return `<td class="cell"><span class="chip none">not run</span></td>`;
          const chips = trials
            .map((r) => {
              const detail = [
                OUTCOME_LABEL[r.outcome],
                seconds(r.agentMs),
                r.usage.costUsd === undefined ? "" : money(r.usage.costUsd),
                `${r.diff.files} files, +${r.diff.added} -${r.diff.deleted}`,
                r.usage.models.join(", "),
                r.startedAt.slice(0, 16).replace("T", " "),
                r.outcome === "pass" ? "" : failureLine(r.testTail),
              ]
                .filter(Boolean)
                .join(" · ");
              const mark = r.readOriginal
                ? `<b class="flag" title="The agent's output names the original repository, which holds the answer.">named original</b>`
                : "";
              return `<span class="chip ${r.outcome}" title="${esc(detail)}">${OUTCOME_LABEL[r.outcome]}<small>${seconds(r.agentMs)}</small>${mark}</span>`;
            })
            .join("");
          return `<td class="cell">${chips}</td>`;
        })
        .join("");
      return `${group}
      <tr>
        <th scope="row">
          <span class="subject">${esc(task.subject)}</span>
          <span class="meta"><code>${esc(task.id)}</code> · ${esc(task.date.slice(0, 10))} · ${task.sourceLines} source lines in the original commit${unsolved(task.id) ? ` · <b class="flag">no agent solved this</b>` : ""}</span>
        </th>${cells}
      </tr>`;
    })
    .join("");
  const head = agents.map((a) => `<th scope="col">${esc(a)}</th>`).join("");
  return `
  <div class="scroll">
  <table class="matrix">
    <thead><tr><th scope="col">Task, from your history</th>${head}</tr></thead>
    <tbody>${rows}</tbody>
  </table>
  </div>`;
}

/** Solved counts per agent and repository, for a report that combines repositories. */
function byRepository(
  tasks: readonly Task[],
  runs: readonly RunRecord[],
  agents: readonly string[],
): string {
  const repoOf = new Map(tasks.map((t) => [t.id, t.repo ?? ""]));
  const repos = [...new Set(runs.map((r) => repoOf.get(r.task) ?? ""))].filter(
    Boolean,
  );
  if (repos.length < 2) return "";
  const rows = agents
    .map((agent) => {
      const cells = repos
        .map((repo) => {
          const list = runs.filter(
            (r) =>
              r.agent === agent && repoOf.get(r.task) === repo && isGraded(r),
          );
          const passes = list.filter((r) => r.outcome === "pass").length;
          return `<td class="num">${list.length === 0 ? "not run" : `${passes} of ${list.length}`}</td>`;
        })
        .join("");
      return `<tr><th scope="row">${esc(agent)}</th>${cells}</tr>`;
    })
    .join("");
  return `
  <h3>Solved, by repository</h3>
  <div class="scroll">
  <table>
    <thead><tr><th scope="col">Agent</th>${repos.map((r) => `<th scope="col" class="num">${esc(r)}</th>`).join("")}</tr></thead>
    <tbody>${rows}</tbody>
  </table>
  </div>`;
}

function failures(tasks: readonly Task[], runs: readonly RunRecord[]): string {
  const subjects = new Map(tasks.map((t) => [t.id, t.subject]));
  const failed = runs.filter((r) => r.outcome !== "pass");
  if (failed.length === 0) return "";
  const rows = failed
    .map(
      (r) => `
      <tr>
        <th scope="row">${esc(r.agent)}</th>
        <td><span class="chip ${r.outcome}">${OUTCOME_LABEL[r.outcome]}</span></td>
        <td><span class="subject">${esc(subjects.get(r.task) ?? r.task)}</span><span class="meta">${esc(failureLine(r.testTail) || "no test output")}</span></td>
      </tr>`,
    )
    .join("");
  return `
  <h3>Runs that did not pass</h3>
  <div class="scroll">
  <table class="failures">
    <thead><tr><th scope="col">Agent</th><th scope="col">Result</th><th scope="col">Task and first failing line</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  </div>`;
}

function timeline(
  runs: readonly RunRecord[],
  agents: readonly string[],
): string {
  const days = [...new Set(runs.map((r) => r.startedAt.slice(0, 10)))].sort();
  if (days.length < 2) {
    return `<p class="quiet">All runs so far are from one day (${esc(days[0] ?? "none")}). Run the same tasks on a schedule and this section plots the pass rate per day for each agent.</p>`;
  }
  const width = 720;
  const height = 150;
  const padX = 36;
  const padY = 18;
  const x = (i: number) => padX + (i * (width - 2 * padX)) / (days.length - 1);
  const y = (rate: number) => height - padY - rate * (height - 2 * padY);
  const charts = agents
    .map((agent) => {
      const points = days.flatMap((day, i) => {
        const list = runs.filter(
          (r) =>
            r.agent === agent && r.startedAt.startsWith(day) && isGraded(r),
        );
        if (list.length === 0) return [];
        const rate =
          list.filter((r) => r.outcome === "pass").length / list.length;
        const models = [...new Set(list.flatMap((r) => r.usage.models))]
          .sort()
          .join(", ");
        return [{ day, i, models, n: list.length, rate }];
      });
      const line = points
        .map((p) => `${x(p.i).toFixed(1)},${y(p.rate).toFixed(1)}`)
        .join(" ");
      let previous = "";
      const marks = points
        .map((p) => {
          const changed = previous !== "" && p.models !== previous;
          previous = p.models;
          const flag = changed
            ? `<line class="swap" x1="${x(p.i).toFixed(1)}" x2="${x(p.i).toFixed(1)}" y1="${padY}" y2="${height - padY}"/>`
            : "";
          return `${flag}<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.rate).toFixed(1)}" r="4"><title>${esc(`${p.day}: ${pct(p.rate)} of ${p.n} runs · ${p.models}`)}</title></circle>`;
        })
        .join("");
      return `
      <figure>
        <figcaption>${esc(agent)}</figcaption>
        <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Pass rate per day for ${esc(agent)}">
          <line class="grid" x1="${padX}" x2="${width - padX}" y1="${y(0)}" y2="${y(0)}"/>
          <line class="grid" x1="${padX}" x2="${width - padX}" y1="${y(0.5)}" y2="${y(0.5)}"/>
          <line class="grid" x1="${padX}" x2="${width - padX}" y1="${y(1)}" y2="${y(1)}"/>
          <text x="4" y="${y(0) + 4}">0%</text><text x="4" y="${y(0.5) + 4}">50%</text><text x="4" y="${y(1) + 4}">100%</text>
          <polyline points="${line}"/>
          ${marks}
          <text x="${padX}" y="${height - 2}">${esc(days[0]!)}</text>
          <text x="${width - padX}" y="${height - 2}" text-anchor="end">${esc(days.at(-1)!)}</text>
        </svg>
      </figure>`;
    })
    .join("");
  return `<div class="charts">${charts}</div><p class="quiet">A dashed vertical line marks a day on which the set of reported models changed.</p>`;
}

const DRIFT_TEXT: Record<Drift["verdict"], string> = {
  improved: "Improved",
  "insufficient-data": "Not enough runs",
  "model-changed": "Model changed",
  regressed: "Regressed",
  stable: "Stable",
};

function driftTable(rows: readonly Drift[], windowDays: number): string {
  const body = rows
    .map((d) => {
      const rate = (x: { n: number; passes: number }) =>
        x.n === 0
          ? "no runs"
          : `${x.passes} of ${x.n} (${pct(x.passes / x.n)})`;
      const models = [
        ...d.modelsAdded.map((m) => `new: ${m}`),
        ...d.modelsRemoved.map((m) => `gone: ${m}`),
      ].join("; ");
      return `
      <tr>
        <th scope="row">${esc(d.agent)}</th>
        <td><span class="pill ${d.verdict}">${DRIFT_TEXT[d.verdict]}</span></td>
        <td class="num">${rate(d.baseline)}</td>
        <td class="num">${rate(d.recent)}</td>
        <td class="num">${d.verdict === "insufficient-data" ? "" : pValue(d.p)}</td>
        <td>${esc(models || "same models")}</td>
      </tr>`;
    })
    .join("");
  return `
  <div class="scroll">
  <table class="drift">
    <thead><tr><th scope="col">Agent</th><th scope="col">Verdict</th><th scope="col" class="num">Before</th><th scope="col" class="num">Last ${windowDays} days</th><th scope="col" class="num">Exact test, by task</th><th scope="col">Reported models</th></tr></thead>
    <tbody>${body}</tbody>
  </table>
  </div>`;
}

const STYLE = `
:root {
  /* Layout: a scoreboard. One verdict line, then the table that backs it, then the per-task grid. */
  --paper: #f3f5f0;
  --panel: #ffffff;
  --ink: #15211b;
  --muted: #5d6b63;
  --rule: #d5dcd3;
  --accent: #2f45c5;
  --pass: #1f8554;
  --fail: #c4443a;
  --warn: #a8700f;
  --pass-bg: #dcf0e4;
  --fail-bg: #f8dedb;
  --warn-bg: #f5e8cd;
  --display: "Barlow Condensed", "Arial Narrow", "Helvetica Neue", sans-serif;
  --body: "IBM Plex Sans", -apple-system, "Segoe UI", "Apple SD Gothic Neo", sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --paper: #101613; --panel: #18211c; --ink: #e6ede8; --muted: #94a39a; --rule: #2a362f;
    --accent: #8f9eff; --pass: #58c88f; --fail: #f0857b; --warn: #e0b057;
    --pass-bg: #173626; --fail-bg: #43201d; --warn-bg: #3b2f14;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --paper: #101613; --panel: #18211c; --ink: #e6ede8; --muted: #94a39a; --rule: #2a362f;
  --accent: #8f9eff; --pass: #58c88f; --fail: #f0857b; --warn: #e0b057;
  --pass-bg: #173626; --fail-bg: #43201d; --warn-bg: #3b2f14;
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: var(--paper); color: var(--ink); font: 16px/1.55 var(--body); }
main { max-width: 1080px; margin: 0 auto; padding: 40px 20px 72px; display: grid; gap: 44px; }
header { display: grid; gap: 14px; }
.brand { font: 600 15px/1 var(--mono); letter-spacing: 0.04em; color: var(--accent); }
h1 { font: 600 clamp(34px, 6vw, 58px)/1.02 var(--display); margin: 0; text-wrap: balance; letter-spacing: 0.005em; }
h2 { font: 600 28px/1.1 var(--display); margin: 0 0 6px; text-wrap: balance; }
h3 { font: 600 20px/1.2 var(--display); margin: 10px 0 0; }
tr.group th { font: 600 13px/1.3 var(--mono); letter-spacing: 0.05em; text-transform: uppercase; color: var(--accent); background: var(--paper); padding-top: 9px; padding-bottom: 9px; }
.flag { color: var(--warn); font-weight: 600; }
.sub { color: var(--muted); font-size: 12.5px; }
.failures .meta { white-space: normal; overflow-wrap: anywhere; }
.verdict { font-size: 19px; max-width: 62ch; margin: 0; }
.facts { display: flex; flex-wrap: wrap; gap: 8px 22px; color: var(--muted); font: 13px/1.4 var(--mono); margin: 0; padding: 0; list-style: none; }
section { display: grid; gap: 14px; }
section > p { margin: 0; max-width: 68ch; color: var(--muted); }
.scroll { overflow-x: auto; background: var(--panel); border: 1px solid var(--rule); border-radius: 6px; }
table { border-collapse: collapse; width: 100%; font-size: 15px; }
th, td { padding: 13px 16px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--rule); }
tbody tr:last-child > * { border-bottom: 0; }
thead th { font: 500 12px/1.3 var(--mono); color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; white-space: nowrap; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rank { font: 600 26px/1 var(--display); color: var(--muted); width: 1%; }
.agent { display: block; font: 600 24px/1.1 var(--display); }
.models, .meta { display: block; color: var(--muted); font: 12.5px/1.45 var(--mono); margin-top: 4px; }
.rate { min-width: 210px; }
.board thead th { white-space: normal; }
.board th, .board td { padding-left: 12px; padding-right: 12px; }
.ratehead { display: flex; align-items: baseline; gap: 10px; }
.ratehead strong { font: 600 30px/1 var(--display); font-variant-numeric: tabular-nums; }
.ratehead span, .cinote { color: var(--muted); font-size: 13px; }
.bar { position: relative; height: 12px; margin: 8px 0 5px; background: var(--rule); border-radius: 2px; }
.bar .fill { position: absolute; inset: 0 auto 0 0; background: var(--pass); border-radius: 2px; }
.bar .ci { position: absolute; top: 50%; height: 2px; margin-top: -1px; background: var(--ink); }
.bar .ci::before, .bar .ci::after { content: ""; position: absolute; top: -5px; width: 2px; height: 12px; background: var(--ink); }
.bar .ci::before { left: 0; } .bar .ci::after { right: 0; }
.matrix th[scope="row"] { min-width: 280px; font-weight: 400; }
.subject { display: block; font-weight: 500; }
.cell { white-space: nowrap; }
.chip { display: inline-flex; align-items: baseline; gap: 7px; padding: 4px 10px; margin: 0 4px 4px 0; border-radius: 3px; font: 600 13px/1.4 var(--mono); border-left: 4px solid; cursor: default; }
.chip small { font-weight: 400; font-size: 12px; opacity: 0.8; }
.chip.pass { background: var(--pass-bg); color: var(--pass); }
.chip.fail { background: var(--fail-bg); color: var(--fail); }
.chip.timeout, .chip.no-change { background: var(--warn-bg); color: var(--warn); }
.chip.agent-error, .chip.setup-error, .chip.grade-error { color: var(--muted); border-color: var(--muted); background: var(--paper); }
.chip.none { color: var(--muted); border-color: var(--rule); font-weight: 400; }
.pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font: 600 12.5px/1.5 var(--mono); border: 1px solid; white-space: nowrap; }
.pill.stable, .pill.improved { color: var(--pass); background: var(--pass-bg); }
.pill.regressed { color: var(--fail); background: var(--fail-bg); }
.pill.model-changed { color: var(--warn); background: var(--warn-bg); }
.pill.insufficient-data { color: var(--muted); }
.pairs { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; font-size: 15px; }
.charts { display: grid; gap: 18px; }
figure { margin: 0; background: var(--panel); border: 1px solid var(--rule); border-radius: 6px; padding: 14px 16px; }
figcaption { font: 600 20px/1.1 var(--display); margin-bottom: 6px; }
svg { width: 100%; height: auto; display: block; }
svg text { font: 11px var(--mono); fill: var(--muted); }
svg .grid { stroke: var(--rule); stroke-width: 1; }
svg polyline { fill: none; stroke: var(--accent); stroke-width: 2; }
svg circle { fill: var(--accent); }
svg .swap { stroke: var(--warn); stroke-width: 1.5; stroke-dasharray: 4 3; }
.quiet { color: var(--muted); font-size: 14.5px; }
.method { columns: 2 320px; column-gap: 40px; margin: 0; padding-left: 18px; color: var(--muted); font-size: 14.5px; }
.method li { break-inside: avoid; margin-bottom: 8px; }
code { font: 0.92em var(--mono); }
footer { color: var(--muted); font: 12.5px/1.5 var(--mono); border-top: 1px solid var(--rule); padding-top: 16px; }
@media (max-width: 520px) { th, td { padding: 10px 12px; } .rate { min-width: 200px; } }
`;

function originalNote(runs: readonly RunRecord[]): string {
  const marked = runs.filter((r) => r.readOriginal);
  if (marked.length === 0) return "";
  const byAgent = [...Map.groupBy(marked, (r) => r.agent)]
    .map(([agent, list]) => `${esc(agent)} ${list.length}`)
    .join(", ");
  return `<p class="quiet"><b class="flag">${marked.length} run${marked.length === 1 ? "" : "s"} named the path of the original repository</b> (${byAgent}). The answer is in its history. The mark shows that the path appears in the agent's output, not what was read, so check those transcripts before you trust the result.</p>`;
}

const MODE_TITLE: Record<Mode, string> = {
  blind: "Given only the commit message",
  spec: "Given the failing tests",
};

const MODE_NOTE: Record<Mode, string> = {
  blind:
    "The agent saw only the commit message, and the tests stayed hidden until grading. A task that no agent solves here may simply not say enough; compare it with the other mode before you blame the agents.",
  spec: "The agent saw the tests from the original commit and had to make them pass without editing them. The request is unambiguous, so this is the fairer comparison.",
};

/** What the agent was given, as the decision memo says it. */
const MEMO_MODE: Record<Mode, string> = {
  blind:
    "In every run the agent had only the commit message, and the tests of the original commit stayed hidden until grading.",
  spec: "In every run the agent had the failing tests of the original commit and had to make them pass.",
};

export function modeOf(run: Pick<RunRecord, "mode">): Mode {
  return run.mode ?? "blind";
}

/** The modes that have runs, with `spec` first because its tasks are well defined. */
export function modesPresent(runs: readonly RunRecord[]): Mode[] {
  return (["spec", "blind"] as const).filter((mode) =>
    runs.some((r) => modeOf(r) === mode),
  );
}

function modeSection(mode: Mode, input: ReportInput): string {
  const runs = input.runs.filter((r) => modeOf(r) === mode);
  const summaries = summarize(runs);
  const pairs = pairwise(runs);
  const agents = summaries.map((s) => s.agent);
  // A pair that solved exactly the same tasks has nothing to test.
  const split = pairs.filter((p) => p.onlyA + p.onlyB > 0);
  const pairItems =
    pairs.length > 0 && split.length === 0
      ? `<li>Every agent solved the same tasks, so there is no difference to test.</li>`
      : split
          .map(
            (p) =>
              `<li><strong>${esc(p.a)}</strong> vs <strong>${esc(p.b)}</strong>: both solved ${p.bothPass}, only ${esc(p.a)} ${p.onlyA}, only ${esc(p.b)} ${p.onlyB}, neither ${p.bothFail}. Exact McNemar ${pValue(p.p)}.</li>`,
          )
          .join("");
  return `
  <section>
    <h2>${MODE_TITLE[mode]}</h2>
    <p>${MODE_NOTE[mode]}</p>
    ${leaderboard(summaries, sizeRatios({ ...input, runs }))}
    ${pairItems ? `<ul class="pairs">${pairItems}</ul>` : ""}
    ${originalNote(runs)}
    ${byRepository(input.tasks, runs, agents)}
    <h3>Task by task</h3>
    ${matrix(input.tasks, runs, agents)}
    ${failures(input.tasks, runs)}
  </section>`;
}

/** Per agent, the solved share in each mode. Shows what a precise specification is worth. */
function modeComparison(runs: readonly RunRecord[]): string {
  const agents = [...new Set(runs.map((r) => r.agent))].sort();
  const cell = (agent: string, mode: Mode) => {
    const list = runs.filter(
      (r) => r.agent === agent && modeOf(r) === mode && isGraded(r),
    );
    const passes = list.filter((r) => r.outcome === "pass").length;
    return list.length === 0
      ? `<td class="num">not run</td>`
      : `<td class="num">${passes} of ${list.length} (${pct(passes / list.length)})</td>`;
  };
  const rows = agents
    .map(
      (a) =>
        `<tr><th scope="row">${esc(a)}</th>${cell(a, "blind")}${cell(a, "spec")}</tr>`,
    )
    .join("");
  return `
  <section>
    <h2>What a precise request is worth</h2>
    <p>Solved runs with only the commit message, and with the failing tests in hand. A large gap suggests that the commit messages leave out what the tests demand. Compare rows only where both modes ran the same tasks.</p>
    <div class="scroll">
    <table>
      <thead><tr><th scope="col">Agent</th><th scope="col" class="num">${MODE_TITLE.blind}</th><th scope="col" class="num">${MODE_TITLE.spec}</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    </div>
  </section>`;
}

export function renderHtml(input: ReportInput): string {
  const { runs } = input;
  const modes = modesPresent(runs);
  const primary: Mode = modes[0] ?? "spec";
  const primaryRuns = runs.filter((r) => modeOf(r) === primary);
  const summaries = summarize(primaryRuns);
  const agents = summaries.map((s) => s.agent);
  const drifts = drift(primaryRuns, {
    alpha: 0.05,
    baselineDays: 28,
    minRuns: 5,
    now: input.generatedAt,
    windowDays: input.windowDays,
  });
  const attempted = new Set(runs.map((r) => r.task)).size;
  const days = new Set(runs.map((r) => r.startedAt.slice(0, 10))).size;
  const data = JSON.stringify({ runs, summaries }).replaceAll("<", "\\u003c");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.repoName)} agent scoreboard</title>
<meta name="claude:search" content="A scoreboard that compares coding agents on tasks taken from a repository's own git history. It shows the share of tasks each agent solved with confidence intervals, time and cost per solved task, a task-by-agent grid, and a check for changes over time. Also called an agent benchmark report or bake-off.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@500;600&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>${STYLE}</style>
</head>
<body>
<main>
  <header>
    <div class="brand">homefield</div>
    <h1>Which agent wins on ${esc(input.repoName)}?</h1>
    <p class="verdict">${esc(verdict(summaries, pairwise(primaryRuns)))}</p>
    <ul class="facts">
      <li>headline: ${MODE_TITLE[primary].toLowerCase()}</li>
      <li>${attempted} tasks mined from git history</li>
      <li>${runs.filter(isGraded).length} graded runs${runs.some((r) => !isGraded(r)) ? `, ${runs.filter((r) => !isGraded(r)).length} without a verdict` : ""}</li>
      <li>${days} day${days === 1 ? "" : "s"} of data</li>
      <li>generated ${esc(input.generatedAt.toISOString().slice(0, 16).replace("T", " "))} UTC</li>
    </ul>
    <p class="quiet">A run counts as solved when the tests from the original commit pass on the agent's change. The thin line on each bar is the 95% interval: with few tasks it is wide, and overlapping intervals mean the ranking can flip. Change size compares the source lines an agent touched in its solved tasks with the lines the original commit touched; 1.0× is the same size. Hover a result for time, cost, diff size and the model that answered.</p>
  </header>
  ${modes.map((mode) => modeSection(mode, input)).join("")}
  ${modes.length > 1 ? modeComparison(runs) : ""}

  <section>
    <h2>Change over time</h2>
    <p>The same tasks, run again later, show whether an agent got better or worse. This compares the last ${input.windowDays} days with the 28 days before, on the tasks that ran in both periods, and lists any change in the models that the agent reported.</p>
    ${driftTable(drifts, input.windowDays)}
    ${timeline(primaryRuns, agents)}
  </section>

  <section>
    <h2>How to read this</h2>
    <ul class="method">
      <li>Tasks are commits that changed source and tests together. A commit becomes a task only after the harness confirmed that its tests fail on the parent tree and pass on the commit itself.</li>
      <li>Each run starts in a new directory that holds a snapshot of the parent commit. The original history is not there, so the answer cannot be read from git.</li>
      <li>After the agent stops, the harness overwrites the test files with the originals and runs them. Tests that the agent wrote or edited do not count.</li>
      <li>Commit messages are written after the work, so they can describe the solution more directly than an issue would. Or less: a short subject line can leave out what the tests demand.</li>
      <li>If a repository is public, a model may have seen these commits in training. The comparison is most trustworthy on private code.</li>
      <li>Passing the original tests does not prove the change is what a reviewer would merge. Read the saved patches before you decide.</li>
      <li>Each agent ran with the owner's own configuration: instruction files, hooks, skills and default model. The result describes the agent as it is used here.</li>
      <li>The checkout holds no history, but the original repository is on the same machine. A run marked <b class="flag">named original</b> has that path in its output, for example through a rule in your own agent setup that looks up project notes. Such a run may have seen the answer; judge it from its transcript.</li>
      <li>Under the median time, the share in the model is the part of the run that the agent spent waiting for model responses. The rest went to tools, tests, hooks and startup, which depend on your setup more than on the vendor.</li>
      <li>A run that ended without a verdict, such as a usage limit or a broken setup, is shown but left out of every rate.</li>
      <li>Intervals treat every run as independent. Repeated trials of one task are not, so with several trials the true uncertainty is wider than shown.</li>
      <li>Cost is the figure that the agent itself printed. Agents that print no cost show n/a, and subscription plans do not bill these amounts.</li>
    </ul>
  </section>

  <footer>homefield · results are stored on this machine · <span id="count">${runs.length}</span> runs embedded below as JSON</footer>
</main>
<script type="application/json" id="homefield-data">${data}</script>
</body>
</html>
`;
}

export function renderMarkdown(input: ReportInput): string {
  const lines = [`## Agent scoreboard: ${input.repoName}`, ""];
  for (const mode of modesPresent(input.runs)) {
    const runs = input.runs.filter((r) => modeOf(r) === mode);
    const summaries = summarize(runs);
    lines.push(
      `### ${MODE_TITLE[mode]}`,
      "",
      verdict(summaries, pairwise(runs)),
      "",
      "| Agent | Solved | 95% interval | Median time | Cost per solved | Models |",
      "| --- | --- | --- | --- | --- | --- |",
      ...summaries.map(
        (s) =>
          `| ${s.agent} | ${s.passes}/${s.n} (${pct(s.rate)}) | ${pct(s.ci[0])} to ${pct(s.ci[1])} | ${seconds(s.medianMs)} | ${s.costIsLowerBound && s.costPerPass !== undefined ? "at least " : ""}${money(s.costPerPass)} | ${modelLine(s)} |`,
      ),
      "",
    );
  }
  return lines.join("\n");
}

/**
 * A decision memo in Markdown: the question a team asks before a renewal,
 * the answer the data supports, and what would change it. It says "no
 * difference shown" when that is what the numbers say.
 */
export function renderMemo(input: ReportInput, current?: string): string {
  const mode = modesPresent(input.runs)[0] ?? "spec";
  const runs = input.runs.filter((r) => modeOf(r) === mode);
  const summaries = summarize(runs);
  const pairs = pairwise(runs);
  const tasks = new Set(runs.map((r) => r.task)).size;
  const days = new Set(runs.map((r) => r.startedAt.slice(0, 10))).size;
  const incumbent = summaries.find((s) => s.agent === current) ?? summaries[0];
  const lines = [`# Which coding agent for ${input.repoName}?`, ""];
  if (!incumbent || summaries.length < 2) {
    lines.push("There are not enough runs to compare two agents yet.", "");
    return lines.join("\n");
  }
  const rivals = summaries.filter((s) => s.agent !== incumbent.agent);
  const verdicts = rivals.map((rival) => {
    const pair = pairs.find(
      (p) =>
        (p.a === incumbent.agent && p.b === rival.agent) ||
        (p.b === incumbent.agent && p.a === rival.agent),
    );
    const onlyRival = pair
      ? pair.a === rival.agent
        ? pair.onlyA
        : pair.onlyB
      : 0;
    const onlyIncumbent = pair
      ? pair.a === incumbent.agent
        ? pair.onlyA
        : pair.onlyB
      : 0;
    const significant = pair !== undefined && pair.p < 0.05;
    return { onlyIncumbent, onlyRival, pair, rival, significant };
  });
  const better = verdicts.find(
    (v) => v.significant && v.onlyRival > v.onlyIncumbent,
  );
  const worse = verdicts.every(
    (v) => v.significant && v.onlyIncumbent > v.onlyRival,
  );
  lines.push("## Answer", "");
  if (better) {
    lines.push(
      `The data favors a switch from ${incumbent.agent} to ${better.rival.agent}: it solved ${better.onlyRival} tasks that ${incumbent.agent} did not, against ${better.onlyIncumbent} the other way (${pValue(better.pair!.p)}).`,
    );
  } else if (worse) {
    lines.push(
      `The data favors keeping ${incumbent.agent}: it solved more tasks than every alternative, and the gaps are unlikely to be chance.`,
    );
  } else {
    lines.push(
      `The data shows no difference in solved tasks between ${incumbent.agent} and the alternatives that chance could not explain. A switch is not supported by quality on this code; decide on time, cost and the limits below.`,
    );
  }
  lines.push(
    "",
    "## Evidence",
    "",
    `${tasks} tasks from the git history of ${input.repoName}, ${runs.filter(isGraded).length} graded runs over ${days} day${days === 1 ? "" : "s"}. ${MEMO_MODE[mode]}`,
    "",
    "| Agent | Solved | 95% interval | Median time | Cost per solved task | Time in the model |",
    "| --- | --- | --- | --- | --- | --- |",
    ...summaries.map(
      (s) =>
        `| ${s.agent}${s.agent === incumbent.agent ? " (current)" : ""} | ${s.passes} of ${s.n} | ${pct(s.ci[0])} to ${pct(s.ci[1])} | ${seconds(s.medianMs)} | ${s.costIsLowerBound && s.costPerPass !== undefined ? "at least " : ""}${money(s.costPerPass)} | ${s.modelTimeShare === undefined ? "n/a" : pct(s.modelTimeShare)} |`,
    ),
    "",
  );
  for (const v of verdicts) {
    if (!v.pair) continue;
    lines.push(
      `- ${incumbent.agent} and ${v.rival.agent} ran ${v.pair.tasks} tasks in common: ${v.pair.bothPass} solved by both, ${v.onlyIncumbent} only by ${incumbent.agent}, ${v.onlyRival} only by ${v.rival.agent}, ${v.pair.bothFail} by neither (exact McNemar ${pValue(v.pair.p)}).`,
    );
  }
  const stopped = summaries
    .filter((s) => (s.outcomes.timeout ?? 0) > 0)
    .map((s) => `${s.agent} ${s.outcomes.timeout}`);
  const wrong = summaries
    .filter((s) => (s.outcomes.fail ?? 0) > 0)
    .map((s) => `${s.agent} ${s.outcomes.fail}`);
  lines.push(
    `- Runs stopped by the time limit: ${stopped.length > 0 ? stopped.join(", ") : "none"}. Runs graded as wrong: ${wrong.length > 0 ? wrong.join(", ") : "none"}.`,
  );
  const named = runs.filter((r) => r.readOriginal).length;
  if (named > 0) {
    lines.push(
      `- ${named} run${named === 1 ? "" : "s"} named the path of the original repository in the agent output. Check those transcripts before relying on them.`,
    );
  }
  lines.push(
    "",
    "## What would change this answer",
    "",
    "- More tasks. With this many, only a large gap can be told from chance.",
    "- A different time limit. Runs that were stopped are counted as not solved.",
    "- Private code. Public repositories may be in the training data of every model.",
    "- A change in either agent. Run the same tasks again after each release and compare.",
    "",
    "## Before you decide",
    "",
    "- Read the saved patches of a few solved tasks from each agent. Passing tests is not the same as a change you would merge.",
    "- Each agent ran with the configuration of the person who ran it. A second person's setup can give other numbers.",
    "- Cost is what the agent printed at list price. A subscription does not bill these amounts.",
    "",
    `Generated by homefield on ${input.generatedAt.toISOString().slice(0, 10)}.`,
    "",
  );
  return lines.join("\n");
}
