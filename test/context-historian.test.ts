/**
 * Tests for context/historian.ts: slice selection (the compact trigger,
 * recency window, compact-once floor, batch cap), XML output validation
 * with every rejection class, the direct-to-bridge fetch shape, the busy
 * guard, and residue-free failure.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { withTempConfigHome } from "./helpers.js";
import {
  historianBusy,
  parseHistorianOutput,
  runHistorian,
  selectHistorianSlice,
} from "../src/context/historian.js";
import { SessionStore } from "../src/context/store.js";
import type {
  HistorianTarget,
  SessionRecord,
} from "../src/context/types.js";

const API_BASE = "https://bridge.example";

const TARGET: HistorianTarget = {
  circuit_uid: "cv-historian",
  version_uid: "cv-historian-v1",
  adaptor_uid: "ad-hist",
  model_id: "hist-model",
};

function record(): Omit<SessionRecord, "message_count" | "compacted_upto" | "mc_active"> {
  return {
    session_uid: "ses-test",
    anchor_hash: "hash-test",
    model_id: "m",
    created_at: new Date().toISOString(),
    last_activity: new Date().toISOString(),
  };
}

/** Push complete user/assistant turns, 100 approx tokens per message. */
function pushTurns(store: SessionStore, turns: number): void {
  for (let i = 0; i < turns; i += 1) {
    store.pushMessage({ role: "user", content: `ask ${i + 1}` }, `uh-${i}`, 100);
    store.pushMessage({ role: "assistant", content: `answer ${i + 1}` }, `ah-${i}`, 100);
  }
}

/**
 * A session store rooted exactly where the CLI/agent-launch path roots
 * it: `xrouterDir()` = `<XDG_CONFIG_HOME>/xrouter`, and the store nests
 * `context/` under that.
 */
function sessionStore(): { store: SessionStore; cleanup: () => void } {
  const { dir, cleanup } = withTempConfigHome();
  const store = SessionStore.create(path.join(dir, "xrouter"), record());
  return { store, cleanup };
}

// ---------------------------------------------------------------------------
// selectHistorianSlice — trigger math
// ---------------------------------------------------------------------------

test("selectHistorianSlice: the recency window keeps the tail verbatim", () => {
  const { store, cleanup } = sessionStore();
  try {
    pushTurns(store, 15); // 30 messages × 100 tokens; boundary = seq 28
    const slice = selectHistorianSlice(store, {
      recencyTokens: 1000,
      compactThreshold: 1500,
      maxBatchTokens: 80_000,
    });
    assert.ok(slice, "expected a slice");
    assert.equal(slice.from, 1);
    // The window (~1000 tokens) plus the in-flight turn stay out of the
    // slice: the ceiling is the completed boundary AND the window floor.
    assert.ok(slice.to < 28, `end ${slice.to} must leave a verbatim tail`);
    const tailTokens = store.rawMessages
      .filter((m) => m.seq > slice.to)
      .reduce((a, m) => a + m.approx_tokens, 0);
    assert.ok(tailTokens >= 1000, `tail tokens ${tailTokens} must cover the window`);
  } finally {
    cleanup();
  }
});

test("selectHistorianSlice: zero recency window — floor clamps to the tail, no crash", () => {
  const { store, cleanup } = sessionStore();
  try {
    pushTurns(store, 15);
    // recencyTokens: 0 used to read one past the array (0 >= 0 breaks the
    // scan at its first iteration); it must clamp instead.
    const slice = selectHistorianSlice(store, {
      recencyTokens: 0,
      compactThreshold: 100,
      maxBatchTokens: 80_000,
    });
    assert.ok(slice);
    // The last user message (seq 29) and its reply are the in-flight turn.
    assert.equal(slice.to, 28);
    assert.equal(slice.from, 1);
  } finally {
    cleanup();
  }
});

test("selectHistorianSlice: never re-serves frozen territory (compactedUpto floor)", () => {
  const { store, cleanup } = sessionStore();
  try {
    pushTurns(store, 15);
    // Freeze seqs 1-12 the way the orchestrator would.
    store.addCompartment({
      uid: "c-frozen",
      start_seq: 1,
      end_seq: 12,
      episode_type: "work",
      importance: 40,
      tiers: { p1: "t1", p2: "t2", p3: "t3", p4: "t4" },
      created_at: new Date().toISOString(),
      created_turn: 1,
      historian_in_tokens: 100,
      historian_out_tokens: 50,
    });
    const slice = selectHistorianSlice(store, {
      recencyTokens: 1000,
      compactThreshold: 100,
      maxBatchTokens: 80_000,
    });
    assert.ok(slice);
    assert.equal(slice.from, 13);
  } finally {
    cleanup();
  }
});

