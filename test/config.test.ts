/**
 * Tests for config_keys.ts and the hardened read path in project.ts:
 * per-key validation, unknown-key did-you-mean, normalizeConfig, and
 * the write→read→unset round-trip against a temp config home.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  CONFIG_KEYS,
  CONFIG_KEY_NAMES,
  normalizeConfig,
  unknownKeyError,
  validateConfigValue,
} from "../src/config_keys.js";
import { configPath, readConfig, writeConfig } from "../src/project.js";
import type { XrouterConfig } from "../src/types.js";
import { withTempConfigHome, withXrouterConfigHome } from "./helpers.js";

// ---------------------------------------------------------------------------
// validateConfigValue
// ---------------------------------------------------------------------------

test("validateConfigValue: unknown key → did-you-mean + pointer to list", () => {
  const err = validateConfigValue("routing_stratgy", "fastest");
  assert.ok(err);
  assert.match(err, /Unknown config key 'routing_stratgy'/);
  assert.match(err, /Did you mean 'routing_strategy'/);
  assert.match(err, /Run `xrouter config list`/);
});

test("validateConfigValue: version is read-only", () => {
  const err = validateConfigValue("version", "2");
  assert.ok(err);
  assert.match(err, /read-only/);
});

test("validateConfigValue: routing_strategy accepts all enum values", () => {
  for (const value of ["balanced", "cheapest", "fastest", "reliable", "weighted", "random", "round-robin"]) {
    assert.equal(validateConfigValue("routing_strategy", value), null);
  }
});

test("validateConfigValue: routing_strategy typo → did-you-mean", () => {
  const err = validateConfigValue("routing_strategy", "fast");
  assert.ok(err);
  assert.match(err, /not a valid routing strategy/);
  assert.match(err, /Did you mean 'fastest'/);
  assert.match(err, /Valid values: balanced, cheapest, fastest/);
});

test("validateConfigValue: input_optimizer accepts none and llmtrim", () => {
  assert.equal(validateConfigValue("input_optimizer", "none"), null);
  assert.equal(validateConfigValue("input_optimizer", "llmtrim"), null);
  const err = validateConfigValue("input_optimizer", "llm-trim");
  assert.ok(err);
  assert.match(err, /not a valid input optimizer/);
});

test("validateConfigValue: default_agent and default_circuit pass schema validation", () => {
  // Structurally valid keys; the live checks (agent registry, catalog)
  // happen in the CLI layer, so the schema accepts any string here.
  assert.equal(validateConfigValue("default_agent", "opencode"), null);
  assert.equal(validateConfigValue("default_circuit", "cv-anything"), null);
});

// ---------------------------------------------------------------------------
// unknownKeyError / CONFIG_KEYS metadata
// ---------------------------------------------------------------------------

test("unknownKeyError: no suggestion for unrelated keys", () => {
  const err = unknownKeyError("nope");
  assert.match(err, /Unknown config key 'nope'/);
  assert.doesNotMatch(err, /Did you mean/);
});

test("CONFIG_KEYS: every key is listed in CONFIG_KEY_NAMES, version read-only", () => {
  assert.deepEqual(CONFIG_KEY_NAMES, [
    "version",
    "default_agent",
    "default_circuit",
    "routing_strategy",
    "input_optimizer",
  ]);
  assert.equal(CONFIG_KEYS.version.readonly, true);
  assert.equal(CONFIG_KEYS.routing_strategy.default, "fastest");
  assert.equal(CONFIG_KEYS.input_optimizer.default, "none");
  assert.equal(CONFIG_KEYS.default_agent.default, undefined);
});

// ---------------------------------------------------------------------------
// normalizeConfig
// ---------------------------------------------------------------------------

test("normalizeConfig: unknown keys are dropped with a warning", () => {
  const { config, warnings } = normalizeConfig({
    version: 1,
    routing_strategy: "cheapest",
    typo_key: "x",
  } as never);
  assert.equal("typo_key" in config, false);
  assert.equal(config.routing_strategy, "cheapest");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /typo_key/);
});

test("normalizeConfig: version defaults to 1 when absent", () => {
  const { config } = normalizeConfig({ routing_strategy: "fastest" } as never);
  assert.equal(config.version, 1);
});

test("normalizeConfig: invalid enum value throws with valid values", () => {
  assert.throws(
    () => normalizeConfig({ version: 1, routing_strategy: "speedy" } as never),
    /not a valid routing strategy[\s\S]*Valid values: balanced, cheapest, fastest/,
  );
});

test("normalizeConfig: valid full config passes through unchanged", () => {
  const raw: XrouterConfig = {
    version: 1,
    default_agent: "opencode",
    default_circuit: "cv-test",
    routing_strategy: "reliable",
    input_optimizer: "llmtrim",
  };
  const { config, warnings } = normalizeConfig(raw);
  assert.deepEqual(config, raw);
  assert.deepEqual(warnings, []);
});

// ---------------------------------------------------------------------------
// readConfig hardening (project.ts)
// ---------------------------------------------------------------------------

/** Write raw text to config.json, creating the config dir if needed. */
function writeConfigFile(text: string): void {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), text);
}

