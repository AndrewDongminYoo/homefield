import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkLicense, encodeUnsigned } from "../src/license.ts";
import type { LicensePayload } from "../src/license.ts";
import type { Drift } from "../src/stats.ts";
import {
  cronLine,
  hasChange,
  launchdPlist,
  loadPortfolio,
  needsLicense,
  nextTrial,
  nightMessage,
  parseTime,
  rotate,
  scheduleEnv,
} from "../src/team.ts";
import type { RunRecord } from "../src/types.ts";

// A key pair made for the test. The real signing key is not in the repository.
const pair = generateKeyPairSync("ed25519");
const publicPem = pair.publicKey.export({
  format: "pem",
  type: "spki",
}) as string;

function issue(payload: LicensePayload, key = pair.privateKey): string {
  const unsigned = `HF1.${encodeUnsigned(payload)}`;
  return `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString("base64url")}`;
}

const payload: LicensePayload = {
  expires: "2027-06-30",
  issued: "2026-12-25",
  licensee: "Example Inc",
  plan: "team",
  seats: 10,
};
const now = new Date("2026-12-25T00:00:00Z");

test("a signed license is accepted through its last day", () => {
  const key = issue(payload);
  const check = checkLicense(key, now, publicPem);
  assert.equal(check.ok, true);
  assert.equal(check.ok && check.payload.licensee, "Example Inc");
  assert.equal(
    checkLicense(key, new Date("2027-06-30T23:59:00Z"), publicPem).ok,
    true,
  );
  const late = checkLicense(key, new Date("2027-07-01T00:00:00Z"), publicPem);
  assert.equal(late.ok, false);
  assert.match(late.ok ? "" : late.reason, /expired on 2027-06-30/);
});

test("a changed, foreign or malformed license is refused", () => {
  const key = issue(payload);
  const [prefix, , signature] = key.split(".");
  const forged = `${prefix}.${encodeUnsigned({ ...payload, seats: 9999 })}.${signature}`;
  assert.equal(checkLicense(forged, now, publicPem).ok, false);

  const other = generateKeyPairSync("ed25519");
  assert.equal(
    checkLicense(issue(payload, other.privateKey), now, publicPem).ok,
    false,
  );

  for (const bad of ["", "HF1.abc", "HF2.a.b", "not a key", `${key}.extra`]) {
    assert.equal(checkLicense(bad, now, publicPem).ok, false, bad);
  }
  // A key signed with the test pair does not pass the built-in public key.
  assert.equal(checkLicense(key, now).ok, false);
});

test("rotate walks through every task and repeats for the same day", () => {
  const tasks = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({ id }));
  const day = (n: number) => new Date(Date.UTC(2026, 11, 25 + n));
  assert.deepEqual(rotate(tasks, 3, day(0)), rotate(tasks, 3, day(0)));
  const seen = new Set<string>();
  for (let n = 0; n < 7; n += 1) {
    const picked = rotate(tasks, 3, day(n));
    assert.equal(picked.length, 3);
    assert.equal(new Set(picked.map((t) => t.id)).size, 3);
    for (const t of picked) seen.add(t.id);
  }
  assert.equal(seen.size, 7);
  assert.equal(rotate(tasks, 10, day(0)).length, 7);
});

test("nextTrial counts per task, agent and mode", () => {
  const runs = [
    { agent: "claude", mode: "spec" as const, task: "t1", trial: 1 },
    { agent: "claude", mode: "spec" as const, task: "t1", trial: 2 },
    { agent: "codex", mode: "spec" as const, task: "t1", trial: 1 },
    { agent: "claude", task: "t1", trial: 5 },
  ];
  assert.equal(nextTrial(runs, "t1", "claude", "spec"), 3);
  assert.equal(nextTrial(runs, "t1", "codex", "spec"), 2);
  assert.equal(nextTrial(runs, "t1", "claude", "blind"), 6);
  assert.equal(nextTrial(runs, "t2", "claude", "spec"), 1);
});

