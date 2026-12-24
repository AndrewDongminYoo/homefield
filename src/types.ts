export type FileStatus = "A" | "D" | "M";

export interface ChangedFile {
  path: string;
  status: FileStatus;
}

export interface Task {
  /** Committer date of the target commit, ISO 8601. */
  date: string;
  /** Short hash of the target commit. Also the task identifier. */
  id: string;
  parent: string;
  /** What the agent is told to do. Built from the commit message. */
  prompt: string;
  /** Repository name. Set when a report combines several repositories. */
  repo?: string;
  sha: string;
  /** Lines added plus deleted in source files by the original commit. */
  sourceLines: number;
  sourceFiles: string[];
  subject: string;
  /** Test files that the harness passes to the test command. */
  testTargets: string[];
  /** Every test-side file the commit changed. The harness overlays these after the agent stops. */
  testFiles: ChangedFile[];
  validation?: Validation;
}

export interface Validation {
  checkedAt: string;
  /** The end of the test output behind a rejection, for the `--why` listing. */
  detail?: string;
  /** True when the tests fail at the parent commit and pass at the target commit. */
  failToPass: boolean;
  parentExit: number | null;
  reason?: string;
  targetExit: number | null;
}

export interface RepoConfig {
  /** Extra agents, keyed by name. Same shape as the built-in presets. */
  agents?: Record<string, AgentSpec>;
  /**
   * US dollars per million tokens, keyed by model name. Used only for runs
   * whose agent printed no cost. `cachedInput` defaults to `input`.
   */
  prices?: Record<
    string,
    { cachedInput?: number; input: number; output: number }
  >;
  /** Paths that are neither source nor test: documentation, lockfiles, CI. */
  ignore: string[];
  /** Runs in the sandbox before the agent starts and again before grading. */
  setup: string | null;
  /** `{files}` is replaced with the quoted test targets of the task. */
  test: string;
  /** Regular expressions. A path that matches one is a test-side file. */
  testPatterns: string[];
  /** Regular expressions on the base name. A match is passed to the test command. */
  testTargetPatterns: string[];
}

export interface AgentSpec {
  args: string[];
  command: string;
  /** Variables removed from the environment of the agent process. */
  dropEnv?: string[];
  model?: string;
  name: string;
  parser: "agy-json" | "claude-json" | "codex-jsonl" | "opencode-json" | "text";
  /** When set, the prompt goes to standard input and not into `args`. */
  promptVia?: "arg" | "stdin";
}

export interface Usage {
  /** Per-model share of the run, when the agent reports it. */
  byModel?: Record<string, { costUsd?: number; outputTokens?: number }>;
  cachedInputTokens?: number;
  costUsd?: number;
  inputTokens?: number;
  /** Model identifiers that the agent reported for this run. */
  models: string[];
  outputTokens?: number;
  turns?: number;
  /**
   * Milliseconds the agent spent waiting for the model, and its own count of
   * the whole run. The rest went to tools, hooks and startup.
   */
  modelMs?: number;
  wallMs?: number;
}

export type Outcome =
  | "agent-error"
  | "fail"
  | "grade-error"
  | "no-change"
  | "pass"
  | "setup-error"
  | "timeout";

/**
 * `spec`: the failing tests are in the checkout and the agent must make them pass.
 * `blind`: the agent gets only the commit message; the tests stay hidden.
 */
export type Mode = "blind" | "spec";

export interface RunRecord {
  agent: string;
  agentMs: number;
  agentVersion: string;
  diff: { added: number; deleted: number; files: number };
  finishedAt: string;
  /** Absent in records written before modes existed; those runs were blind. */
  mode?: Mode;
  outcome: Outcome;
  /** File name of the saved patch, relative to the data directory. */
  patch?: string;
  /**
   * True when the agent's output names the path of the original repository.
   * The original holds the target commit, so such a run may have seen the
   * answer. Computed when a report is written; not stored.
   */
  readOriginal?: boolean;
  requestedModel?: string;
  runId: string;
  startedAt: string;
  task: string;
  testExit: number | null;
  testTail: string;
  /** File name of the saved agent output, relative to the data directory. */
  transcript?: string;
  trial: number;
  usage: Usage;
}
