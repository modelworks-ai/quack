/**
 * Tests for the onboarding wizard: step gating via the state.json flags,
 * config/state writes on completion, and the interactive guard.
 *
 * The wizard is model-first, agent-last: the model step uses the injected
 * picker; the agent step has no picker (opencode-only for now) and always
 * sets `opencode`.
 *
 * Uses the injected picker and catalog loader so no TTY, token, or API
 * access is needed.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { runOnboarding } from "../src/onboarding.js";
import type { Catalog } from "../src/types.js";
import { withXrouterConfigHome } from "./helpers.js";
import {
  readConfig,
  readState,
  writeConfig,
  writeState,
} from "../src/project.js";
import type { ModelCandidate } from "../src/ui/picker.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Run `fn` inside a fresh, isolated xrouter config home (XDG temp dir),
 * cleaning up afterwards regardless of outcome.
 */
async function inConfigHome(fn: () => Promise<void>): Promise<void> {
  const { cleanup } = withXrouterConfigHome();
  try {
    await fn();
  } finally {
    cleanup();
  }
}

/** Force `isWizardInteractive()` to return `tty` while `fn` runs, restoring
 * the real values afterwards.
 */
async function withTty(tty: boolean, fn: () => Promise<void>): Promise<void> {
  const props: Array<typeof process.stdin | typeof process.stdout> = [
    process.stdin,
    process.stdout,
  ];
  const saved = props.map((stream) =>
    Object.getOwnPropertyDescriptor(stream, "isTTY"),
  );
  try {
    for (const stream of props) {
      Object.defineProperty(stream, "isTTY", {
        value: tty,
        configurable: true,
      });
    }
    await fn();
  } finally {
    props.forEach((stream, i) => {
      const desc = saved[i];
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else delete (stream as { isTTY?: boolean }).isTTY;
    });
  }
}

/** A catalog with a default family (gpt-x) plus one other family circuit. */
function wizardCatalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "hash",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "gpt-x",
        name: "GPT X",
        vendor: "OpenAI",
        default: true,
        circuits: [
          {
            circuit_uid: "c-gpt-fast",
            version_uid: "cv-gpt-fast",
            version_state: "RUNNING",
            adaptor_uid: null,
            zero_data_retention: true,
            name: "gpt-fast",
            owner_username: "alice",
            description: "",
            family_id: "gpt-x",
            model_id: "gpt-x/alice/gpt-fast",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
        ],
      },
      {
        id: "deepseek-v4",
        name: "DeepSeek V4",
        vendor: "DeepSeek",
        circuits: [
          {
            circuit_uid: "c-dsk-flash",
            version_uid: "cv-dsk-flash",
            version_state: "RUNNING",
            adaptor_uid: null,
            zero_data_retention: true,
            name: "dsk-flash",
            owner_username: "carol",
            description: "",
            family_id: "deepseek-v4",
            model_id: "deepseek-v4/carol/dsk-flash",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
        ],
      },
    ],
  };
}

/** Agents as PATH detection would report them (opencode installed). */
const OPENCODE_INSTALLED = [{ name: "opencode", description: "OpenCode" }];

/** Pickers that record what was asked and return a canned answer. */
function makePickers(answers: {
  model?: (candidates: ModelCandidate[]) => ModelCandidate | null;
}) {
  const calls: { candidates?: ModelCandidate[] } = {};
  const pickers = {
    pickModel: async (candidates: ModelCandidate[]) => {
      calls.candidates = candidates;
      return answers.model ? answers.model(candidates) : null;
    },
  };
  return { pickers, calls };
}

/** A picker that must never be called (asserts gating). */
function neverPickers() {
  return {
    pickModel: async () => {
      throw new Error("pickModel must not be called");
    },
  };
}

// ---------------------------------------------------------------------------
// Interactive guard
// ---------------------------------------------------------------------------

test("runOnboarding: no-ops without a TTY", async () => {
  await inConfigHome(async () => {
    await withTty(false, async () => {
      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers: neverPickers(),
      });

      // Nothing was written: the config keeps its empty defaults (no
      // default_agent — "unpicked") and no state flags exist.
      assert.equal(readConfig().default_agent, undefined);
      assert.equal(readState().onboarded_model, undefined);
    });
  });
});

// ---------------------------------------------------------------------------
// Full run
// ---------------------------------------------------------------------------

test("runOnboarding: fresh run picks a model and sets opencode as the agent", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        model: (candidates) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      });

      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      // The model picker was consulted.
      assert.ok(calls.candidates);

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(config.default_circuit, "c-dsk-flash");

      const state = readState();
      assert.equal(state.onboarded_agent, true);
      assert.equal(state.onboarded_model, true);
    });
  });
});

