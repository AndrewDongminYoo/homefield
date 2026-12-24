export interface Parsed {
  flags: Map<string, string | true>;
  positional: string[];
}

/** Parse `--name value`, `--name=value` and bare `--name` flags. */
export function parseArgs(
  argv: readonly string[],
  booleans: readonly string[],
): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (
      booleans.includes(name) ||
      next === undefined ||
      next.startsWith("--")
    ) {
      flags.set(name, true);
    } else {
      flags.set(name, next);
      i += 1;
    }
  }
  return { flags, positional };
}

export function flagString(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function flagNumber(
  parsed: Parsed,
  name: string,
  fallback: number,
): number {
  const raw = flagString(parsed, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value))
    throw new Error(`--${name} needs a number, got "${raw}"`);
  return value;
}
