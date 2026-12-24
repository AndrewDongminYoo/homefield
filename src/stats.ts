import type { Outcome, RunRecord } from "./types.ts";

/**
 * The cost of a run from its token counts and a price table, for an agent
 * that printed no cost. Returns undefined when the model has no price.
 */
export function estimateCost(
  usage: RunRecord["usage"],
  prices: Record<
    string,
    { cachedInput?: number; input: number; output: number }
  >,
): number | undefined {
  const model = usage.models[0]?.replace(/ \(configured\)$/, "");
  const price = model === undefined ? undefined : prices[model];
  if (!price || usage.models.length !== 1) return undefined;
  // A stopped run reports no tokens. Its cost is unknown, not zero.
  if (!usage.inputTokens && !usage.outputTokens) return undefined;
  const cached = usage.cachedInputTokens ?? 0;
  const fresh = Math.max(0, (usage.inputTokens ?? 0) - cached);
  return (
    (fresh * price.input +
      cached * (price.cachedInput ?? price.input) +
      (usage.outputTokens ?? 0) * price.output) /
    1_000_000
  );
}

/** Wilson score interval for a proportion, 95% by default. */
export function wilson(passes: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = passes / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

function logFactorial(n: number): number {
  let total = 0;
  for (let i = 2; i <= n; i += 1) total += Math.log(i);
  return total;
}

function logChoose(n: number, k: number): number {
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * Two-sided exact test of several tables [[a, b], [c, d]] that share one
 * question, one table per stratum. Each table keeps its own margins, so a
 * stratum with a high rate and one with a low rate are never added together.
 * `observed` is the sum of the `a` cells and `expected` is its mean when the
 * rows do not differ. The p-value sums the probability of every sum that is
 * no more likely than the observed one. With one table this is the Fisher
 * exact test; with one run in each row of every table it is the exact
 * McNemar test.
 */
export function stratifiedExact(
  tables: readonly (readonly [number, number, number, number])[],
): { expected: number; observed: number; p: number } {
  // The distribution of the sum of the `a` cells, from its lowest value up.
  let sum = [1];
  let lowest = 0;
  let observed = 0;
  let expected = 0;
  for (const [a, b, c, d] of tables) {
    const row1 = a + b;
    const row2 = c + d;
    const col1 = a + c;
    const n = row1 + row2;
    if (n === 0) continue;
    const from = Math.max(0, col1 - row2);
    const to = Math.min(row1, col1);
    const cell: number[] = [];
    for (let x = from; x <= to; x += 1) {
      cell.push(
        Math.exp(
          logChoose(row1, x) + logChoose(row2, col1 - x) - logChoose(n, col1),
        ),
      );
    }
    const next = new Array<number>(sum.length + cell.length - 1).fill(0);
    for (let i = 0; i < sum.length; i += 1) {
      for (let j = 0; j < cell.length; j += 1) {
        next[i + j] = next[i + j]! + sum[i]! * cell[j]!;
      }
    }
    sum = next;
    lowest += from;
    observed += a;
    expected += (row1 * col1) / n;
  }
  const limit = (sum[observed - lowest] ?? 0) * (1 + 1e-7);
  let p = 0;
  for (const probability of sum) if (probability <= limit) p += probability;
  return { expected, observed, p: Math.min(1, p) };
}

/**
 * Exact McNemar test. `onlyA` and `onlyB` count the tasks that exactly one of
 * two agents solved. Tasks that both solved or both failed carry no information.
 */
export function mcnemarExact(onlyA: number, onlyB: number): number {
  const n = onlyA + onlyB;
  if (n === 0) return 1;
  const k = Math.min(onlyA, onlyB);
  let tailP = 0;
  for (let i = 0; i <= k; i += 1)
    tailP += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tailP);
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface AgentSummary {
  agent: string;
  ci: [number, number];
  /** Runs without a verdict. Not part of `n`. */
  errors: number;
  /** True when some runs printed no cost, so the cost figures are lower bounds. */
  costIsLowerBound: boolean;
  costPerPass?: number;
  medianMs?: number;
  /** Share of the run time spent waiting for the model, where the agent reports it. */
  modelTimeShare?: number;
  /** Share of the reported cost per model, for the runs that carry a breakdown. */
  modelCostShare: Record<string, number>;
  models: string[];
  n: number;
  outcomes: Partial<Record<Outcome, number>>;
  passes: number;
  rate: number;
  totalCost?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  versions: string[];
}

/**
 * Outcomes in which the harness or the service failed before a verdict
 * existed: a usage limit, a broken setup, a test run that timed out. They say
 * nothing about the quality of the agent, so they are counted apart and stay
 * out of every rate.
 */
const ERRORS: ReadonlySet<Outcome> = new Set([
  "agent-error",
  "grade-error",
  "setup-error",
]);

export function isGraded(run: Pick<RunRecord, "outcome">): boolean {
  return !ERRORS.has(run.outcome);
}

function modelTimeShare(runs: readonly RunRecord[]): number | undefined {
  let model = 0;
  let wall = 0;
  for (const r of runs) {
    if (r.usage.modelMs === undefined || !r.usage.wallMs) continue;
    model += r.usage.modelMs;
    wall += r.usage.wallMs;
  }
  return wall > 0 ? Math.min(1, model / wall) : undefined;
}

export function summarize(runs: readonly RunRecord[]): AgentSummary[] {
  const byAgent = Map.groupBy(runs, (r) => r.agent);
  const summaries: AgentSummary[] = [];
  for (const [agent, all] of byAgent) {
    const list = all.filter(isGraded);
    const passes = list.filter((r) => r.outcome === "pass").length;
    const outcomes: Partial<Record<Outcome, number>> = {};
    for (const r of all) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    const costs = list
      .map((r) => r.usage.costUsd)
      .filter((c) => c !== undefined);
    // A run that was stopped prints no cost. The sum of the known costs is
    // then a lower bound, and the report marks it as one.
    const totalCost =
      costs.length > 0 ? costs.reduce((s, c) => s + c, 0) : undefined;
    const costByModel = new Map<string, number>();
    for (const r of list) {
      for (const [model, detail] of Object.entries(r.usage.byModel ?? {})) {
        costByModel.set(
          model,
          (costByModel.get(model) ?? 0) + (detail.costUsd ?? 0),
        );
      }
    }
    const brokenDown = [...costByModel.values()].reduce((s, c) => s + c, 0);
    const modelCostShare: Record<string, number> = {};
    if (brokenDown > 0) {
      for (const [model, cost] of costByModel)
        modelCostShare[model] = cost / brokenDown;
    }
    summaries.push({
      agent,
      ci: wilson(passes, list.length),
      errors: all.length - list.length,
      modelCostShare,
      costIsLowerBound: costs.length > 0 && costs.length < list.length,
      costPerPass:
        totalCost !== undefined && passes > 0 ? totalCost / passes : undefined,
      medianMs: median(list.map((r) => r.agentMs)),
      modelTimeShare: modelTimeShare(list),
      models: [...new Set(list.flatMap((r) => r.usage.models))].sort(),
      n: list.length,
      outcomes,
      passes,
      rate: list.length === 0 ? 0 : passes / list.length,
      totalCost,
      totalInputTokens: list.reduce(
        (s, r) => s + (r.usage.inputTokens ?? 0),
        0,
      ),
      totalOutputTokens: list.reduce(
        (s, r) => s + (r.usage.outputTokens ?? 0),
        0,
      ),
      versions: [...new Set(list.map((r) => r.agentVersion))].sort(),
    });
  }
  return summaries.sort(
    (x, y) => y.rate - x.rate || (x.medianMs ?? 0) - (y.medianMs ?? 0),
  );
}

export interface Pairwise {
  a: string;
  b: string;
  bothFail: number;
  bothPass: number;
  onlyA: number;
  onlyB: number;
  p: number;
  tasks: number;
}

/** Compare agents on the tasks that both attempted. A task counts as solved when most trials pass. */
export function pairwise(runs: readonly RunRecord[]): Pairwise[] {
  const solved = new Map<string, Map<string, boolean>>();
  for (const [agent, list] of Map.groupBy(
    runs.filter(isGraded),
    (r) => r.agent,
  )) {
    const perTask = new Map<string, boolean>();
    for (const [task, trials] of Map.groupBy(list, (r) => r.task)) {
      const passes = trials.filter((r) => r.outcome === "pass").length;
      perTask.set(task, passes * 2 > trials.length);
    }
    solved.set(agent, perTask);
  }
  const agents = [...solved.keys()].sort();
  const out: Pairwise[] = [];
  for (let i = 0; i < agents.length; i += 1) {
    for (let j = i + 1; j < agents.length; j += 1) {
      const a = agents[i]!;
      const b = agents[j]!;
      const sa = solved.get(a)!;
      const sb = solved.get(b)!;
      let bothPass = 0;
      let bothFail = 0;
      let onlyA = 0;
      let onlyB = 0;
      for (const [task, passA] of sa) {
        const passB = sb.get(task);
        if (passB === undefined) continue;
        if (passA && passB) bothPass += 1;
        else if (passA) onlyA += 1;
        else if (passB) onlyB += 1;
        else bothFail += 1;
      }
      out.push({
        a,
        b,
        bothFail,
        bothPass,
        onlyA,
        onlyB,
        p: mcnemarExact(onlyA, onlyB),
        tasks: bothPass + bothFail + onlyA + onlyB,
      });
    }
  }
  return out;
}

export interface Drift {
  agent: string;
  baseline: { n: number; passes: number };
  /** Models that appear in the recent window and not in the baseline. */
  modelsAdded: string[];
  modelsRemoved: string[];
  p: number;
  recent: { n: number; passes: number };
  verdict:
    "improved" | "insufficient-data" | "model-changed" | "regressed" | "stable";
}

export interface DriftOptions {
  alpha: number;
  /** The baseline is this many days before the recent window. */
  baselineDays: number;
  minRuns: number;
  now: Date;
  windowDays: number;
}

/**
 * Compare the last `windowDays` with the `baselineDays` before them, per agent.
 * Only tasks that were run in both periods count, and the two periods are
 * compared task by task, so neither a different mix of tasks nor a different
 * number of runs per task can look like a change in the agent. Pass runs of
 * one mode only.
 *
 * The baseline has an end: after a model switch, the old model leaves the
 * baseline and the verdict returns to stable.
 */
export function drift(
  runs: readonly RunRecord[],
  options: DriftOptions,
): Drift[] {
  const cutoff = options.now.getTime() - options.windowDays * 86400_000;
  const oldest = cutoff - options.baselineDays * 86400_000;
  const out: Drift[] = [];
  for (const [agent, all] of Map.groupBy(
    runs.filter(isGraded),
    (r) => r.agent,
  )) {
    const at = (r: RunRecord) => Date.parse(r.startedAt);
    const recentAll = all.filter((r) => at(r) >= cutoff);
    const baselineAll = all.filter((r) => at(r) < cutoff && at(r) >= oldest);
    const before = new Set(baselineAll.map((r) => r.task));
    const shared = new Set(
      recentAll.map((r) => r.task).filter((task) => before.has(task)),
    );
    const recent = recentAll.filter((r) => shared.has(r.task));
    const baseline = baselineAll.filter((r) => shared.has(r.task));
    const count = (rs: RunRecord[]) => ({
      n: rs.length,
      passes: rs.filter((r) => r.outcome === "pass").length,
    });
    const r = count(recent);
    const b = count(baseline);
    const recentModels = new Set(recent.flatMap((x) => x.usage.models));
    const baseModels = new Set(baseline.flatMap((x) => x.usage.models));
    const modelsAdded = [...recentModels]
      .filter((m) => !baseModels.has(m))
      .sort();
    const modelsRemoved = [...baseModels]
      .filter((m) => !recentModels.has(m))
      .sort();
    const baselineByTask = Map.groupBy(baseline, (x) => x.task);
    const tables = [...Map.groupBy(recent, (x) => x.task)].map(
      ([task, rs]): [number, number, number, number] => {
        const now = count(rs);
        const then = count(baselineByTask.get(task) ?? []);
        return [
          now.passes,
          now.n - now.passes,
          then.passes,
          then.n - then.passes,
        ];
      },
    );
    const { expected, observed, p } = stratifiedExact(tables);
    let verdict: Drift["verdict"] = "stable";
    if (r.n < options.minRuns || b.n < options.minRuns) {
      verdict = "insufficient-data";
    } else if (p < options.alpha) {
      verdict = observed < expected ? "regressed" : "improved";
    } else if (modelsAdded.length > 0 || modelsRemoved.length > 0) {
      verdict = "model-changed";
    }
    out.push({
      agent,
      baseline: b,
      modelsAdded,
      modelsRemoved,
      p,
      recent: r,
      verdict,
    });
  }
  return out.sort((x, y) => x.agent.localeCompare(y.agent));
}