test("selectHistorianSlice: batch cap on long open runs", () => {
  const { store, cleanup } = sessionStore();
  try {
    pushTurns(store, 200); // 40_000 tokens open with a zero-token window
    const slice = selectHistorianSlice(store, {
      recencyTokens: 0,
      compactThreshold: 100,
      maxBatchTokens: 5_000,
    });
    assert.ok(slice);
    assert.equal(slice.tokens, 5_000);
    assert.equal(slice.to, slice.from + 49, "cap = 50 messages of 100 tokens");
    // Never below the floor even with a tiny budget.
    assert.ok(slice.to >= slice.from);
  } finally {
    cleanup();
  }
});

test("selectHistorianSlice: no open region → null", () => {
  const { store, cleanup } = sessionStore();
  try {
    pushTurns(store, 10);
    const slice = selectHistorianSlice(store, {
      recencyTokens: 100_000, // window swallows everything
      compactThreshold: 100,
      maxBatchTokens: 80_000,
    });
    assert.equal(slice, null);
  } finally {
    cleanup();
  }
});

test("selectHistorianSlice: eligible mass below the compact threshold → null", () => {
  const { store, cleanup } = sessionStore();
  try {
    pushTurns(store, 10); // ≤ 2000 open tokens
    const slice = selectHistorianSlice(store, {
      recencyTokens: 0,
      compactThreshold: 20_000,
      maxBatchTokens: 80_000,
    });
    assert.equal(slice, null);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// parseHistorianOutput — the XML contract, every rejection class
// ---------------------------------------------------------------------------

/** One well-formed <compartment> block covering `start`-`end`. */
function comp(start: number, end: number): string {
  return `
    <compartment>
      <range>${start}-${end}</range>
      <episode_type>work</episode_type>
      <importance>60</importance>
      <p1>full detail for ${start}-${end}</p1>
      <p2>medium for ${start}-${end}</p2>
      <p3>brief for ${start}-${end}</p3>
      <p4>one line for ${start}-${end}</p4>
    </compartment>`;
}

/** Wrap compartment blocks in the envelope, with an optional marker. */
function wrap(inner: string, unprocessedFrom?: number): string {
  const marker =
    unprocessedFrom !== undefined
      ? `<unprocessed_from>${unprocessedFrom}</unprocessed_from>`
      : "";
  return `<compartments>${inner}${marker}</compartments>`;
}

function parseSlice(xml: string, from = 1, to = 40, compactedUpto = 0) {
  return parseHistorianOutput(xml, { from, to }, compactedUpto);
}

test("parseHistorianOutput: accepts a well-formed contiguous batch", () => {
  const parsed = parseSlice(wrap(comp(1, 10) + comp(11, 20)), 1, 20);
  assert.ok(parsed);
  assert.equal(parsed.compartments.length, 2);
  assert.equal(parsed.compartments[0].start_seq, 1);
  assert.equal(parsed.compartments[0].end_seq, 10);
  assert.equal(parsed.compartments[1].start_seq, 11);
  assert.equal(parsed.compartments[1].end_seq, 20);
  assert.equal(parsed.unprocessedFrom, undefined);
  assert.ok(parsed.compartments[0].tiers.p2.length > 0);
  assert.equal(parsed.compartments[1].episode_type, "work");
  assert.equal(parsed.compartments[1].importance, 60);
});

test("parseHistorianOutput: rejects every violation class", () => {
  // No <compartments> block at all.
  assert.equal(parseSlice("the model rambled without structure"), null);
  // Gap between compartments.
  assert.equal(parseSlice(wrap(comp(1, 10) + comp(12, 20)), 1, 20), null);
  // Overlap.
  assert.equal(parseSlice(wrap(comp(1, 10) + comp(10, 20)), 1, 20), null);
  // First range not at the slice start.
  assert.equal(parseSlice(wrap(comp(2, 10)), 1, 10), null);
  // Past the slice end.
  assert.equal(parseSlice(wrap(comp(1, 41)), 1, 40), null);
  // start > end.
  assert.equal(parseSlice(wrap(comp(10, 5))), null);
  // Into frozen territory (compact-once, #3787).
  assert.equal(parseSlice(wrap(comp(1, 10)), 1, 40, 5), null);
  // Missing episode_type / importance / a tier.
  assert.equal(
    parseSlice(wrap(comp(1, 10).replace("<episode_type>work</episode_type>", "")), 1, 10),
    null,
  );
  assert.equal(
    parseSlice(wrap(comp(1, 10).replace("<importance>60</importance>", "")), 1, 10),
    null,
  );
  assert.equal(parseSlice(wrap(comp(1, 10).replace("<p3>brief for 1-10</p3>", "")), 1, 10), null);
  // Importance out of range (negative fails the strict-integer parse).
  assert.equal(
    parseSlice(wrap(comp(1, 10).replace("<importance>60</importance>", "<importance>101</importance>")), 1, 10),
    null,
  );
  assert.equal(
    parseSlice(wrap(comp(1, 10).replace("<importance>60</importance>", "<importance>-1</importance>")), 1, 10),
    null,
  );
  // Zero compartments.
  assert.equal(parseSlice(wrap("")), null);
});

test("parseHistorianOutput: short coverage requires an in-slice unprocessed_from", () => {
  const END = 40;
  // Covers 1-10 of a 1-40 slice with no marker → the uncovered tail
  // would be lost, so the whole batch is rejected.
  assert.equal(parseSlice(wrap(comp(1, 10)), 1, END), null);
  // A marker inside the slice, past the covered range, completes it.
  const parsed = parseSlice(wrap(comp(1, 10), 11), 1, END);
  assert.ok(parsed);
  assert.equal(parsed.compartments.length, 1);
  assert.equal(parsed.unprocessedFrom, 11);
  // Markers at or before the covered end are rejected…
  assert.equal(parseSlice(wrap(comp(1, 10), 10), 1, END), null);
  // …and so are markers past the slice end.
  assert.equal(parseSlice(wrap(comp(1, 10), 41), 1, END), null);
});

// ---------------------------------------------------------------------------
// runHistorian — fetch shape, busy guard, residue
// ---------------------------------------------------------------------------

/** Adaptor payload: the model's text is a JSON string inside choices. */
function adaptorPayload(content: string, promptTokens = 42, completionTokens = 24) {
  return {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
  };
}

/** Mock the bridge query endpoint only; anything else throws. */
function mockFetchBridge(outcome: { ok: boolean; payload: unknown }): {
  calls: Array<{ method: string; url: string; auth: string; body?: string }>;
  cleanup: () => void;
} {
  const calls: Array<{ method: string; url: string; auth: string; body?: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    calls.push({
      method: req.method,
      url: req.url,
      auth: req.headers.get("authorization") ?? "",
      body: init?.body?.toString(),
    });
    const body = outcome.ok ? JSON.stringify(outcome.payload) : JSON.stringify({ error: "boom" });
    return new Response(body, {
      status: outcome.ok ? 200 : 500,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    cleanup: () => {
      globalThis.fetch = original;
    },
  };
}

const RUN_OPTS = { recencyTokens: 0, compactThreshold: 100, maxBatchTokens: 80_000 };

test("runHistorian: posts stream:false directly to the bridge, never the local proxy", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30); // slice = 1-58
  const { calls, cleanup: undoFetch } = mockFetchBridge({
    ok: true,
    payload: adaptorPayload(wrap(comp(1, 58))),
  });
  try {
    const outcome = await runHistorian(
      store,
      TARGET,
      RUN_OPTS,
      API_BASE,
      () => "tok-123",
    );
    assert.ok(outcome.ran);
    assert.ok(outcome.result);
    assert.equal(outcome.result.compartments.length, 1);
    assert.equal(outcome.result.compartments[0].end_seq, 58);
    assert.equal(outcome.result.inTokens, 42);
    assert.equal(outcome.result.outTokens, 24);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    assert.equal(
      calls[0].url,
      `${API_BASE}/api/circuit-adaptors/${TARGET.adaptor_uid}/query`,
      "historian must post to the bridge adaptor, not the local proxy",
    );
    assert.equal(calls[0].auth, "Bearer tok-123");
    const sent = JSON.parse(calls[0].body ?? "{}") as {
      model?: string;
      stream?: boolean;
      messages?: unknown[];
    };
    assert.equal(sent.model, TARGET.model_id);
    assert.equal(sent.stream, false);
    assert.ok(Array.isArray(sent.messages), "chat body present");
  } finally {
    undoFetch();
    cleanup();
  }
});

test("runHistorian: accumulates an NDJSON stream (the live adaptor shape)", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30);
  const xml = wrap(comp(1, 58));
  // Live adaptors stream even for stream:false — NDJSON lines of forwarded
  // upstream frames, including reasoning deltas the historian must skip.
  const body = [
    'data: {"choices":[{"delta":{"content":"","role":"assistant"},"finish_reason":null}]}',
    'data: {"choices":[{"delta":{"reasoning_content":"thinking it over","role":"assistant"}}]}',
    `data: ${JSON.stringify({ choices: [{ delta: { content: xml } }] })}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    'data: {"status":"complete"}',
    "",
  ].join("\n");
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "application/stream+json; charset=utf-8" },
    })) as typeof fetch;
  try {
    const outcome = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(outcome.ran, `expected success, got ${outcome.reason}: ${outcome.detail}`);
    assert.ok(outcome.result);
    assert.equal(outcome.result.compartments.length, 1);
    assert.equal(outcome.result.compartments[0].end_seq, 58);
    // No usage frame arrived: token counts stay zero (billing ground truth
    // lives on the run-detail endpoint, not in the stream).
    assert.equal(outcome.result.inTokens, 0);
    assert.equal(outcome.result.outTokens, 0);
  } finally {
    globalThis.fetch = original;
    cleanup();
  }
});

test("runHistorian: SSE frames with a final usage chunk resolve text and usage", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30);
  const xml = wrap(comp(1, 58));
  const body = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: xml.slice(0, 10) } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: xml.slice(10) } }] })}`,
    "data: [DONE]",
    `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 512, completion_tokens: 128 },
    })}`,
    "",
  ].join("\n");
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;
  try {
    const outcome = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(outcome.ran, `expected success, got ${outcome.reason}: ${outcome.detail}`);
    assert.ok(outcome.result);
    assert.equal(outcome.result.compartments.length, 1);
    assert.equal(outcome.result.inTokens, 512);
    assert.equal(outcome.result.outTokens, 128);
  } finally {
    globalThis.fetch = original;
    cleanup();
  }
});

test("runHistorian: a concurrent attempt returns busy without fetching", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30);

  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    await gate;
    return new Response(JSON.stringify(adaptorPayload(wrap(comp(1, 58)))), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const first = runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(historianBusy(store), "in-flight run marks the store busy");
    const second = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.deepEqual(second, {
      ran: false,
      reason: "busy",
      detail: "a historian run is already in flight",
    });
    release();
    const outcome = await first;
    assert.ok(outcome.ran);
    assert.equal(historianBusy(store), false, "busy flag clears after the run");
  } finally {
    globalThis.fetch = original;
    cleanup();
  }
});

