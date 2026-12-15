/**
 * Global quack config home management: init, config/state read/write.
 *
 * quack keeps everything in a single global config home — the same
 * XDG-aware directory as the credentials (`~/.config/quack/` by
 * default, `QUACK_CONFIG_DIR` to override). Nothing is written to the
 * current working directory.
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

import { getConfigDir } from "./auth.js";
import type { QuackConfig, QuackState } from "./types.js";

/** Path to the global quack config home (same dir as credentials). */
export function quackDir(): string {
  return getConfigDir();
}

/** Path to `config.json` in the quack config home. */
export function configPath(): string {
  return path.join(quackDir(), "config.json");
}

/** Path to `state.json` in the quack config home. */
export function statePath(): string {
  return path.join(quackDir(), "state.json");
}

/** Empty config template. */
function emptyConfig(): QuackConfig {
  return {
    version: 1,
    // Omitted means "unpicked" — the onboarding wizard sets it, and
    // `resolveAgent` falls back to the single installed agent (or prompts).
    routing_strategy: "fastest",
    input_optimizer: "none",
  };
}

/** Empty state template. */
function emptyState(): QuackState {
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
 * `quack init` — create the quack config home with default config,
 * state, and `runs/`. Idempotent: prints a note and exits if the config
 * already exists, unless `force` is `true` (which resets config/state
 * but leaves `runs/` alone).
 */
export function initProject(force = false): void {
  const dir = quackDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });

  if (fs.existsSync(configPath()) && !force) {
    console.log(`quack is already initialized at ${dir}`);
    console.log("Run `quack init --force` to reset config and state.");
    return;
  }

  fs.writeFileSync(configPath(), JSON.stringify(emptyConfig(), null, 2) + "\n");
  fs.writeFileSync(statePath(), JSON.stringify(emptyState(), null, 2) + "\n");

  console.log(`Initialized quack config in ${dir}`);
}

/**
 * Ensure the quack config home exists for launch, auto-initializing
 * when needed. Returns the config.
 */
export function ensureProject(): QuackConfig {
  fs.mkdirSync(quackDir(), { recursive: true });
  ensureConfigFile();
  ensureStateFile();
  return readConfig();
}

// ---------------------------------------------------------------------------
// Config read/write (`config.json` in the quack config home)
// ---------------------------------------------------------------------------

/**
 * Read the config, returning defaults if `config.json` doesn't exist.
 *
 * Legacy `circuits` arrays (from the removed `quack circuit add` flow) are
 * dropped — the bundled manifest is now the source of truth.
 */
export function readConfig(): QuackConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath(), "utf8");
  } catch {
    return emptyConfig();
  }
  const parsed = JSON.parse(raw) as QuackConfig & { circuits?: unknown };
  if ("circuits" in parsed) {
    delete parsed.circuits;
  }
  return parsed;
}

/** Write the config. */
export function writeConfig(config: QuackConfig): void {
  fs.mkdirSync(quackDir(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// State read/write (`state.json` in the quack config home)
// ---------------------------------------------------------------------------

/** Read the state, returning an empty state if missing. */
export function readState(): QuackState {
  try {
    const raw = fs.readFileSync(statePath(), "utf8");
    return JSON.parse(raw) as QuackState;
  } catch {
    return emptyState();
  }
}

/** Write the state. */
export function writeState(state: QuackState): void {
  fs.mkdirSync(quackDir(), { recursive: true });
  fs.writeFileSync(statePath(), JSON.stringify(state, null, 2) + "\n");
}