test("a portfolio is checked and its paths are made absolute", () => {
  const dir = mkdtempSync(join(tmpdir(), "homefield-portfolio-"));
  try {
    const file = join(dir, "p.json");
    writeFileSync(
      file,
      JSON.stringify({ repos: ["./one", "/abs/two"], tasks: 2 }),
    );
    const portfolio = loadPortfolio(file);
    assert.deepEqual(portfolio.repos, [join(dir, "one"), "/abs/two"]);
    assert.equal(portfolio.agents, "claude,codex");
    assert.equal(portfolio.mode, "spec");
    assert.equal(portfolio.notify, "changes");
    assert.equal(needsLicense(portfolio), true);
    assert.equal(needsLicense({ repos: ["/a"], webhook: undefined }), false);
    assert.equal(
      needsLicense({ repos: ["/a"], webhook: "https://x.example/h" }),
      true,
    );

    writeFileSync(file, JSON.stringify({ repos: [] }));
    assert.throws(() => loadPortfolio(file), /"repos" must be a list/);
    writeFileSync(
      file,
      JSON.stringify({ repos: ["a"], webhook: "http://plain.example" }),
    );
    assert.throws(() => loadPortfolio(file), /https URL/);
    assert.throws(() => loadPortfolio(join(dir, "missing.json")), /not found/);
    for (const tasks of ["three", 0, 1.5, -1]) {
      writeFileSync(file, JSON.stringify({ repos: ["a"], tasks }));
      assert.throws(() => loadPortfolio(file), /whole number/, String(tasks));
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a portfolio key that is not a setting, or a value of the wrong type, is an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "homefield-portfolio-"));
  try {
    const file = join(dir, "p.json");
    // "webhok" for "webhook": without the check the night runs with no alert.
    const cases: [string, RegExp][] = [
      [
        '{ "repos": ["a"], "webhok": "https://x.example/h" }',
        /p\.json: "webhok" is not a setting/,
      ],
      [
        '{ "repos": ["a"], "agent": "claude", "task": 1 }',
        /"agent", "task" are not settings/,
      ],
      ['{ "repos": ["a"], "agents": ["claude"] }', /p\.json: "agents" must be/],
      ['{ "repos": ["a"], "agents": "" }', /p\.json: "agents" must be/],
      ['{ "repos": ["a"], "reportDir": 5 }', /p\.json: "reportDir" must be/],
      [
        '{ "repos": ["a"], "webhook": ["https://x.example/h"] }',
        /p\.json: "webhook" must be an https URL/,
      ],
      ['{ "repos": ["a"], "webhook": "https://" }', /https URL/],
      ['{ "repos": ["a"], "mode": 1 }', /p\.json: "mode" must be/],
      ["null", /p\.json: the file must hold a JSON object/],
      ['{ "repos": ["a"], }', /p\.json: /],
    ];
    for (const [text, pattern] of cases) {
      writeFileSync(file, text);
      assert.throws(() => loadPortfolio(file), pattern, text);
    }
    // Editors use this key to find a schema. It is not a setting.
    writeFileSync(
      file,
      JSON.stringify({
        $schema: "./schema.json",
        agents: "claude",
        mode: "blind",
        notify: "always",
        reportDir: "./reports",
        repos: ["a"],
        tasks: 1,
        webhook: "https://x.example/h",
      }),
    );
    const portfolio = loadPortfolio(file);
    assert.equal(portfolio.agents, "claude");
    assert.equal(portfolio.reportDir, join(dir, "reports"));
    assert.equal(portfolio.webhook, "https://x.example/h");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("the night message names a regression and a model change", () => {
  const run = (agent: string, outcome: RunRecord["outcome"]) =>
    ({ agent, outcome }) as RunRecord;
  const base: Omit<Drift, "agent" | "verdict"> = {
    baseline: { n: 12, passes: 11 },
    modelsAdded: [],
    modelsRemoved: [],
    p: 0.004,
    recent: { n: 12, passes: 4 },
  };
  const quiet = [
    {
      drift: [{ ...base, agent: "claude", verdict: "stable" as const }],
      repo: "api",
      runs: [run("claude", "pass")],
    },
  ];
  assert.equal(hasChange(quiet), false);
  assert.match(
    nightMessage(quiet, "/r.html"),
    /no change on your code\napi: claude 1\/1/,
  );

  const loud = [
    {
      drift: [
        { ...base, agent: "claude", verdict: "regressed" as const },
        {
          ...base,
          agent: "codex",
          modelsAdded: ["m2"],
          modelsRemoved: ["m1"],
          verdict: "model-changed" as const,
        },
      ],
      repo: "api",
      runs: [
        run("claude", "fail"),
        run("claude", "pass"),
        run("codex", "pass"),
      ],
    },
  ];
  assert.equal(hasChange(loud), true);
  const text = nightMessage(loud, "/r.html");
  assert.match(text, /an agent changed on your code/);
  assert.match(text, /api: claude 1\/2, codex 1\/1/);
  assert.match(text, /claude regressed: 11\/12 before, 4\/12 now \(p=0\.004\)/);
  assert.match(text, /codex reports different models: new m2, gone m1/);
  assert.match(text, /report: \/r\.html$/);

  // One agent that got worse and reports another model: the message says both.
  const both = nightMessage(
    [
      {
        drift: [
          {
            ...base,
            agent: "claude",
            modelsAdded: ["m2"],
            modelsRemoved: ["m1"],
            verdict: "regressed" as const,
          },
        ],
        repo: "api",
        runs: [run("claude", "fail")],
      },
    ],
    "/r.html",
  );
  assert.match(
    both,
    /claude regressed: 11\/12 before, 4\/12 now \(p=0\.004\); models: new m2, gone m1/,
  );

  // A usage limit is not a failed task, and a broken repository is not quiet.
  const limited = [
    {
      drift: [],
      repo: "api",
      runs: [run("claude", "pass"), run("claude", "agent-error")],
    },
    { drift: [], error: "not a git repository", repo: "gone", runs: [] },
  ];
  const limitedText = nightMessage(limited, "/r.html");
  assert.match(limitedText, /1 of 2 repositories could not be measured/);
  assert.match(limitedText, /api: claude 1\/1 \(1 not graded\)/);
  assert.match(limitedText, /gone: FAILED, not a git repository/);
});

test("the launchd job and the cron line carry the schedule and quote paths", () => {
  const plist = launchdPlist({
    cli: "/opt/home field/cli.js",
    hour: 3,
    logDir: "/logs",
    minute: 30,
    node: "/usr/bin/node",
    path: "/usr/bin:/bin",
    portfolio: "/p/a&b.json",
  });
  assert.match(plist, /<string>dev\.homefield\.nightly<\/string>/);
  assert.match(plist, /<string>\/opt\/home field\/cli\.js<\/string>/);
  assert.match(plist, /<string>\/p\/a&amp;b\.json<\/string>/);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>3<\/integer>/);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>30<\/integer>/);
  assert.equal(
    cronLine({
      cli: "/c l/i.js",
      env: { HOMEFIELD_HOME: "/data" },
      hour: 3,
      minute: 30,
      node: "/n",
      path: "/usr/bin:/opt/agents",
      portfolio: "/p.json",
    }),
    "30 3 * * * PATH='/usr/bin:/opt/agents' HOMEFIELD_HOME='/data' '/n' '/c l/i.js' nightly --portfolio '/p.json'",
  );
  const withEnv = launchdPlist({
    cli: "/c",
    env: scheduleEnv({
      CODEX_HOME: "/codex",
      HOMEFIELD_LICENSE: "secret",
      PATH: "/x",
    }),
    hour: 1,
    logDir: "/l",
    minute: 0,
    node: "/n",
    path: "/x",
    portfolio: "/p",
  });
  assert.match(withEnv, /<key>CODEX_HOME<\/key>\s*<string>\/codex<\/string>/);
  assert.doesNotMatch(withEnv, /secret/);
  assert.deepEqual(parseTime("03:30"), { hour: 3, minute: 30 });
  assert.throws(() => parseTime("24:00"), /--at needs a time/);
  assert.throws(() => parseTime("3pm"), /--at needs a time/);
});