test("runHistorian: failed validation leaves zero store residue", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30);

  // A 200 response whose content has no <compartments> block.
  const { cleanup: undoFetch } = mockFetchBridge({
    ok: true,
    payload: adaptorPayload("i forgot the format"),
  });
  try {
    const outcome = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(!outcome.ran);
    assert.equal(outcome.reason, "bad-output");
  } finally {
    undoFetch();
  }

  // A 200 response whose ranges violate the slice contract.
  const { cleanup: undoFetch2 } = mockFetchBridge({
    ok: true,
    payload: adaptorPayload(wrap(comp(1, 500))), // end past the slice
  });
  try {
    const outcome = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(!outcome.ran);
    assert.equal(outcome.reason, "bad-output");
  } finally {
    undoFetch2();
  }

  // An unresolvable response shape (no choices).
  const { cleanup: undoFetch3 } = mockFetchBridge({
    ok: true,
    payload: { unexpected: true },
  });
  try {
    const outcome = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(!outcome.ran);
    assert.equal(outcome.reason, "bad-output");
  } finally {
    undoFetch3();
  }

  assert.equal(store.frozenCompartments.length, 0);
  assert.equal(store.compactedUpto, 0);
  if (fs.existsSync(store.compartmentsPath)) {
    assert.equal(
      fs.readFileSync(store.compartmentsPath, "utf8").trim(),
      "",
      "compartments.jsonl must have no residue",
    );
  }
  cleanup();
});

