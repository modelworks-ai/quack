/**
 * Tests for context/align.ts: body parsing (fail-open), the four
 * alignment modes, retained-region matching with orphaned tails, and
 * the incoming token profile.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  alignAgainstStored,
  classifyRequest,
  hashIncoming,
  incomingTokenProfile,
  parseChatBody,
} from "../src/context/align.js";
import { anchorHash, messageHash } from "../src/context/fingerprint.js";
import type { SessionRecord, StoredMessage } from "../src/context/types.js";

// ---------------------------------------------------------------------------
// parseChatBody — fail-open on anything not shaped like a chat body
// ---------------------------------------------------------------------------

test("parseChatBody: accepts a well-formed body and returns it as-is", () => {
  const body = {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  };
  assert.equal(parseChatBody(body), body);
});

test("parseChatBody: rejects non-bodies without throwing", () => {
  for (const bad of [
    null,
    undefined,
    "string",
    42,
    { no_messages: true },
    { messages: "not-an-array" },
    { messages: [] },
    { messages: [null] },
    { messages: [{ content: "no role" }] },
    { messages: [{ role: 42, content: "numeric role" }] },
  ]) {
    assert.equal(parseChatBody(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------------------
// Stored-transcript fixtures
// ---------------------------------------------------------------------------

function stored(messages: unknown[]): StoredMessage[] {
  return messages.map((message, i) => ({
    seq: i + 1,
    role: (message as { role: string }).role,
    content_hash: messageHash(message),
    content: message,
    approx_tokens: 10,
  }));
}

const S1 = { role: "user", content: "turn one" };
const S2 = { role: "assistant", content: "answer one" };
const S3 = { role: "tool", tool_call_id: "c1", content: "tool output one" };
const S4 = { role: "user", content: "turn two" };
const S5 = { role: "assistant", content: "answer two" };
const FULL_STORE = stored([S1, S2, S3, S4, S5]);

// ---------------------------------------------------------------------------
// alignAgainstStored
// ---------------------------------------------------------------------------

test("alignAgainstStored: empty store is a prefix-extend from zero", () => {
  const result = alignAgainstStored(hashIncoming([S1]), []);
  assert.deepEqual(result, { mode: "prefix-extend", prefixLen: 0, appendFrom: 0, retainedIncoming: null });
});

test("alignAgainstStored: every stored message byte-identical → prefix-extend at the store end", () => {
  const result = alignAgainstStored(hashIncoming([S1, S2, S3, S4, S5]), FULL_STORE);
  assert.equal(result.mode, "prefix-extend");
  assert.equal(result.prefixLen, 5);
  assert.equal(result.appendFrom, 5);
});

test("alignAgainstStored: new messages past the store → prefix-extend, appendFrom = store length", () => {
  const NEW = { role: "user", content: "turn three" };
  const result = alignAgainstStored(hashIncoming([S1, S2, S3, S4, S5, NEW]), FULL_STORE);
  assert.deepEqual(result, {
    mode: "prefix-extend",
    prefixLen: 5,
    appendFrom: 5,
    retainedIncoming: null,
  });
});

test("alignAgainstStored: host summary replacing the head, retained tail intact → host-compacted", () => {
  const SUMMARY = { role: "user", content: "[summary of turns 1-3]" };
  const NEW = { role: "user", content: "turn three" };
  const result = alignAgainstStored(hashIncoming([SUMMARY, S4, S5, NEW]), FULL_STORE);
  assert.deepEqual(result, {
    mode: "host-compacted",
    prefixLen: 0,
    appendFrom: 5,
    retainedIncoming: [1, 3],
  });
});

test("alignAgainstStored: a byte-identical prefix that is shorter than the store but matches no tail → mutated-resync", () => {
  // Stale replay: the host re-sends an earlier request verbatim.
  const result = alignAgainstStored(hashIncoming([S1, S2]), FULL_STORE);
  assert.equal(result.mode, "mutated-resync");
  assert.equal(result.prefixLen, 2);
});

test("alignAgainstStored: divergence after the prefix with no retained run → mutated-resync at the prefix", () => {
  const X = { role: "user", content: "completely different" };
  const result = alignAgainstStored(hashIncoming([S1, S2, X]), FULL_STORE);
  assert.deepEqual(result, {
    mode: "mutated-resync",
    prefixLen: 2,
    appendFrom: 2,
    retainedIncoming: null,
  });
});

test("alignAgainstStored: host re-truncation drops up to MAX_ORPHANED_TAIL stored messages (2-message run suffices)", () => {
  // Incoming kept S3+S4 but dropped S5: the run of 2 anchors the
  // retained region and S5 is orphaned.
  const SUMMARY = { role: "user", content: "[summary]" };
  const NEW = { role: "user", content: "next" };
  const result = alignAgainstStored(hashIncoming([SUMMARY, S3, S4, NEW]), FULL_STORE);
  assert.equal(result.mode, "host-compacted");
  assert.equal(result.appendFrom, 4);
  assert.deepEqual(result.retainedIncoming, [1, 3]);
});

test("alignAgainstStored: a 1-message run at the orphan boundary is not enough evidence", () => {
  // Only S4 matches and S5 would be orphaned on a single message —
  // rejected; there is no continuity to trust.
  const SUMMARY = { role: "user", content: "[summary]" };
  const NEW = { role: "user", content: "next" };
  const result = alignAgainstStored(hashIncoming([SUMMARY, S4, NEW]), FULL_STORE);
  assert.equal(result.mode, "mutated-resync");
});

// ---------------------------------------------------------------------------
// classifyRequest — session-level classification
// ---------------------------------------------------------------------------

const HEAD = [
  { role: "system", content: "sys" },
  { role: "user", content: "first ask" },
];

function registry(): Map<string, SessionRecord> {
  return new Map();
}

test("classifyRequest: no active store → new-session with the computed anchor", () => {
  const body = parseChatBody({ messages: [...HEAD, { role: "assistant", content: "r" }] });
  assert.ok(body);
  assert.ok(body.messages);
  const outcome = classifyRequest(body, null, registry());
  assert.deepEqual(outcome, { mode: "new-session", anchor: anchorHash(body.messages) });
});

test("classifyRequest: active store with a different anchor → new-session (rewritten head)", () => {
  const body = parseChatBody({
    messages: [
      { role: "system", content: "different sys" },
      { role: "user", content: "first ask" },
    ],
  });
  assert.ok(body);
  assert.ok(body.messages);
  const activeStore = {
    anchorHash: anchorHash([...HEAD, { role: "assistant", content: "r" }]),
    rawMessages: stored(HEAD),
  };
  const outcome = classifyRequest(body, activeStore, registry());
  assert.equal(outcome.mode, "new-session");
  assert.equal(outcome.anchor, anchorHash(body.messages));
});

test("classifyRequest: same anchor, extended tail → prefix-extend with appendFrom", () => {
  const messages = [...HEAD, { role: "assistant", content: "r" }];
  const body = parseChatBody({ messages });
  assert.ok(body);
  const activeStore = { anchorHash: anchorHash(messages), rawMessages: stored(messages) };
  const grown = parseChatBody({
    messages: [...messages, { role: "user", content: "next turn" }],
  });
  assert.ok(grown);
  const outcome = classifyRequest(grown, activeStore, registry());
  assert.deepEqual(outcome, {
    mode: "prefix-extend",
    anchor: activeStore.anchorHash,
    prefixLen: 3,
    appendFrom: 3,
  });
});

test("classifyRequest: host-compacted repair shape reaches the session level intact", () => {
  // Store: [sys, first-ask, S1, S2]; the host replaced S1 with a summary
  // but kept S2 and appended a new message.
  const messages = [...HEAD, S1, S2];
  const activeStore = { anchorHash: anchorHash(messages), rawMessages: stored(messages) };
  const SUMMARY = { role: "user", content: "[host summary]" };
  const repaired = parseChatBody({
    messages: [...HEAD, SUMMARY, S1, S2, { role: "user", content: "new" }],
  });
  assert.ok(repaired);
  const outcome = classifyRequest(repaired, activeStore, registry());
  assert.equal(outcome.mode, "host-compacted");
  if (outcome.mode === "host-compacted") {
    assert.equal(outcome.prefixLen, 2);
    assert.equal(outcome.appendFrom, 4);
    assert.deepEqual(outcome.retainedIncoming, [3, 5]);
  }
});

// ---------------------------------------------------------------------------
// incomingTokenProfile
// ---------------------------------------------------------------------------

test("incomingTokenProfile: sums message token estimates", () => {
  const body = parseChatBody({
    messages: [
      { role: "user", content: "x".repeat(40) },
      { role: "assistant", content: "y".repeat(80) },
    ],
  });
  assert.ok(body);
  assert.ok(body.messages);
  const profile = incomingTokenProfile(body);
  assert.ok(profile.messageTokens > 0);
  const perMessage = body.messages.map((m) => Math.ceil(JSON.stringify(m).length / 4));
  // Same ballpark: within 30% of a naive JSON length estimate.
  assert.ok(Math.abs(profile.messageTokens - perMessage.reduce((a, b) => a + b, 0)) <
    perMessage.reduce((a, b) => a + b, 0) * 0.3);
});
