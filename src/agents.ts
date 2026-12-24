import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "./proc.ts";
import type { AgentSpec, Usage } from "./types.ts";

/**
 * Built-in agents. `{prompt}`, `{dir}` and `{model}` are replaced in `args`.
 * An argument that contains `{model}` is dropped, together with the flag
 * before it, when no model is requested.
 */
export const PRESETS: Record<string, AgentSpec> = {
  claude: {
    args: [
      "-p",
      "{prompt}",
      // One event per line as the run goes, so that a run stopped by the
      // time limit still leaves a transcript.
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      "Bash,Edit,Write,Read,Glob,Grep",
      "--no-session-persistence",
      "--model",
      "{model}",
    ],
    command: "claude",
    // A nested session must not inherit the markers of the session that started it.
    dropEnv: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"],
    name: "claude",
    parser: "claude-json",
  },
  codex: {
    args: [
      "exec",
      "--json",
      "--sandbox",
      "workspace-write",
      "--skip-git-repo-check",
      "--ephemeral",
      "-C",
      "{dir}",
      "--model",
      "{model}",
      "{prompt}",
    ],
    command: "codex",
    name: "codex",
    parser: "codex-jsonl",
  },
  agy: {
    args: [
      "-p",
      "{prompt}",
      "--output-format",
      "json",
      "--mode",
      "accept-edits",
      "--model",
      "{model}",
    ],
    command: "agy",
    name: "agy",
    parser: "agy-json",
  },
  opencode: {
    args: [
      "run",
      "--format",
      "json",
      "--auto",
      "--model",
      "{model}",
      "{prompt}",
    ],
    command: "opencode",
    name: "opencode",
    parser: "opencode-json",
  },
};

/** Parse `name` or `name:model`, for example `claude:claude-sonnet-5-6`. */
export function resolveAgent(
  spec: string,
  custom: Record<string, AgentSpec> = {},
): AgentSpec {
  const colon = spec.indexOf(":");
  const base = colon === -1 ? spec : spec.slice(0, colon);
  const model = colon === -1 ? undefined : spec.slice(colon + 1);
  const preset = custom[base] ?? PRESETS[base];
  if (!preset) {
    const known = [...Object.keys(PRESETS), ...Object.keys(custom)].join(", ");
    throw new Error(`Unknown agent "${base}". Known agents: ${known}`);
  }
  return { ...preset, model: model ?? preset.model, name: spec };
}

export function buildArgs(
  agent: AgentSpec,
  prompt: string,
  dir: string,
): string[] {
  const out: string[] = [];
  for (const arg of agent.args) {
    if (arg.includes("{model}")) {
      if (agent.model === undefined) {
        out.pop();
        continue;
      }
      out.push(arg.replaceAll("{model}", agent.model));
      continue;
    }
    if (arg === "{prompt}") {
      if (agent.promptVia !== "stdin") out.push(prompt);
      continue;
    }
    out.push(arg.replaceAll("{dir}", dir));
  }
  return out;
}

function lastJsonLines(text: string): unknown[] {
  const events: unknown[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Not an event line.
    }
  }
  return events;
}

type Json = Record<string, unknown>;

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function parseClaude(stdout: string): Usage & { error?: string } {
  let events: unknown;
  try {
    events = JSON.parse(stdout);
  } catch {
    events = lastJsonLines(stdout);
  }
  const list = (Array.isArray(events) ? events : [events]) as Json[];
  const result = list.findLast((e) => e?.["type"] === "result");
  if (!result) {
    // A run that was stopped has no summary. The messages still name the model.
    const seen = new Set<string>();
    for (const event of list) {
      const model = (event?.["message"] as Json | undefined)?.["model"];
      if (event?.["type"] === "assistant" && typeof model === "string") {
        seen.add(model);
      }
    }
    return { error: "no result event in output", models: [...seen].sort() };
  }
  const usage = (result["usage"] ?? {}) as Json;
  const modelUsage = (result["modelUsage"] ?? {}) as Record<string, Json>;
  // modelUsage lists every model that served a request, which exposes a fallback.
  const models = Object.keys(modelUsage).sort();
  const cacheRead = num(usage["cache_read_input_tokens"]) ?? 0;
  const cacheCreate = num(usage["cache_creation_input_tokens"]) ?? 0;
  const byModel: NonNullable<Usage["byModel"]> = {};
  for (const [model, detail] of Object.entries(modelUsage)) {
    byModel[model] = {
      costUsd: num(detail["costUSD"]),
      outputTokens: num(detail["outputTokens"]),
    };
  }
  return {
    byModel: models.length > 0 ? byModel : undefined,
    cachedInputTokens: cacheRead,
    costUsd: num(result["total_cost_usd"]),
    error:
      result["is_error"] === true
        ? String(result["subtype"] ?? "error")
        : undefined,
    inputTokens: (num(usage["input_tokens"]) ?? 0) + cacheRead + cacheCreate,
    models,
    outputTokens: num(usage["output_tokens"]),
    modelMs: num(result["duration_api_ms"]),
    turns: num(result["num_turns"]),
    wallMs: num(result["duration_ms"]),
  };
}

