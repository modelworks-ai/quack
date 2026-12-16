/**
 * End-to-end tests for the router context optimizer (context/index.ts):
 * createContextOptimizer driven across turns with a mocked bridge —
 * historian trigger → frozen compartment → spliced wire body → cache
 * bust accounting — plus the magic-context passthrough (sticky across
 * optimizer restarts), fail-open on a broken store, and close().
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { withTempConfigHome } from "./helpers.js";
import { createContextOptimizer } from "../src/context/index.js";
import { readIndex, readStats } from "../src/context/store.js";
import type { HistorianTarget } from "../src/context/types.js";

const API_BASE = "https://bridge.example";

const TARGET: HistorianTarget = {
  circuit_uid: "cv-historian",
  version_uid: "cv-historian-v1",
  adaptor_uid: "ad-hist",
  model_id: "hist-model",
};

/** A ~100-approx-token message body text. */
const CHUNK = "x".repeat(400);

/** Build the n-th turn's body: a stable head plus user/assistant pairs. */
function turnBody(turns: number): Buffer {
  const messages: unknown[] = [
    { role: "user", content: `seed ask ${CHUNK}` },
    { role: "assistant", content: `seed answer ${CHUNK}` },
  ];
  for (let i = 2; i <= turns; i += 1) {
    messages.push({ role: "user", content: `ask ${i} ${CHUNK}` });
    messages.push({ role: "assistant", content: `answer ${i} ${CHUNK}` });
  }
  return Buffer.from(JSON.stringify({ model: "m", messages }));
}

/** Mock the bridge with a historian answer covering `from`-`to`. */
function mockHistorianBridge(from: number, to: number): { cleanup: () => void } {
  const content =
    `<compartments><compartment>` +
    `<range>${from}-${to}</range><episode_type>work</episode_type>` +
    `<importance>60</importance>` +
    `<p1>full detail for ${from}-${to}</p1>` +
    `<p2>medium for ${from}-${to}</p2>` +
    `<p3>brief for ${from}-${to}</p3>` +
    `<p4>one line for ${from}-${to}</p4>` +
    `</compartment></compartments>`;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 42, completion_tokens: 24 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return {
    cleanup: () => {
      globalThis.fetch = original;
    },
  };
}

/** Poll until `cond` is true (the historian persists asynchronously). */
async function waitFor(cond: () => boolean, tries = 100): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(cond(), "condition never became true");
}

/** The optimizer's config home: `xrouterDir()` = <XDG>/xrouter. */
function xrouterHome(dir: string): string {
  return path.join(dir, "xrouter");
}

function sessionsOf(configHome: string) {
  return readIndex(configHome);
}

// ---------------------------------------------------------------------------
// The full flow: append → historian freeze → spliced wire → cache bust
// ---------------------------------------------------------------------------

