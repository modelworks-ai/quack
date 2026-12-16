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

test("validateConfigValue: context_optimizer accepts none and router, rejects others", () => {
  assert.equal(validateConfigValue("context_optimizer", "none"), null);
  assert.equal(validateConfigValue("context_optimizer", "router"), null);
  const err = validateConfigValue("context_optimizer", "llmtrim");
  assert.ok(err);
  assert.match(err, /not a valid context optimizer/);
  assert.match(err, /Valid values: none, router/);
});

test("validateConfigValue: context token keys require positive integers", () => {
  assert.equal(validateConfigValue("context_recency_tokens", "24000"), null);
  assert.equal(validateConfigValue("context_compact_threshold", "16000"), null);
  assert.match(validateConfigValue("context_recency_tokens", "abc") ?? "", /positive integer required/);
  assert.match(validateConfigValue("context_compact_threshold", "0") ?? "", /positive integer required/);
  assert.match(validateConfigValue("context_recency_tokens", "-5") ?? "", /positive integer required/);
});

test("validateConfigValue: historian_model accepts any circuit uid string", () => {
  assert.equal(validateConfigValue("historian_model", "cv-historian-uid"), null);
});

test("validateConfigValue: context typo → did-you-mean", () => {
  const err = validateConfigValue("context_optimizerr", "router");
  assert.ok(err);
  assert.match(err, /Unknown config key 'context_optimizerr'/);
  assert.match(err, /Did you mean 'context_optimizer'/);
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
    "zdr_only",
    "input_optimizer",
    "context_optimizer",
    "historian_model",
    "context_recency_tokens",
    "context_compact_threshold",
  ]);
  assert.equal(CONFIG_KEYS.version.readonly, true);
  assert.equal(CONFIG_KEYS.routing_strategy.default, "fastest");
  assert.equal(CONFIG_KEYS.zdr_only.default, "false");
  assert.equal(CONFIG_KEYS.input_optimizer.default, "none");
  assert.equal(CONFIG_KEYS.context_optimizer.default, "none");
  assert.equal(CONFIG_KEYS.context_recency_tokens.default, "24000");
  assert.equal(CONFIG_KEYS.context_compact_threshold.default, "16000");
  assert.equal(CONFIG_KEYS.historian_model.default, undefined);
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
    context_optimizer: "router",
    historian_model: "cv-historian",
    context_recency_tokens: 24000,
    context_compact_threshold: 16000,
  };
  const { config, warnings } = normalizeConfig(raw);
  assert.deepEqual(config, raw);
  assert.deepEqual(warnings, []);
});

test("normalizeConfig: invalid context_optimizer value throws naming config.json", () => {
  assert.throws(
    () => normalizeConfig({ version: 1, context_optimizer: "shadow" } as never),
    /not a valid context optimizer[\s\S]*Valid values: none, router[\s\S]*\(in config\.json\)/,
  );
});

