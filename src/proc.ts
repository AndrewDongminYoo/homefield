import { execFile, spawn } from "node:child_process";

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
const EXIT_GRACE_MS = 2000;

/** Process groups that are running now, so that an interrupt can stop them. */
const liveGroups = new Set<number>();

/** Set when shutdown begins. No new child is started after that. */
let shuttingDown = false;

export function isShuttingDown(): boolean {
  return shuttingDown;
}

export function hasLiveChildren(): boolean {
  return liveGroups.size > 0;
}

/** Stop every child at once. For a second interrupt, when waiting is over. */
export function killAllNow(): void {
  shuttingDown = true;
  signalAll("SIGKILL");
  liveGroups.clear();
}

function signalAll(signal: NodeJS.Signals): void {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, signal);
    } catch {
      // The group is already gone.
    }
  }
}

/**
 * Stop every running child. SIGTERM comes first, so that a nested homefield
 * process can stop its own agents; whatever is still alive after the grace
 * period gets SIGKILL.
 */
export async function killAllChildren(
  // A homefield process that another one started gives up sooner, so that
  // the outer one sees it exit before its own grace period ends.
  graceMs = process.env["HOMEFIELD_NESTED"] ? 1500 : 5000,
): Promise<void> {
  shuttingDown = true;
  if (liveGroups.size === 0) return;
  signalAll("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, graceMs));
  signalAll("SIGKILL");
  liveGroups.clear();
}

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
    if (shuttingDown) {
      resolve({
        code: null,
        ms: 0,
        stderr: "homefield is shutting down",
        stdout: "",
        timedOut: false,
      });
      return;
    }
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
    if (child.pid !== undefined) liveGroups.add(child.pid);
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
      if (child.pid !== undefined) liveGroups.delete(child.pid);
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
    child.on("exit", (code) => {
      // The program is gone. Stop everything it left in its process group at
      // once, so that nothing keeps running into the next step. Then give the
      // pipes a moment to drain; a process that left the group can hold them
      // open, and the wait must still end.
      killTree("SIGKILL");
      setTimeout(() => finish(code), EXIT_GRACE_MS).unref();
    });
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

/** Run a program and return its standard output as bytes. Throws when it fails. */
export function runBytes(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { encoding: "buffer", env, maxBuffer: 512 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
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
