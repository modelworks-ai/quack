/**
 * First-run onboarding: pick a default agent and a default model after
 * `quack init` / login, saved into the global config.
 *
 * Every interactive step needs a TTY; in non-interactive shells the
 * wizard is skipped entirely and quack behaves exactly as before.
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
import type { Catalog, QuackConfig } from "./types.js";
import { withSpinner } from "./spinner.js";
import { getValidAccessToken, loadCredentials, getApiBase } from "./auth.js";
import { readConfig, readState, writeConfig, writeState } from "./project.js";

const GREEN = "\x1b[32m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/** Injectable interactive steps — tests pass fakes; prod uses the pickers. */
export interface OnboardingPickers {
  pickAgent?(available: Array<{ name: string; description: string }>): Promise<
    string | null
  >;
  pickModel?(
    candidates: ModelCandidate[],
    initialQuery?: string,
  ): Promise<ModelCandidate | null>;
}

export interface OnboardingOptions {
  /** Force the wizard to run even if defaults are already set. */
  force?: boolean;
  /** Skip the agent step (used by `quack agent set` with no argument). */
  skipAgent?: boolean;
  /** Skip the model step (no token / catalog unavailable). */
  skipModel?: boolean;
  /** Fake pickers for tests. */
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

/** The default agent step of the wizard. Returns the picked name or null. */
async function agentStep(
  pickers: OnboardingPickers,
  availableOverride?: Array<{ name: string; description: string }>,
): Promise<string | null> {
  const available =
    availableOverride ??
    listAvailableAgents().map((a) => ({ name: a.name, description: a.description }));
  if (available.length === 0) {
    log.warn(
      "No agents detected on this machine.\n" +
        "Install one (e.g. https://opencode.ai) and run `quack setup`.",
    );
    return null;
  }
  if (available.length === 1) return available[0].name;

  const pick = pickers.pickAgent ?? defaultPickAgent;
  return pick(available);
}

async function defaultPickAgent(
  available: Array<{ name: string; description: string }>,
): Promise<string | null> {
  const { numberedSelect } = await import("./ui/picker.js");
  const idx = await numberedSelect(
    available.map((a) => ({ label: a.name, detail: a.description })),
    { title: "Pick your default agent" },
  );
  return idx === null ? null : available[idx].name;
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

/** Describe a picked candidate for the success message. */
function describePick(candidate: ModelCandidate): string {
  return candidate.kind === "auto-route"
    ? `${candidate.familyName} (Auto Route)`
    : `${candidate.label} (${candidate.circuitUid})`;
}

/**
 * Run the onboarding wizard. Steps whose defaults are already set are
 * skipped unless `force` is true; each step can be skipped explicitly.
 * Saves picks into the global `config.json` and prints what was chosen.
 */
export async function runOnboarding(
  opts: OnboardingOptions = {},
): Promise<void> {
  if (!isWizardInteractive()) return;
  const pickers = opts.pickers ?? {};

  const config = readConfig();
  const state = readState();

  // --- agent step ---
  if (!opts.skipAgent) {
    const agent =
      opts.force || !state.onboarded_agent
        ? await agentStep(pickers, opts.availableAgents)
        : null; // already picked
    if (agent) {
      config.default_agent = agent;
      state.onboarded_agent = true;
      log.success(`Default agent: ${GREEN}${agent}${RESET}`);
    }
  }

  // --- model step ---
  if (!opts.skipModel) {
    const picked =
      opts.force || !state.onboarded_model
        ? await modelStep(pickers, opts.loadCatalog)
        : null; // already picked (Auto Route leaves default_circuit unset)
    if (picked) {
      if (picked.kind === "auto-route") {
        delete config.default_circuit;
      } else if (picked.circuitUid) {
        config.default_circuit = picked.circuitUid;
      }
      state.onboarded_model = true;
      log.success(
        `Default model: ${GREEN}${describePick(picked)}${RESET}\n` +
          `${" ".repeat(4)}${DIM}change any time with \`quack models set <query>\`${RESET}`,
      );
    }
  }

  writeConfig(config);
  writeState(state);
}
