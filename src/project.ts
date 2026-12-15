/**
 * Global xrouter config home management: init, config/state read/write.
 *
 * xrouter keeps everything in a single global config home — the same
 * XDG-aware directory as the credentials (`~/.config/xrouter/` by
 * default, `XDG_CONFIG_HOME` to relocate). Nothing is written to the
 * current working directory.
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

import { getConfigDir } from "./auth.js";
import { normalizeConfig } from "./config_keys.js";
import type { XrouterConfig, XrouterState } from "./types.js";

/** Path to the global xrouter config home (same dir as credentials). */
export function xrouterDir(): string {
  return getConfigDir();
}

/** Path to `config.json` in the xrouter config home. */
export function configPath(): string {
  return path.join(xrouterDir(), "config.json");
}

/** Path to `state.json` in the xrouter config home. */
export function statePath(): string {
  return path.join(xrouterDir(), "state.json");
}

/** Empty config template. */
function emptyConfig(): XrouterConfig {
  return {
    version: 1,
    // Omitted means "unpicked" — the onboarding wizard sets it, and
    // `resolveAgent` falls back to the single installed agent (or prompts).
    routing_strategy: "fastest",
    input_optimizer: "none",
  };
}

/** Empty state template. */
function emptyState(): XrouterState {
  return {};
}

/** Write the default `config.json` if it doesn't exist yet. */
function ensureConfigFile(): void {
  if (!fs.existsSync(configPath())) {
    fs.writeFileSync(configPath(), JSON.stringify(emptyConfig(), null, 2) + "\n");
  }
}

/** Write an empty `state.json` if it doesn't exist yet. */
function ensureStateFile(): void {
  if (!fs.existsSync(statePath())) {
    fs.writeFileSync(statePath(), JSON.stringify(emptyState(), null, 2) + "\n");
  }
}

/**
 * `xrouter init` — create the xrouter config home with default config,
 * state, and `runs/`. Idempotent: prints a note and exits if the config
 * already exists, unless `force` is `true` (which resets config/state
 * but leaves `runs/` alone).
 */
export function initProject(force = false): void {
  const dir = xrouterDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });

  if (fs.existsSync(configPath()) && !force) {
    console.log(`Using existing xrouter config at ${dir}`);
    return;
  }

  fs.writeFileSync(configPath(), JSON.stringify(emptyConfig(), null, 2) + "\n");
  fs.writeFileSync(statePath(), JSON.stringify(emptyState(), null, 2) + "\n");

  console.log(`Initialized xrouter config in ${dir}`);
}

/**
 * Ensure the xrouter config home exists for launch, auto-initializing
 * when needed. Returns the config.
 */
export function ensureProject(): XrouterConfig {
  fs.mkdirSync(xrouterDir(), { recursive: true });
  ensureConfigFile();
  ensureStateFile();
  return readConfig();
}

// ---------------------------------------------------------------------------
// Config read/write (`config.json` in the xrouter config home)
// ---------------------------------------------------------------------------

/**
 * Read the config, returning defaults if `config.json` doesn't exist.
 *
 * The file is user-editable, so the read path hardens it: malformed
 * JSON exits with an actionable error (naming the file and the reset
 * command) instead of a raw stack trace, unknown keys are dropped
 * with a stderr warning + did-you-mean, and out-of-enum values for
 * the schema-local keys are a hard error listing the valid values.
 *
 * Legacy `circuits` arrays (from the removed `xrouter circuit add` flow) are
 * dropped — the bundled manifest is now the source of truth.
 */
export function readConfig(): XrouterConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath(), "utf8");
  } catch {
    return emptyConfig();
  }

  let parsed: XrouterConfig & { circuits?: unknown };
  try {
    parsed = JSON.parse(raw) as XrouterConfig & { circuits?: unknown };
  } catch (err) {
    console.error(
      `${configPath()} is not valid JSON (${(err as Error).message}).`,
    );
    console.error(
      "Fix the file, or reset to defaults with `xrouter init --force`.",
    );
    process.exit(1);
  }
  if ("circuits" in parsed) {
    delete parsed.circuits;
  }

  let config: XrouterConfig;
  try {
    const normalized = normalizeConfig(parsed);
    config = normalized.config;
    for (const warning of normalized.warnings) {
      console.error(`warning: ${warning}`);
    }
  } catch (err) {
    console.error(`${configPath()}: ${(err as Error).message}`);
    console.error(
      "Fix the file, or reset to defaults with `xrouter init --force`.",
    );
    process.exit(1);
  }
  return config;
}

/** Write the config. */
export function writeConfig(config: XrouterConfig): void {
  fs.mkdirSync(xrouterDir(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// State read/write (`state.json` in the xrouter config home)
// ---------------------------------------------------------------------------

/** Read the state, returning an empty state if missing. */
export function readState(): XrouterState {
  try {
    const raw = fs.readFileSync(statePath(), "utf8");
    return JSON.parse(raw) as XrouterState;
  } catch {
    return emptyState();
  }
}

/** Write the state. */
export function writeState(state: XrouterState): void {
  fs.mkdirSync(xrouterDir(), { recursive: true });
  fs.writeFileSync(statePath(), JSON.stringify(state, null, 2) + "\n");
}
