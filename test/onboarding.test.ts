/**
 * Tests for the onboarding wizard: step gating via the state.json flags,
 * config/state writes on completion, and the interactive guard.
 *
 * Uses the injected pickers and catalog loader so no TTY, token, or API
 * access is needed.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { runOnboarding } from "../src/onboarding.js";
import type { Catalog } from "../src/types.js";
import { withQuackConfigHome } from "./helpers.js";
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

/** The wizard's notion of an agent for the picker. */
interface AgentOption {
  name: string;
  description: string;
}

/** Two installed agents, as PATH detection would report them. */
const TWO_AGENTS: AgentOption[] = [
  { name: "opencode", description: "OpenCode in the terminal" },
  { name: "opencode-desktop", description: "OpenCode on the desktop" },
];

/**
 * Run `fn` inside a fresh, isolated quack config home (XDG temp dir),
 * cleaning up afterwards regardless of outcome.
 */
async function inConfigHome(fn: () => Promise<void>): Promise<void> {
  const { cleanup } = withQuackConfigHome();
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

/** Pickers that record what was asked and return canned answers. */
function makePickers(answers: {
  agent?: string | null;
  model?: (candidates: ModelCandidate[]) => ModelCandidate | null;
}) {
  const calls: { agents?: AgentOption[]; candidates?: ModelCandidate[] } = {};
  const pickers = {
    pickAgent: async (agents: AgentOption[]) => {
      calls.agents = agents;
      return answers.agent ?? null;
    },
    pickModel: async (candidates: ModelCandidate[]) => {
      calls.candidates = candidates;
      return answers.model ? answers.model(candidates) : null;
    },
  };
  return { pickers, calls };
}

/** A picker pair that must never be called (asserts gating). */
function neverPickers() {
  return {
    pickAgent: async () => {
      throw new Error("pickAgent must not be called");
    },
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
        availableAgents: TWO_AGENTS,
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

test("runOnboarding: fresh run prompts for both and saves", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        agent: "opencode-desktop",
        model: (candidates) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      });

      await runOnboarding({
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      // Both pickers were consulted.
      assert.ok(calls.agents);
      assert.ok(calls.candidates);

      const config = readConfig();
      assert.equal(config.default_agent, "opencode-desktop");
      assert.equal(config.default_circuit, "c-dsk-flash");

      const state = readState();
      assert.equal(state.onboarded_agent, true);
      assert.equal(state.onboarded_model, true);
    });
  });
});

test("runOnboarding: auto-route pick clears default_circuit but still marks onboarded", async () => {
  await inConfigHome(async () => {
    // Simulate a stale pinned circuit from an earlier setup.
    const before = readConfig();
    before.default_circuit = "c-old";
    writeConfigFixture(before);

    await withTty(true, async () => {
      const { pickers } = makePickers({
        agent: "opencode",
        model: (candidates) => candidates[0], // auto-route row
      });

      await runOnboarding({
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(config.default_circuit, undefined); // cleared, not stale
      assert.equal(readState().onboarded_model, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Gating: already onboarded
// ---------------------------------------------------------------------------

test("runOnboarding: onboarded steps are skipped", async () => {
  await inConfigHome(async () => {
    const before = readConfig();
    before.default_agent = "opencode-desktop";
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);
    writeStateFixture({ onboarded_agent: true, onboarded_model: true });

    await withTty(true, async () => {
      await runOnboarding({
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers: neverPickers(), // would throw if a step ran
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode-desktop");
      assert.equal(config.default_circuit, "c-gpt-fast");
    });
  });
});

test("runOnboarding: force re-prompts completed steps", async () => {
  await inConfigHome(async () => {
    const before = readConfig();
    before.default_agent = "opencode";
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);
    writeStateFixture({ onboarded_agent: true, onboarded_model: true });

    await withTty(true, async () => {
      const { pickers } = makePickers({
        agent: "opencode-desktop",
        model: (candidates) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      });

      await runOnboarding({
        force: true,
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode-desktop");
      assert.equal(config.default_circuit, "c-dsk-flash");
    });
  });
});

test("runOnboarding: only the incomplete step runs", async () => {
  await inConfigHome(async () => {
    writeStateFixture({ onboarded_agent: true }); // model step still due
    const before = readConfig();
    before.default_agent = "opencode-desktop";
    writeConfigFixture(before);

    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        agent: "opencode",
        model: (candidates) => candidates[0],
      });

      await runOnboarding({
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      assert.equal(calls.agents, undefined); // agent step skipped
      assert.ok(calls.candidates); // model step ran
      assert.equal(readConfig().default_agent, "opencode-desktop"); // untouched
      assert.equal(readState().onboarded_model, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Cancels
// ---------------------------------------------------------------------------

test("runOnboarding: cancelling the agent pick keeps defaults untouched", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({ agent: null, model: () => null });

      await runOnboarding({ availableAgents: TWO_AGENTS, pickers });

      assert.equal(readConfig().default_agent, undefined); // untouched
      assert.equal(readState().onboarded_agent, undefined);
      assert.equal(calls.candidates, undefined); // model step not reached
    });
  });
});

test("runOnboarding: cancelling the model pick keeps default_circuit untouched", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers } = makePickers({ agent: "opencode", model: () => null });

      await runOnboarding({
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode"); // agent was saved
      assert.equal(config.default_circuit, undefined); // untouched
      assert.equal(readState().onboarded_agent, true);
      assert.equal(readState().onboarded_model, undefined);
    });
  });
});

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

test("runOnboarding: skipAgent/skipModel do nothing", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      await runOnboarding({
        skipAgent: true,
        skipModel: true,
        availableAgents: TWO_AGENTS,
        loadCatalog: async () => wizardCatalog(),
        pickers: neverPickers(),
      });

      assert.equal(readConfig().default_agent, undefined); // untouched
      assert.equal(readState().onboarded_agent, undefined);
    });
  });
});

test("runOnboarding: null catalog skips the model step gracefully", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      await runOnboarding({
        availableAgents: [{ name: "opencode", description: "" }], // 1 agent: auto-picked
        loadCatalog: async () => null,
        pickers: neverPickers(), // model never asked; agent auto-picked
      });

      assert.equal(readConfig().default_agent, "opencode");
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
        agent: "opencode",
        model: (candidates) => candidates[0],
      });

      await runOnboarding({
        availableAgents: TWO_AGENTS,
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