test("runOnboarding: auto-route pick pins the family id, replacing a stale pin", async () => {
  await inConfigHome(async () => {
    // Simulate a stale pinned circuit from an earlier setup.
    const before = readConfig();
    before.default_circuit = "c-old";
    writeConfigFixture(before);

    await withTty(true, async () => {
      const { pickers } = makePickers({
        model: (candidates) => candidates[0], // auto-route row
      });

      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      // The wizard catalog's default family id — auto-route within
      // that family, not a stale circuit pin.
      assert.equal(config.default_circuit, "gpt-x");
      assert.equal(readState().onboarded_model, true);
    });
  });
});

test("runOnboarding: opencode is set as the agent even when not detected", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers } = makePickers({
        model: (candidates) => candidates[0],
      });

      // PATH detection finds nothing — the wizard still sets opencode
      // (with an install hint) rather than skipping the step.
      await runOnboarding({
        availableAgents: [],
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(readState().onboarded_agent, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Gating: already onboarded
// ---------------------------------------------------------------------------

test("runOnboarding: onboarded steps are skipped", async () => {
  await inConfigHome(async () => {
    const before = readConfig();
    before.default_agent = "opencode";
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);
    writeStateFixture({ onboarded_agent: true, onboarded_model: true });

    await withTty(true, async () => {
      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers: neverPickers(), // would throw if a step ran
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(config.default_circuit, "c-gpt-fast");
    });
  });
});

test("runOnboarding: force re-runs completed steps", async () => {
  await inConfigHome(async () => {
    const before = readConfig();
    before.default_agent = "opencode";
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);
    writeStateFixture({ onboarded_agent: true, onboarded_model: true });

    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        model: (candidates) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      });

      await runOnboarding({
        force: true,
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      assert.ok(calls.candidates); // model step re-ran
      const config = readConfig();
      assert.equal(config.default_agent, "opencode"); // re-set
      assert.equal(config.default_circuit, "c-dsk-flash");
    });
  });
});

test("runOnboarding: only the incomplete step runs", async () => {
  await inConfigHome(async () => {
    writeStateFixture({ onboarded_model: true }); // agent step still due
    const before = readConfig();
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);

    await withTty(true, async () => {
      const { pickers, calls } = makePickers({ model: () => null });

      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      assert.equal(calls.candidates, undefined); // model step skipped
      assert.equal(readConfig().default_agent, "opencode"); // agent step ran
      assert.equal(readConfig().default_circuit, "c-gpt-fast"); // untouched
      assert.equal(readState().onboarded_agent, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Cancels
// ---------------------------------------------------------------------------

test("runOnboarding: cancelling the model pick still runs the agent step", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers } = makePickers({ model: () => null });

      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_circuit, undefined); // untouched
      assert.equal(readState().onboarded_model, undefined);
      // The agent step is independent — it still completes.
      assert.equal(config.default_agent, "opencode");
      assert.equal(readState().onboarded_agent, true);
    });
  });
});

test("runOnboarding: null catalog skips the model step but sets the agent", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => null,
        pickers: neverPickers(), // model never asked
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(readState().onboarded_agent, true);
      assert.equal(readState().onboarded_model, undefined);
    });
  });
});

// ---------------------------------------------------------------------------
// Candidate list passed to the model picker
// ---------------------------------------------------------------------------

test("runOnboarding: model picker sees default-family Auto Route first, then circuits", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        model: (candidates) => candidates[0],
      });

      await runOnboarding({
        availableAgents: OPENCODE_INSTALLED,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const candidates = calls.candidates!;
      assert.ok(candidates.length >= 3);
      assert.equal(candidates[0].kind, "auto-route");
      assert.equal(candidates[0].familyId, "gpt-x"); // the default family
      assert.equal(candidates[0].recommended, true);
      assert.ok(candidates.some((c) => c.circuitUid === "c-gpt-fast"));
      assert.ok(candidates.some((c) => c.circuitUid === "c-dsk-flash"));
    });
  });
});

// ---------------------------------------------------------------------------
// Local fixture writers
// ---------------------------------------------------------------------------

function writeConfigFixture(config: ReturnType<typeof readConfig>): void {
  writeConfig(config);
}

function writeStateFixture(state: {
  onboarded_agent?: boolean;
  onboarded_model?: boolean;
}): void {
  // Merge into whatever readState() auto-creates so other fields survive.
  writeState({ ...readState(), ...state });
}