test("e2e: append turns, historian freezes, the next turn serves the spliced wire body", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const configHome = xrouterHome(dir);
  const debugs: string[] = [];
  const bridge = mockHistorianBridge(1, 2);
  const optimizer = createContextOptimizer({
    configHome,
    apiBase: API_BASE,
    getAccessToken: () => "tok",
    historianTarget: TARGET,
    recencyTokens: 0, // compact aggressively in the test
    compactThreshold: 100,
    maxBatchTokens: 80_000,
    onDebug: (line) => debugs.push(line),
  });
  try {
    // Turn 1: fresh session; nothing compactable yet (no completed turn
    // past the final user message) → agent bytes served verbatim.
    const t1 = await optimizer.optimize(turnBody(1));
    assert.equal(t1.changed, false);
    assert.deepEqual(t1.body.compare(turnBody(1)), 0, "agent bytes served verbatim");

    // Turn 2: seqs 1-2 are now a completed turn past the threshold →
    // the historian fires after the wire response is built (it never
    // blocks the wire), so this turn is still verbatim…
    const t2 = await optimizer.optimize(turnBody(2));
    assert.equal(t2.changed, false);

    // …and asynchronously freezes compartment 1-2 into the store.
    await waitFor(() => sessionsOf(configHome).some((s) => s.compacted_upto === 2));
    assert.equal(sessionsOf(configHome).length, 1, "one session across turns");
    const stats2 = readStats(configHome);
    assert.equal(stats2.historian_calls, 1);

    // Turn 3: the frozen compartment is served as the <history> block —
    // the wire body genuinely changes (one cache bust, by design) and
    // the frozen tokens are accounted.
    const agentBody3 = turnBody(3);
    const t3 = await optimizer.optimize(agentBody3);
    assert.equal(t3.changed, true);
    assert.deepEqual(t3.appliedStages, ["router-context"]);
    assert.ok(t3.frozenInputTokens > 0, "frozen compartment tokens reported");
    const wireStr = t3.body.toString("utf8");
    assert.ok(wireStr.includes("for 1-2"), "wire body serves the compartment tier text");
    assert.ok(!wireStr.includes("seed ask"), "covered raw seqs are collapsed");
    assert.equal(
      wireStr.includes("ask 3"),
      true,
      "the new (in-flight) turn stays verbatim",
    );

    // Ledger: turns 1-2 were cache-stable appends, turn 3 was the one
    // design-sanctioned bust (a new compartment batch).
    const stats3 = readStats(configHome);
    assert.equal(stats3.turns, 3);
    assert.equal(stats3.cache_stable_turns, 2);
    assert.equal(stats3.cache_busts, 1);
    assert.equal(stats3.tokens_saved > 0, true, "splicing saved tokens");
    assert.ok(debugs.some((l) => l.includes("historian froze 1 compartment")));
  } finally {
    bridge.cleanup();
    optimizer.close();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Magic context: pass through untouched, sticky across restarts
// ---------------------------------------------------------------------------

test("e2e: magic-context bodies pass through untouched and the flag survives restarts", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const configHome = xrouterHome(dir);
  const bridge = mockHistorianBridge(1, 2);
  const optimizer = createContextOptimizer({
    configHome,
    apiBase: API_BASE,
    getAccessToken: () => "tok",
    historianTarget: TARGET,
    recencyTokens: 0,
    compactThreshold: 100,
    maxBatchTokens: 80_000,
  });
  try {
    // Establish the session with a clean request.
    await optimizer.optimize(turnBody(1));
    const countAfterTurn = sessionsOf(configHome)[0].message_count;
    assert.ok(countAfterTurn > 0);

    // A magic-context body passes through with zero transcript mutation.
    const mcBody = Buffer.from(
      JSON.stringify({
        model: "m",
        messages: [
          { role: "user", content: "preamble\n<project-memory>\n#1: fact\n</project-memory>" },
        ],
      }),
    );
    const mc = await optimizer.optimize(mcBody);
    assert.equal(mc.changed, false);
    assert.deepEqual(mc.body.compare(mcBody), 0, "magic-context body served verbatim");
    assert.equal(
      sessionsOf(configHome)[0].message_count,
      countAfterTurn,
      "no transcript append on magic context",
    );
    assert.equal(sessionsOf(configHome)[0].mc_active, true, "sticky flag persisted");

    // Sticky in-process: even a clean body now passes through.
    const clean = await optimizer.optimize(turnBody(2));
    assert.equal(clean.changed, false);
    assert.deepEqual(clean.body.compare(turnBody(2)), 0);
    assert.equal(sessionsOf(configHome)[0].message_count, countAfterTurn);

    // Sticky across proxy restarts: a fresh optimizer over the same
    // config home resumes the mc_active session and never opens a store.
    optimizer.close();
    const restarted = createContextOptimizer({
      configHome,
      apiBase: API_BASE,
      getAccessToken: () => "tok",
      historianTarget: TARGET,
      recencyTokens: 0,
      compactThreshold: 100,
      maxBatchTokens: 80_000,
    });
    const afterRestart = await restarted.optimize(turnBody(2));
    assert.equal(afterRestart.changed, false);
    assert.deepEqual(afterRestart.body.compare(turnBody(2)), 0);
    assert.equal(sessionsOf(configHome).length, 1, "no new session after restart");
    assert.equal(sessionsOf(configHome)[0].message_count, countAfterTurn);
    restarted.close();
  } finally {
    bridge.cleanup();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fail-open: unparseable bodies, a broken store, close()
// ---------------------------------------------------------------------------

test("e2e: unparseable bodies pass through unchanged", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const optimizer = createContextOptimizer({
    configHome: xrouterHome(dir),
    apiBase: API_BASE,
    getAccessToken: () => "tok",
    historianTarget: TARGET,
  });
  try {
    const junk = Buffer.from("this is not json");
    const result = await optimizer.optimize(junk);
    assert.equal(result.changed, false);
    assert.deepEqual(result.body.compare(junk), 0);

    const empty = Buffer.from("");
    const result2 = await optimizer.optimize(empty);
    assert.equal(result2.changed, false);
    assert.deepEqual(result2.body.compare(empty), 0);
    assert.equal(sessionsOf(xrouterHome(dir)).length, 0, "no session from junk");
  } finally {
    optimizer.close();
    cleanup();
  }
});

test("e2e: a broken store fails open with the store-error passthrough", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const configHome = xrouterHome(dir);
  const debugs: string[] = [];
  const bridge = mockHistorianBridge(1, 2);
  const optimizer = createContextOptimizer({
    configHome,
    apiBase: API_BASE,
    getAccessToken: () => "tok",
    historianTarget: TARGET,
    recencyTokens: 0,
    compactThreshold: 100,
    maxBatchTokens: 80_000,
    onDebug: (line) => debugs.push(line),
  });
  try {
    await optimizer.optimize(turnBody(1));
    await optimizer.optimize(turnBody(2));
    await waitFor(() => sessionsOf(configHome).some((s) => s.compacted_upto === 2));

    // Break the store on disk in a way in-memory state can't paper over:
    // replace the session directory with a plain file, so the next
    // append/mkdir throws ENOTDIR. (Just deleting the dir wouldn't —
    // the store holds hot state in memory and mkdirSync would recreate it.)
    for (const session of sessionsOf(configHome)) {
      const sessionDir = path.join(configHome, "context", "sessions", session.session_uid);
      fs.rmSync(sessionDir, { recursive: true, force: true });
      fs.writeFileSync(sessionDir, "not a directory");
    }
    const body3 = turnBody(3);
    const result = await optimizer.optimize(body3);
    assert.equal(result.changed, false);
    assert.deepEqual(result.body.compare(body3), 0, "fail-open: agent bytes served");
    assert.ok(
      debugs.some((l) => l.includes("store/splice error")),
      "store error is debug-logged, not thrown",
    );
  } finally {
    bridge.cleanup();
    optimizer.close();
    cleanup();
  }
});

test("e2e: close() parks the optimizer — later requests pass through as closed", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const configHome = xrouterHome(dir);
  const optimizer = createContextOptimizer({
    configHome,
    apiBase: API_BASE,
    getAccessToken: () => "tok",
    historianTarget: TARGET,
  });
  try {
    await optimizer.optimize(turnBody(1));
    optimizer.close();
    const body = turnBody(2);
    const result = await optimizer.optimize(body);
    assert.equal(result.changed, false);
    assert.deepEqual(result.body.compare(body), 0);
    assert.equal(
      sessionsOf(configHome)[0].message_count,
      2,
      "no transcript append after close",
    );
  } finally {
    cleanup();
  }
});
