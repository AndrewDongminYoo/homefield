import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_IGNORE, loadConfig } from "../src/config.ts";

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "homefield-config-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function withConfig<T>(text: string, fn: (dir: string) => T): T {
  return withDir((dir) => {
    // A manifest that detection understands: a broken homefield.json must not
    // fall back to it without a word.
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "homefield.json"), text);
    return fn(dir);
  });
}

test("a repository without homefield.json uses the detected commands", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "package.json"), "{}");
    const config = loadConfig(dir);
    assert.equal(config.test, "node --test {files}");
    assert.deepEqual(config.ignore, DEFAULT_IGNORE);
  });
});

test("a homefield.json that does not parse is an error, not a fallback", () => {
  withConfig('{ "test": "my-runner {files}", }', (dir) => {
    assert.throws(() => loadConfig(dir), /homefield\.json/);
  });
  withConfig("[]", (dir) => {
    assert.throws(() => loadConfig(dir), /homefield\.json.*object/);
  });
});

test("a homefield.json value of the wrong type names its key", () => {
  const cases: [string, RegExp][] = [
    ['{ "ignore": "docs/" }', /homefield\.json: "ignore"/],
    ['{ "test": 5 }', /homefield\.json: "test"/],
    ['{ "test": "" }', /homefield\.json: "test"/],
    ['{ "setup": false }', /homefield\.json: "setup"/],
    ['{ "testPatterns": ["ok", 1] }', /homefield\.json: "testPatterns"/],
    [
      '{ "testTargetPatterns": ["("] }',
      /homefield\.json: "testTargetPatterns"/,
    ],
    ['{ "agents": { "mine": { "command": "x" } } }', /"agents\.mine\.args"/],
    [
      '{ "agents": { "mine": { "command": "x", "args": [], "parser": "xml" } } }',
      /"agents\.mine\.parser"/,
    ],
    ['{ "prices": { "m": { "input": "2" } } }', /"prices\.m\.input"/],
  ];
  for (const [text, pattern] of cases) {
    withConfig(text, (dir) => {
      assert.throws(() => loadConfig(dir), pattern, text);
    });
  }
});

test("a homefield.json key that is not a setting is an error that names it", () => {
  // "tests" for "test": without the check the detected command runs instead.
  withConfig('{ "tests": "my-runner {files}" }', (dir) => {
    assert.throws(() => loadConfig(dir), /homefield\.json: "tests" is not/);
  });
  withConfig('{ "test": "x", "Setup": "y", "timeout": 5 }', (dir) => {
    assert.throws(() => loadConfig(dir), /"Setup", "timeout" are not settings/);
  });
  // Editors use this key to find a schema. It is not a setting.
  withConfig('{ "$schema": "./schema.json", "test": "x {files}" }', (dir) => {
    assert.equal(loadConfig(dir).test, "x {files}");
  });
});

test("the documented homefield.json shapes load", () => {
  const text = JSON.stringify({
    agents: {
      mine: {
        args: ["--print", "{prompt}", "--model", "{model}"],
        command: "my-agent",
        name: "mine",
        parser: "text",
      },
    },
    prices: { "my-model": { cachedInput: 0.2, input: 2, output: 10 } },
    setup: null,
    test: "pnpm exec vitest run {files}",
    testPatterns: ["(^|/)tests?/"],
    testTargetPatterns: [String.raw`\.test\.[jt]sx?$`],
  });
  withConfig(text, (dir) => {
    const config = loadConfig(dir);
    assert.equal(config.test, "pnpm exec vitest run {files}");
    assert.equal(config.setup, null);
    assert.equal(config.agents?.["mine"]?.command, "my-agent");
    assert.equal(config.prices?.["my-model"]?.output, 10);
  });
});
