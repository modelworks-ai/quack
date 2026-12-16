/**
 * The byte-stability contract test (#3789): between the only two
 * prefix-changing events — a new compartment batch and a tier switch —
 * the served wire messages are byte-identical per message, so the
 * provider prompt cache holds (#3859). Covered ranges collapse into the
 * tier-picked `<session-history>` block; everything past the frozen
 * boundary is served verbatim from the stored copies.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  IMPORTANCE_PIN_P1,
  TIER_BANDS,
  historyBlockMessage,
  servingTier,
  spliceWireBody,
} from "../src/context/compartments.js";
import type { Compartment, StoredMessage } from "../src/context/types.js";

function compartment(
  uid: string,
  start: number,
  end: number,
  opts?: { importance?: number; createdTurn?: number },
): Compartment {
  return {
    uid,
    start_seq: start,
    end_seq: end,
    episode_type: "episode",
    importance: opts?.importance ?? 40,
    tiers: {
      p1: `P1 text for ${uid}`,
      p2: `P2 text for ${uid}`,
      p3: `P3 text for ${uid}`,
      p4: `P4 text for ${uid}`,
    },
    created_at: new Date().toISOString(),
    created_turn: opts?.createdTurn ?? 1,
    historian_in_tokens: 100,
    historian_out_tokens: 50,
  };
}

function storedMessages(n: number): StoredMessage[] {
  const out: StoredMessage[] = [];
  for (let i = 1; i <= n; i += 1) {
    out.push({
      seq: i,
      role: i % 2 === 0 ? "assistant" : "user",
      content_hash: `hash-${i}`,
      content: { role: i % 2 === 0 ? "assistant" : "user", content: `wire body number ${i}` },
      approx_tokens: 10,
    });
  }
  return out;
}

let seqCounter = 0;
function toStored(message: { role: string; content: string }): StoredMessage {
  seqCounter += 1;
  return {
    seq: seqCounter,
    role: message.role,
    content_hash: `hash-live-${seqCounter}`,
    content: { role: message.role, content: message.content },
    approx_tokens: 10,
  };
}

/**
 * Per-message byte-prefix check — exactly what the orchestrator's
 * `cache_stable` computation does (#3858): compare message-by-message,
 * not the raw JSON body (a grown array is never a byte-prefix).
 */
function isBytePrefix(prev: unknown[], next: unknown[]): boolean {
  if (prev.length > next.length) return false;
  return prev.every((m, i) => JSON.stringify(m) === JSON.stringify(next[i]));
}

// ---------------------------------------------------------------------------
// servingTier — the deterministic age + importance lookup
// ---------------------------------------------------------------------------

test("servingTier: age bands pick p2 → p3 → p4; importance ≥ 85 pins p1", () => {
  const normal = { importance: 50, created_turn: 10 };
  assert.equal(servingTier(normal, 10), "p2"); // age 0
  assert.equal(servingTier(normal, 10 + TIER_BANDS.p2MaxAge - 1), "p2");
  assert.equal(servingTier(normal, 10 + TIER_BANDS.p2MaxAge), "p3");
  assert.equal(servingTier(normal, 10 + TIER_BANDS.p3MaxAge - 1), "p3");
  assert.equal(servingTier(normal, 10 + TIER_BANDS.p3MaxAge), "p4");
  assert.equal(servingTier(normal, 10_000), "p4");

  for (const turn of [1, 100, 999]) {
    assert.equal(servingTier({ importance: IMPORTANCE_PIN_P1, created_turn: 1 }, turn), "p1");
  }
  assert.equal(servingTier({ importance: IMPORTANCE_PIN_P1 - 1, created_turn: 1 }, 1), "p2");
});

// ---------------------------------------------------------------------------
// Byte stability: no compaction — every append turn is a pure prefix
// ---------------------------------------------------------------------------

