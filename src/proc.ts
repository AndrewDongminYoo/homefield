import { spawn } from "node:child_process";

export interface ProcResult {
  code: number | null;
  ms: number;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

export interface ProcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** Maximum bytes kept per stream. The tail is kept, because failures print last. */
  maxBytes?: number;
  timeoutMs?: number;
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.max && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      if (dropped) this.size -= dropped.length;
    }
  }
  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

/**
 * Run a program with an argument vector (no shell).
 * The child gets its own process group so that a timeout stops the whole tree.
 */
export function run(
  cmd: string,
  args: readonly string[],
  opts: ProcOptions = {},
): Promise<ProcResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = new TailBuffer(opts.maxBytes ?? DEFAULT_MAX_BYTES);
    const err = new TailBuffer(opts.maxBytes ?? DEFAULT_MAX_BYTES);
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      detached: true,
      env: opts.env ?? process.env,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const killTree = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    let timer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree("SIGTERM");
        hardTimer = setTimeout(() => killTree("SIGKILL"), 5000);
      }, opts.timeoutMs);
    }
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve({
        code,
        ms: Date.now() - started,
        stderr: err.toString(),
        stdout: out.toString(),
        timedOut,
      });
    };
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => {
      err.push(Buffer.from(String(e)));
      finish(null);
    });
    child.on("close", (code) => finish(code));
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

/** Run a command line through /bin/sh. Use only for user-configured commands. */
export function shell(
  commandLine: string,
  opts: ProcOptions = {},
): Promise<ProcResult> {
  return run("/bin/sh", ["-c", commandLine], opts);
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function tail(text: string, lines: number): string {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}
