// Issue a Team license key. For the vendor only: it needs the private key.
//
//   HOMEFIELD_SIGNING_KEY=~/.config/homefield/vendor/license-signing-key.pem \
//     node scripts/issue-license.ts --licensee "Example Inc" --seats 10 --expires 2027-12-31
//
// This file is not part of the published package.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs, flagNumber, flagString } from "../src/args.ts";
import { checkLicense, encodeUnsigned } from "../src/license.ts";
import type { LicensePayload } from "../src/license.ts";

const parsed = parseArgs(process.argv.slice(2), []);
const keyPath = process.env["HOMEFIELD_SIGNING_KEY"];
const licensee = flagString(parsed, "licensee");
const expires = flagString(parsed, "expires");
if (!keyPath || !licensee || !expires || !/^\d{4}-\d{2}-\d{2}$/.test(expires)) {
  process.stderr.write(
    "Usage: HOMEFIELD_SIGNING_KEY=<pem> node scripts/issue-license.ts --licensee <name> --expires YYYY-MM-DD [--seats 5]\n",
  );
  process.exit(2);
}
const payload: LicensePayload = {
  expires,
  issued: new Date().toISOString().slice(0, 10),
  licensee,
  plan: "team",
  seats: flagNumber(parsed, "seats", 5),
};
const unsigned = `HF1.${encodeUnsigned(payload)}`;
const signature = sign(
  null,
  Buffer.from(unsigned),
  createPrivateKey(readFileSync(keyPath, "utf8")),
).toString("base64url");
const key = `${unsigned}.${signature}`;
const check = checkLicense(key);
if (!check.ok) {
  // The private key does not belong to the public key in src/license.ts.
  process.stderr.write(`The new key does not verify: ${check.reason}\n`);
  process.exit(1);
}
process.stdout.write(`${key}\n`);