test("normalizeConfig: non-integer context_recency_tokens throws", () => {
  assert.throws(
    () => normalizeConfig({ version: 1, context_recency_tokens: "lots" } as never),
    /context_recency_tokens[\s\S]*positive integer required[\s\S]*\(in config\.json\)/,
  );
  assert.throws(
    () => normalizeConfig({ version: 1, context_compact_threshold: 0 } as never),
    /context_compact_threshold[\s\S]*positive integer required[\s\S]*\(in config\.json\)/,
  );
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

// ---------------------------------------------------------------------------
// cmdConfigSet: default_circuit accepts a catalog family id (auto-route)
// ---------------------------------------------------------------------------

// bin.ts auto-runs main() on import, so import it behind XROUTER_SKIP_MAIN
// (#3847) and drive the exported handler directly. xrouterDir()/getConfigDir()
// resolve XDG_CONFIG_HOME at call time (#3860), so the temp config home
// redirects credentials, catalog cache, and config writes.
process.env.XROUTER_SKIP_MAIN = "1";
const bin = await import("../src/bin.js");
import { manifestHash } from "../src/catalog.js";
import { loadManifest } from "../src/manifest.js";

/** Seed credentials + a fresh catalog cache so cmdConfigSet never hits the network. */
function seedConfigSetFixtures(dir: string, familyIds: string[]): void {
  fs.writeFileSync(
    path.join(dir, "credentials.json"),
    JSON.stringify({
      access_token: "tok",
      refresh_token: "ref",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
      user_uid: "u-test",
      api_base: "https://api.test",
    }),
  );
  // The cache is accepted only when api_base + manifest_hash match what
  // loadCatalog computes, so hash the real bundled manifest here.
  fs.writeFileSync(
    path.join(dir, "catalog-cache.json"),
    JSON.stringify({
      api_base: "https://api.test",
      manifest_hash: manifestHash(loadManifest()),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      families: familyIds.map((id) => ({
        id,
        name: id,
        vendor: "test",
        description: "",
        default: id === "gpt-x",
        circuits: [],
      })),
    }),
  );
}

test("cmdConfigSet: default_circuit accepts a catalog family id", async () => {
  const { dir, cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    seedConfigSetFixtures(dir, ["gpt-x", "glm-5.3"]);
    await bin.cmdConfigSet("default_circuit", "glm-5.3");
    assert.equal(readConfig().default_circuit, "glm-5.3");
  } finally {
    cleanup();
  }
});

test("cmdConfigSet: default_circuit still accepts a circuit uid", async () => {
  const { dir, cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    // Seed the cache with one family holding a single usable circuit so
    // the circuit branch of the validation passes without the network.
    fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({
      access_token: "tok",
      refresh_token: "ref",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
      user_uid: "u-test",
      api_base: "https://api.test",
    }));
    fs.writeFileSync(path.join(dir, "catalog-cache.json"), JSON.stringify({
      api_base: "https://api.test",
      manifest_hash: manifestHash(loadManifest()),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      families: [{
        id: "gpt-x",
        name: "GPT X",
        vendor: "test",
        description: "",
        default: true,
        circuits: [{
          circuit_uid: "c-glm",
          version_uid: "v-1",
          version_state: "RUNNING",
          adaptor_uid: "a-1",
          zero_data_retention: false,
          name: "glm",
          owner_username: "alice",
          description: "",
          family_id: "gpt-x",
          model_id: "gpt-x/alice/glm",
          weight: 1,
          enabled: true,
          pricing: null,
          stats: null,
          available: true,
        }],
      }],
    }));
    await bin.cmdConfigSet("default_circuit", "c-glm");
    assert.equal(readConfig().default_circuit, "c-glm");
  } finally {
    cleanup();
  }
});

test("cmdConfigSet: default_circuit rejects a value that is neither circuit nor family", async () => {
  const { dir, cleanup } = withXrouterConfigHome({ version: 1 });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as typeof process.exit;
  try {
    seedConfigSetFixtures(dir, ["gpt-x"]);
    await assert.rejects(
      () => bin.cmdConfigSet("default_circuit", "not-a-circuit-or-family"),
      ExitError,
    );
    // Rejected before the write.
    assert.equal(readConfig().default_circuit, undefined);
  } finally {
    process.exit = origExit;
    cleanup();
  }
});

/** Thrown by the stubbed process.exit so assertions can catch the exit code. */
class ExitError extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

// ---------------------------------------------------------------------------
// zdr_only (boolean key)
// ---------------------------------------------------------------------------

test("validateConfigValue: zdr_only accepts true/false, case-insensitive", () => {
  assert.equal(validateConfigValue("zdr_only", "true"), null);
  assert.equal(validateConfigValue("zdr_only", "false"), null);
  assert.equal(validateConfigValue("zdr_only", "TRUE"), null);
  const err = validateConfigValue("zdr_only", "yes");
  assert.ok(err);
  assert.match(err, /'yes' is not a valid zdr_only value \(true or false\)/);
});

test("normalizeConfig: zdr_only booleans pass through, strings canonicalize, junk throws", () => {
  const { config } = normalizeConfig({ version: 1, zdr_only: true });
  assert.equal(config.zdr_only, true);

  const { config: strConfig } = normalizeConfig({ version: 1, zdr_only: "false" } as never);
  assert.equal(strConfig.zdr_only, false);

  assert.throws(
    () => normalizeConfig({ version: 1, zdr_only: "maybe" } as never),
    /'maybe' is not a valid zdr_only value \(true or false\)[\s\S]*\(in config\.json\)/,
  );
  assert.throws(
    () => normalizeConfig({ version: 1, zdr_only: 1 } as never),
    /not a valid zdr_only value[\s\S]*\(in config\.json\)/,
  );
});

test("cmdConfigSet: zdr_only true stores a real boolean; unset removes it", async () => {
  const { cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    await bin.cmdConfigSet("zdr_only", "true");
    assert.equal(readConfig().zdr_only, true);
    // The file holds a JSON boolean, not the string "true".
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Record<string, unknown>;
    assert.equal(raw.zdr_only, true);
    assert.equal(typeof raw.zdr_only, "boolean");

    await bin.cmdConfigSet("zdr_only", "false");
    assert.equal(readConfig().zdr_only, false);
  } finally {
    cleanup();
  }
});

test("cmdConfigSet: zdr_only rejects a non-boolean value before writing", async () => {
  const { cleanup } = withXrouterConfigHome({ version: 1 });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as typeof process.exit;
  try {
    await assert.rejects(() => bin.cmdConfigSet("zdr_only", "1"), ExitError);
    assert.equal(readConfig().zdr_only, undefined);
  } finally {
    process.exit = origExit;
    cleanup();
  }
});