export function parseCodex(stdout: string): Usage & { error?: string } {
  const events = lastJsonLines(stdout) as Json[];
  let input = 0;
  let cached = 0;
  let output = 0;
  let turns = 0;
  let error: string | undefined;
  for (const event of events) {
    if (event["type"] === "turn.completed") {
      const usage = (event["usage"] ?? {}) as Json;
      input += num(usage["input_tokens"]) ?? 0;
      cached += num(usage["cached_input_tokens"]) ?? 0;
      output += num(usage["output_tokens"]) ?? 0;
      turns += 1;
    }
    if (event["type"] === "turn.failed" || event["type"] === "error") {
      const detail =
        (event["error"] as Json | undefined)?.["message"] ?? event["message"];
      error = String(detail ?? "turn failed");
    }
  }
  if (turns === 0 && !error) error = "no completed turn in output";
  return {
    cachedInputTokens: cached,
    error,
    inputTokens: input,
    models: [],
    outputTokens: output,
    turns,
  };
}

/**
 * OpenCode prints one `step_finish` event per model call, with token counts.
 * The events observed in v2.4.5 carry no model identifier.
 */
export function parseOpencode(stdout: string): Usage & { error?: string } {
  const events = lastJsonLines(stdout) as Json[];
  let input = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  let steps = 0;
  for (const event of events) {
    if (event["type"] !== "step_finish") continue;
    const part = (event["part"] ?? {}) as Json;
    const tokens = (part["tokens"] ?? {}) as Json;
    const cacheRead = num((tokens["cache"] as Json | undefined)?.["read"]) ?? 0;
    input += (num(tokens["input"]) ?? 0) + cacheRead;
    cached += cacheRead;
    output += (num(tokens["output"]) ?? 0) + (num(tokens["reasoning"]) ?? 0);
    cost += num(part["cost"]) ?? 0;
    steps += 1;
  }
  return {
    cachedInputTokens: cached,
    costUsd: cost > 0 ? cost : undefined,
    error: steps === 0 ? "no finished step in output" : undefined,
    inputTokens: input,
    models: [],
    outputTokens: output,
    turns: steps,
  };
}

/**
 * Antigravity prints one JSON object: a status, the number of turns and token
 * counts. It names no model and no cost.
 */
export function parseAgy(stdout: string): Usage & { error?: string } {
  let result: Json;
  try {
    result = JSON.parse(stdout.trim()) as Json;
  } catch {
    return { error: "no JSON result in output", models: [] };
  }
  const usage = (result["usage"] ?? {}) as Json;
  const cached = num(usage["cache_read_tokens"]) ?? 0;
  const status = result["status"];
  return {
    cachedInputTokens: cached,
    error: status === "SUCCESS" ? undefined : String(status ?? "no status"),
    inputTokens: (num(usage["input_tokens"]) ?? 0) + cached,
    models: [],
    outputTokens:
      (num(usage["output_tokens"]) ?? 0) + (num(usage["thinking_tokens"]) ?? 0),
    turns: num(result["num_turns"]),
  };
}

export function parseOutput(
  agent: AgentSpec,
  stdout: string,
): Usage & { error?: string } {
  switch (agent.parser) {
    case "agy-json":
      return parseAgy(stdout);
    case "claude-json":
      return parseClaude(stdout);
    case "codex-jsonl":
      return parseCodex(stdout);
    case "opencode-json":
      return parseOpencode(stdout);
    case "text":
      return { models: [] };
  }
}

/**
 * Codex does not print the model in its event stream. When no model is
 * requested, read the configured default so that a change of default shows up
 * in the results. The value is what is configured, not what the server reports.
 */
export function configuredCodexModel(
  path = join(
    process.env["CODEX_HOME"] ?? join(homedir(), ".codex"),
    "config.toml",
  ),
): string | undefined {
  if (!existsSync(path)) return undefined;
  // Only the root table holds the default. A `model` key below the first
  // table header belongs to a profile or a provider. A header is a whole
  // line; a line of an array or of a string that starts with `[` is not one.
  const header = /^[ \t]*\[\[?[\w."' -]+\]\]?[ \t]*(#.*)?$/m;
  const root = readFileSync(path, "utf8").split(header)[0] ?? "";
  const match = /^[ \t]*model[ \t]*=[ \t]*(["'])([^"'\n]+)\1/m.exec(root);
  return match?.[2];
}

export async function agentVersion(agent: AgentSpec): Promise<string> {
  const result = await run(agent.command, ["--version"], { timeoutMs: 15000 });
  return result.code === 0
    ? (result.stdout.trim().split("\n")[0] ?? "unknown")
    : "unknown";
}