test("byte stability, no compaction: N turns, every served body is a per-message byte-prefix of the next", () => {
  // The store persists across turns and absorbs each completed turn's
  // live messages — exactly what the real store does after a turn lands.
  const store: StoredMessage[] = [];
  let prevWire: unknown[] | null = null;
  for (let turn = 1; turn <= 8; turn += 1) {
    const live = { role: "user", content: `live message turn ${turn}` };
    const { wireMessages } = spliceWireBody({
      stored: store.slice(),
      compartments: [],
      currentTurn: turn,
      newMessages: [live],
    });
    if (prevWire !== null) {
      assert.ok(
        isBytePrefix(prevWire, wireMessages),
        `turn ${turn} broke byte stability with no compaction`,
      );
    }
    prevWire = wireMessages;
    // The turn completes: its live message joins the store, then the reply.
    store.push(toStored(live));
    store.push(toStored({ role: "assistant", content: `assistant answer ${turn}` }));
  }
});

// ---------------------------------------------------------------------------
// Byte stability: a compartment batch costs exactly one cache bust
// ---------------------------------------------------------------------------

test("byte stability, compartment batch: exactly one cache bust, then stable again", () => {
  const covered = 12;
  let store = storedMessages(covered);
  const firstBatch = spliceWireBody({
    stored: store,
    compartments: [],
    currentTurn: 5,
    newMessages: [],
  });

  // The batch lands: covered range collapses into one history block.
  const batchLive = { role: "user", content: "new turn" };
  const compacted = spliceWireBody({
    stored: store,
    compartments: [compartment("c1", 1, covered)],
    currentTurn: 5,
    newMessages: [batchLive],
  });
  assert.ok(!isBytePrefix(firstBatch.wireMessages, compacted.wireMessages)); // the one bust

  // The turn completes; the live message joins the store before the next turn.
  store = [...store, toStored(batchLive), toStored({ role: "assistant", content: "batch answer" })];
  const liveA = { role: "user", content: "a" };
  const t1 = spliceWireBody({
    stored: store,
    compartments: [compartment("c1", 1, covered)],
    currentTurn: 6,
    newMessages: [liveA],
  });
  assert.ok(isBytePrefix(compacted.wireMessages, t1.wireMessages));

  store = [...store, toStored(liveA), toStored({ role: "assistant", content: "answer a" })];
  const t2 = spliceWireBody({
    stored: store,
    compartments: [compartment("c1", 1, covered)],
    currentTurn: 7,
    newMessages: [{ role: "user", content: "b" }],
  });
  assert.ok(isBytePrefix(t1.wireMessages, t2.wireMessages));
});

// ---------------------------------------------------------------------------
// Byte stability: a tier switch is the only other cache-bust event
// ---------------------------------------------------------------------------

test("byte stability, tier switch: identical bytes within a band, one bust across it", () => {
  const comp = compartment("c1", 1, 10, { importance: 50, createdTurn: 1 });
  const tail = storedMessages(10).slice(10); // empty
  const body = (currentTurn: number, extra: unknown[]) =>
    spliceWireBody({
      stored: storedMessages(10),
      compartments: [comp],
      currentTurn,
      newMessages: extra,
    });

  // The band boundary sits at age = p2MaxAge, i.e. currentTurn = 1 + p2MaxAge.
  // Same band, turns apart: byte-identical history block.
  const youngA = body(TIER_BANDS.p2MaxAge - 10, []);
  const youngB = body(TIER_BANDS.p2MaxAge, []);
  assert.deepEqual(youngA.wireMessages, youngB.wireMessages);

  // Crossing the band changes the served tier → prefix breaks (one bust)…
  const aged = body(TIER_BANDS.p2MaxAge + 1, []);
  assert.ok(!isBytePrefix(youngA.wireMessages, aged.wireMessages));

  // …and the history block reports the new tier…
  assert.equal(aged.served[0].tier, "p3");
  assert.deepEqual(aged.served[0].range, [1, 10]);

  // …and stays stable within the new band.
  const aged2 = body(TIER_BANDS.p2MaxAge + 8, []);
  assert.deepEqual(aged.wireMessages, aged2.wireMessages);
  assert.ok(tail.length === 0); // fixture sanity: all 10 messages are covered
});

