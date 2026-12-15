/**
 * Tests for project.ts: global config home init, config/state read/write.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  configPath,
  ensureProject,
  initProject,
  xrouterDir,
  readConfig,
  readState,
  statePath,
  writeConfig,
  writeState,
} from "../src/project.js";
import { withXrouterConfigHome, withTempConfigHome } from "./helpers.js";

// ---------------------------------------------------------------------------
// initProject
// ---------------------------------------------------------------------------

test("initProject: creates config, state, and runs/ in the config home", () => {
  const { dir, cleanup } = withTempConfigHome();
  try {
    initProject();
    assert.equal(xrouterDir(), path.join(dir, "xrouter"));
    assert.ok(fs.existsSync(configPath()));
    assert.ok(fs.existsSync(statePath()));
    assert.ok(fs.existsSync(path.join(xrouterDir(), "runs")));
  } finally {
    cleanup();
  }
});

test("initProject: config has version and routing defaults, no circuits", () => {
  const { cleanup } = withTempConfigHome();
  try {
    initProject();
    const config = readConfig();
    assert.equal(config.version, 1);
    // default_agent is omitted until picked (onboarding wizard or agent set).
    assert.equal(config.default_agent, undefined);
    assert.equal(config.routing_strategy, "fastest");
    assert.equal(config.input_optimizer, "none");
    assert.equal(config.default_circuit, undefined);
    assert.equal("circuits" in config, false);
  } finally {
    cleanup();
  }
});

test("initProject: empty state", () => {
  const { cleanup } = withTempConfigHome();
  try {
    initProject();
    assert.deepEqual(readState(), {});
  } finally {
    cleanup();
  }
});

test("initProject: idempotent — second init keeps existing config", () => {
  const { cleanup } = withTempConfigHome();
  try {
    initProject();
    const config = readConfig();
    config.default_circuit = "c-test";
    writeConfig(config);
    initProject();
    assert.equal(readConfig().default_circuit, "c-test");
  } finally {
    cleanup();
  }
});

test("initProject: force resets config and state to defaults", () => {
  const { cleanup } = withTempConfigHome();
  try {
    initProject();
    const config = readConfig();
    config.default_circuit = "c-test";
    writeConfig(config);
    writeState({ last_agent: "opencode" });
    initProject(true);
    assert.equal(readConfig().default_circuit, undefined);
    assert.deepEqual(readState(), {});
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// ensureProject
// ---------------------------------------------------------------------------

test("ensureProject: auto-creates config and state with defaults", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const config = ensureProject();
    assert.equal(config.version, 1);
    // default_agent is omitted until picked (onboarding wizard or agent set).
    assert.equal(config.default_agent, undefined);
    assert.ok(fs.existsSync(configPath()));
    assert.ok(fs.existsSync(statePath()));
  } finally {
    cleanup();
  }
});

test("ensureProject: keeps an existing config", () => {
  const { cleanup } = withXrouterConfigHome({
    version: 1,
    default_agent: "opencode-desktop",
  });
  try {
    const config = ensureProject();
    assert.equal(config.default_agent, "opencode-desktop");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// readConfig / readState (missing files)
// ---------------------------------------------------------------------------

test("readConfig: returns defaults when config.json is missing", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const config = readConfig();
    assert.equal(config.version, 1);
    // default_agent is omitted until picked — readConfig keeps it unset.
    assert.equal(config.default_agent, undefined);
  } finally {
    cleanup();
  }
});

test("readConfig: drops legacy circuits arrays", () => {
  const { cleanup } = withXrouterConfigHome({
    version: 1,
    default_agent: "opencode",
    routing_strategy: "fastest",
    input_optimizer: "none",
    circuits: [{ circuit_uid: "c-old" }],
  });
  try {
    assert.equal("circuits" in readConfig(), false);
  } finally {
    cleanup();
  }
});

test("readState: returns empty state when state.json is missing", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.deepEqual(readState(), {});
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Config / state writes
// ---------------------------------------------------------------------------

test("writeConfig: persists default_circuit", () => {
  const { cleanup } = withTempConfigHome();
  try {
    initProject();
    const config = readConfig();
    config.default_circuit = "c-test";
    writeConfig(config);
    assert.equal(readConfig().default_circuit, "c-test");
  } finally {
    cleanup();
  }
});

test("writeState: persists last_agent", () => {
  const { cleanup } = withTempConfigHome();
  try {
    initProject();
    writeState({ last_agent: "opencode" });
    assert.deepEqual(readState(), { last_agent: "opencode" });
  } finally {
    cleanup();
  }
});

test("writeConfig: creates the config home if missing", () => {
  const { cleanup } = withTempConfigHome();
  try {
    writeConfig({ version: 1, default_agent: "opencode" });
    assert.equal(readConfig().default_agent, "opencode");
  } finally {
    cleanup();
  }
});
