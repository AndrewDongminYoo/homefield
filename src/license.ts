import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// The public half of the key that signs Team licenses. The private half is
// never in this repository. Verification needs no network.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEATuRkR87ohO5YWeLY3VyB2ytZsJi5RyKjQl6zsdx31UI=
-----END PUBLIC KEY-----
`;

export interface LicensePayload {
  /** Last valid day, as YYYY-MM-DD. */
  expires: string;
  issued: string;
  licensee: string;
  plan: "team";
  seats: number;
}

export type LicenseCheck =
  { ok: true; payload: LicensePayload } | { ok: false; reason: string };

const PREFIX = "HF1";

export function encodeUnsigned(payload: LicensePayload): string {
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

/**
 * Check a key of the form `HF1.<payload>.<signature>`. The signature is
 * Ed25519 over the text `HF1.<payload>`.
 */
export function checkLicense(
  key: string,
  now: Date = new Date(),
  publicKeyPem: string = PUBLIC_KEY_PEM,
): LicenseCheck {
  const parts = key.trim().split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    return { ok: false, reason: "the key is not in the HF1 format" };
  }
  const [, body, signature] = parts as [string, string, string];
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(`${PREFIX}.${body}`),
      createPublicKey(publicKeyPem),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "the signature does not match" };
  let payload: LicensePayload;
  try {
    payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    ) as LicensePayload;
  } catch {
    return { ok: false, reason: "the key holds no readable license" };
  }
  if (payload.plan !== "team" || !/^\d{4}-\d{2}-\d{2}$/.test(payload.expires)) {
    return { ok: false, reason: "the key holds no Team license" };
  }
  // Valid through the end of the last day, in UTC.
  if (now.toISOString().slice(0, 10) > payload.expires) {
    return { ok: false, reason: `the license expired on ${payload.expires}` };
  }
  return { ok: true, payload };
}

export function licensePath(): string {
  const base = process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  return join(base, "homefield", "license.key");
}

/** The stored key, or the one in HOMEFIELD_LICENSE, which suits CI. */
export function readStoredLicense(): string | undefined {
  const fromEnv = process.env["HOMEFIELD_LICENSE"];
  if (fromEnv) return fromEnv;
  const path = licensePath();
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function storeLicense(key: string): string {
  const path = licensePath();
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeFileSync(path, `${key.trim()}\n`, { mode: 0o600 });
  return path;
}

/**
 * The license as a scheduled job will see it: the stored file only. A job
 * started by launchd or cron does not inherit HOMEFIELD_LICENSE.
 */
export function installedLicense(now: Date = new Date()): LicenseCheck {
  const path = licensePath();
  if (!existsSync(path)) {
    return { ok: false, reason: "no license is installed" };
  }
  return checkLicense(readFileSync(path, "utf8"), now);
}

export function currentLicense(now: Date = new Date()): LicenseCheck {
  const key = readStoredLicense();
  if (key === undefined)
    return { ok: false, reason: "no license is installed" };
  return checkLicense(key, now);
}