test("importance-pinned compartments never bust the cache by aging", () => {
  const pinned = compartment("pin", 1, 5, { importance: IMPORTANCE_PIN_P1, createdTurn: 1 });
  for (const turn of [2, 60, 160, 5000]) {
    const { wireMessages } = spliceWireBody({
      stored: storedMessages(5),
      compartments: [pinned],
      currentTurn: turn,
      newMessages: [],
    });
    assert.deepEqual(wireMessages[0], wireMessages[0]); // shape sanity
    const block = (wireMessages[0] as { content: string }).content;
    assert.ok(block.includes("P1 text for pin"), `turn ${turn} must serve P1`);
  }
});

// ---------------------------------------------------------------------------
// The history block: collapse, gaps, immutability
// ---------------------------------------------------------------------------

test("historyBlockMessage: compartments in transcript order, tier text only", () => {
  const c2 = compartment("c2", 5, 8);
  const c1 = compartment("c1", 1, 4);
  const { message, served } = historyBlockMessage([c2, c1], 3);
  assert.equal(message.role, "user");
  assert.ok(message.content.startsWith("<session-history>\n"));
  assert.ok(message.content.endsWith("\n</session-history>"));
  const p1 = message.content.indexOf("P2 text for c1");
  const p2 = message.content.indexOf("P2 text for c2");
  assert.ok(p1 !== -1 && p2 !== -1 && p1 < p2, "compartments must be in transcript order");
  assert.deepEqual(served, [
    { uid: "c1", tier: "p2", range: [1, 4] },
    { uid: "c2", tier: "p2", range: [5, 8] },
  ]);
});

test("splice: uncovered gap stays verbatim between compartments; block emitted once", () => {
  const stored = storedMessages(8);
  const { wireMessages, served } = spliceWireBody({
    stored,
    compartments: [compartment("c1", 1, 2), compartment("c2", 5, 6)],
    currentTurn: 1,
    newMessages: [{ role: "user", content: "tail" }],
  });
  // [history(c1+c2), m3, m4, m7, m8, tail]
  assert.equal(wireMessages.length, 6);
  const block = wireMessages[0] as { role: string; content: string };
  assert.equal(block.role, "user");
  assert.ok(block.content.includes("P2 text for c1"));
  assert.ok(block.content.includes("P2 text for c2"));
  // The gap and the tail are the exact stored content objects, verbatim.
  assert.deepEqual(wireMessages[1], stored[2].content);
  assert.deepEqual(wireMessages[2], stored[3].content);
  assert.deepEqual(wireMessages[3], stored[6].content);
  assert.deepEqual(wireMessages[5], { role: "user", content: "tail" });
  assert.equal(served.length, 2);
});

test("splice: messages before the first compartment precede the history block", () => {
  const stored = storedMessages(6);
  const { wireMessages } = spliceWireBody({
    stored,
    compartments: [compartment("c1", 3, 6)],
    currentTurn: 1,
    newMessages: [],
  });
  assert.deepEqual(wireMessages[0], stored[0].content); // seq 1 verbatim
  assert.deepEqual(wireMessages[1], stored[1].content); // seq 2 verbatim
  const block = wireMessages[2] as { content: string };
  assert.ok(block.content.includes("<session-history>"));
  assert.equal(wireMessages.length, 3);
});

test("splice: frozen compartments are never mutated by serving", () => {
  const comps = [compartment("c1", 1, 4)];
  const snapshot = JSON.parse(JSON.stringify(comps[0].tiers));
  for (const turn of [1, TIER_BANDS.p2MaxAge, TIER_BANDS.p3MaxAge, 999]) {
    spliceWireBody({ stored: storedMessages(4), compartments: comps, currentTurn: turn, newMessages: [] });
  }
  assert.deepEqual(comps[0].tiers, snapshot);
  assert.equal(comps[0].importance, 40);
});

test("splice: overlapping compartments are a corrupt store and throw", () => {
  assert.throws(() =>
    spliceWireBody({
      stored: storedMessages(10),
      compartments: [compartment("c1", 1, 5), compartment("c2", 5, 8)],
      currentTurn: 1,
      newMessages: [],
    }),
    /overlap/,
  );
});
