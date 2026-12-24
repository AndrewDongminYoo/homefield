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

function valueOf(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  // A flag that takes a value and got none is a mistake, not a default.
  if (value === true) throw new Error(`--${name} needs a value`);
  return value;
}

export function flagNumber(
  parsed: Parsed,
  name: string,
  fallback: number,
  options: { min?: number } = {},
): number {
  const raw = valueOf(parsed, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} needs a number, got "${raw}"`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new Error(`--${name} must be ${options.min} or more, got "${raw}"`);
  }
  return value;
}

/** A count: a whole number of `min` or more. */
export function flagCount(
  parsed: Parsed,
  name: string,
  fallback: number,
  options: { min?: number } = {},
): number {
  const raw = valueOf(parsed, name);
  if (raw === undefined) return fallback;
  const min = options.min ?? 1;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(
      `--${name} needs a whole number of ${min} or more, got "${raw}"`,
    );
  }
  return value;
}

/** The flags that the command does not know, in the order they were given. */
export function unknownFlags(
  parsed: Parsed,
  allowed: readonly string[],
): string[] {
  return [...parsed.flags.keys()].filter((name) => !allowed.includes(name));
}
