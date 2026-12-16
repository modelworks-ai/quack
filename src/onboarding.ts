/**
 * First-run onboarding wizard: after `xrouter init` logs the user in, they
 * pick a default model and get the default agent set, saved into the
 * global config.
 *
 * Order of steps: model first, agent last. The agent step is opencode-only
 * for now — no picker, the default is set directly (with an install hint
 * when opencode isn't detected on the machine).
 *
 * The model step needs a TTY; in non-interactive shells the wizard is
 * skipped entirely and xrouter behaves exactly as before.
 *
 * @module
 */

import { listAvailableAgents } from "./agents/registry.js";
import {
  buildModelCandidates,
  fuzzySelect,
  type ModelCandidate,
} from "./ui/picker.js";
import { log } from "./log.js";
import { loadCatalog } from "./catalog.js";
import type { Catalog } from "./types.js";
import { withSpinner } from "./spinner.js";
import { printStepDone } from "./ui/banner.js";
import { getValidAccessToken, loadCredentials, getApiBase } from "./auth.js";
import { readConfig, readState, writeConfig, writeState } from "./project.js";

/** Injectable model picker — tests pass a fake; prod uses fuzzySelect. */
export interface OnboardingPickers {
  pickModel?(
    candidates: ModelCandidate[],
    initialQuery?: string,
  ): Promise<ModelCandidate | null>;
}

export interface OnboardingOptions {
  /** Force the wizard to run even if defaults are already set. */
  force?: boolean;
  /** Fake model picker for tests. */
  pickers?: OnboardingPickers;
  /** Catalog loader override for tests (skips token + API access). */
  loadCatalog?: () => Promise<Catalog | null>;
  /** Available-agents override for tests (skips PATH detection). */
  availableAgents?: Array<{ name: string; description: string }>;
}

/**
 * True when the terminal can run the interactive wizard.
 * Separate from `isInteractive()` in the registry, which some agents
 * monkey-patch in tests.
 */
function isWizardInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

/**
 * The default-model step of the wizard. Returns the picked candidate
 * (or null when skipped/cancelled).
 */
async function modelStep(
  pickers: OnboardingPickers,
  catalogLoader?: () => Promise<Catalog | null>,
): Promise<ModelCandidate | null> {
  const catalog = catalogLoader
    ? await catalogLoader()
    : await loadWizardCatalog();
  if (!catalog) return null;
  const candidates = buildModelCandidates(catalog);
  if (candidates.length === 0) {
    log.warn("No available models in the catalog.");
    return null;
  }
  const pick = pickers.pickModel ?? defaultPickModel;
  return pick(candidates);
}

async function defaultPickModel(
  candidates: ModelCandidate[],
  initialQuery?: string,
): Promise<ModelCandidate | null> {
  return fuzzySelect(candidates, {
    title: "Pick your default model",
    initialQuery,
  });
}

/** Load the catalog with the stored token; null when not logged in. */
async function loadWizardCatalog(): Promise<Catalog | null> {
  const creds = loadCredentials();
  if (!creds) return null;
  const token = await getValidAccessToken();
  if (!token) return null;
  const apiBase = getApiBase(creds);
  return withSpinner("Fetching model catalog…", () =>
    loadCatalog({ apiBase, token }),
  );
}

/**
 * The agent step of the wizard. Only opencode is supported for now, so
 * there is no picker: the default is set directly. Warns (but still sets
 * it) when opencode isn't detected on this machine.
 */
function agentStep(
  availableOverride?: Array<{ name: string; description: string }>,
): string {
  const available =
    availableOverride ??
    listAvailableAgents().map((a) => ({ name: a.name, description: a.description }));
  const installed = available.some((a) => a.name === "opencode");
  if (!installed) {
    log.warn(
      "opencode isn't detected on this machine.\n" +
        "Install it from https://opencode.ai — xrouter will launch it as your default agent.",
    );
  }
  return "opencode";
}

/** Describe a picked candidate for the step line (no UID noise). */
function describePick(candidate: ModelCandidate): string {
  return candidate.kind === "auto-route"
    ? `${candidate.familyName} (Auto Route)`
    : candidate.label;
}

/**
 * Run the onboarding wizard: default model first, then the default agent.
 * Steps whose state flags are already set are skipped unless `force` is
 * true. Saves picks into the global `config.json` and prints what was
 * chosen.
 */
export async function runOnboarding(
  opts: OnboardingOptions = {},
): Promise<void> {
  if (!isWizardInteractive()) return;
  const pickers = opts.pickers ?? {};

  const config = readConfig();
  const state = readState();

  // --- model step ---
  if (opts.force || !state.onboarded_model) {
    const picked = await modelStep(pickers, opts.loadCatalog);
    if (picked) {
      if (picked.kind === "auto-route") {
        // Pin the family id: the router picks among that family's
        // circuits (auto-route with failover).
        config.default_circuit = picked.familyId;
      } else if (picked.circuitUid) {
        config.default_circuit = picked.circuitUid;
      }
      state.onboarded_model = true;
      printStepDone(`Pick a default model — ${describePick(picked)}`);
    }
  } else {
    printStepDone(
      "Pick a default model",
      `already set: ${config.default_circuit ?? "Auto Route"}`,
    );
  }

  // --- agent step (final) ---
  if (opts.force || !state.onboarded_agent) {
    const agent = agentStep(opts.availableAgents);
    config.default_agent = agent;
    state.onboarded_agent = true;
    printStepDone(`Set the default agent — ${agent}`);
  } else {
    printStepDone(
      "Set the default agent",
      `already set: ${config.default_agent ?? "opencode"}`,
    );
  }

  writeConfig(config);
  writeState(state);
}