/** Run `fn` with `process.exit` replaced by a throwing sentinel. */
function captureExit<T>(fn: () => T): { error: unknown; stderr: string[] } {
  const origExit = process.exit;
  const origErr = console.error;
  const stderr: string[] = [];
  const sentinel = new Error("process.exit called");
  let error: unknown;
  process.exit = (() => {
    throw sentinel;
  }) as unknown as typeof process.exit;
  console.error = (...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  };
  try {
    fn();
  } catch (err) {
    error = err;
  } finally {
    process.exit = origExit;
    console.error = origErr;
  }
  return { error, stderr };
}

test("readConfig: malformed JSON → actionable error naming the file, exit 1", () => {
  const { cleanup } = withTempConfigHome();
  try {
    writeConfigFile('{ "version": 1,');
    const { error, stderr } = captureExit(() => readConfig());
    assert.ok(error instanceof Error);
    assert.match((error as Error).message, /process\.exit called/);
    const out = stderr.join("\n");
    assert.match(out, /config\.json is not valid JSON/);
    assert.match(out, /xrouter init --force/);
  } finally {
    cleanup();
  }
});

test("readConfig: out-of-enum value → error listing valid values, exit 1", () => {
  const { cleanup } = withTempConfigHome();
  try {
    writeConfigFile(JSON.stringify({ version: 1, routing_strategy: "turbo" }));
    const { error, stderr } = captureExit(() => readConfig());
    assert.ok(error instanceof Error);
    const out = stderr.join("\n");
    assert.match(out, /routing strategy/);
    assert.match(out, /Valid values: balanced, cheapest, fastest/);
    assert.match(out, /xrouter init --force/);
  } finally {
    cleanup();
  }
});

test("readConfig: unknown key dropped with warning, known keys intact", () => {
  const { cleanup } = withTempConfigHome();
  const origErr = console.error;
  const stderr: string[] = [];
  console.error = (...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  };
  try {
    writeConfigFile(
      JSON.stringify({ version: 1, routing_strategy: "cheapest", future_key: 1 }),
    );
    const config = readConfig();
    assert.equal(config.routing_strategy, "cheapest");
    assert.equal("future_key" in config, false);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /future_key/);
  } finally {
    console.error = origErr;
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// write → read → unset round-trip (project level)
// ---------------------------------------------------------------------------

test("config round-trip: set, effective value, unset, back to default", () => {
  const { cleanup } = withXrouterConfigHome({ version: 1, routing_strategy: "fastest" });
  try {
    // set: write routing_strategy = cheapest
    let config = readConfig();
    (config as unknown as Record<string, unknown>).routing_strategy = "cheapest";
    writeConfig(config);
    assert.equal(readConfig().routing_strategy, "cheapest");

    // unset: delete the key, file no longer mentions it
    config = readConfig();
    delete (config as unknown as Record<string, unknown>).routing_strategy;
    writeConfig(config);
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Record<string, unknown>;
    assert.equal("routing_strategy" in raw, false);
  } finally {
    cleanup();
  }
});

test("config round-trip: set default_circuit, then unset returns to Auto Route", () => {
  const { cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    let config = readConfig();
    (config as unknown as Record<string, unknown>).default_circuit = "cv-test-circuit";
    writeConfig(config);
    assert.equal(readConfig().default_circuit, "cv-test-circuit");

    config = readConfig();
    delete (config as unknown as Record<string, unknown>).default_circuit;
    writeConfig(config);
    assert.equal(readConfig().default_circuit, undefined);
  } finally {
    cleanup();
  }
});