test("runHistorian: a non-2xx response fails closed with no residue", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30);

  const { calls, cleanup: undoFetch } = mockFetchBridge({ ok: false, payload: null });
  try {
    const outcome = await runHistorian(store, TARGET, RUN_OPTS, API_BASE, () => "tok");
    assert.ok(!outcome.ran);
    assert.equal(outcome.reason, "upstream-error");
    assert.ok(outcome.detail?.includes("500"));
    assert.equal(calls.length, 1);
  } finally {
    undoFetch();
  }

  assert.equal(store.frozenCompartments.length, 0);
  assert.equal(store.compactedUpto, 0);
  cleanup();
});

test("runHistorian: nothing eligible to compact → no fetch, reason no-slice", async () => {
  const { store, cleanup } = sessionStore();
  pushTurns(store, 30);

  const { calls, cleanup: undoFetch } = mockFetchBridge({ ok: true, payload: null });
  try {
    const outcome = await runHistorian(
      store,
      TARGET,
      { recencyTokens: 0, compactThreshold: 1_000_000, maxBatchTokens: 80_000 },
      API_BASE,
      () => "tok",
    );
    assert.deepEqual(outcome, { ran: false, reason: "no-slice", detail: "nothing eligible to compact" });
    assert.equal(calls.length, 0);
  } finally {
    undoFetch();
    cleanup();
  }
});
