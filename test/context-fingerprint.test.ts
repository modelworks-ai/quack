/**
 * Tests for context/fingerprint.ts: stable serialization, content
 * hashes, the session anchor (system + first user message only), and
 * token estimation.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  anchorHash,
  approxTokens,
  messageApproxTokens,
  messageHash,
  newRequestId,
  sessionUid,
  sha256,
  stableStringify,
} from "../src/context/fingerprint.js";

// ---------------------------------------------------------------------------
// stableStringify / messageHash
// ---------------------------------------------------------------------------

test("stableStringify: object key order does not change the output", () => {
  assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }));
});

test("stableStringify: nested keys are sorted recursively", () => {
  assert.equal(
    stableStringify({ outer: { z: 1, a: [true, null] } }),
    stableStringify({ outer: { a: [true, null], z: 1 } }),
  );
});

test("messageHash: key-order-insensitive, content-sensitive", () => {
  const a = messageHash({ role: "user", content: "hello" });
  const b = messageHash({ content: "hello", role: "user" });
  const c = messageHash({ role: "user", content: "hello!" });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("sha256: 64-char hex", () => {
  const digest = sha256("x");
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, sha256("x"));
  assert.notEqual(digest, sha256("y"));
});

// ---------------------------------------------------------------------------
// anchorHash — the cross-process session identity (#3803)
// ---------------------------------------------------------------------------

const SYSTEM = { role: "system", content: "You are a router agent." };
const FIRST_USER = { role: "user", content: "Please check the pods." };

test("anchorHash: stable under tail appends (assistant/tool/user after the first user message)", () => {
  const head = [SYSTEM, FIRST_USER];
  const base = anchorHash(head);
  const grown = anchorHash([
    ...head,
    { role: "assistant", content: "Checking." },
    { role: "tool", tool_call_id: "c1", content: "pod list" },
    { role: "user", content: "Now restart api." },
  ]);
  assert.equal(grown, base);
});

test("anchorHash: stable when the host re-truncates an old tool output after the first user message", () => {
  const base = anchorHash([
    SYSTEM,
    FIRST_USER,
    { role: "tool", tool_call_id: "c1", content: "x".repeat(4000) },
  ]);
  const truncated = anchorHash([
    SYSTEM,
    FIRST_USER,
    { role: "tool", tool_call_id: "c1", content: "x".repeat(40) },
  ]);
  assert.equal(truncated, base);
});

test("anchorHash: stable under tool-definition churn (tools are not part of the anchor)", () => {
  // Tool definitions live on the body, not the messages; the anchor is
  // computed from messages only, so mutating a later message's siblings
  // cannot move it. A *changed* later user message must not matter.
  const base = anchorHash([SYSTEM, FIRST_USER, { role: "assistant", content: "ok" }]);
  const changed = anchorHash([SYSTEM, FIRST_USER, { role: "assistant", content: "different" }]);
  assert.equal(changed, base);
});

test("anchorHash: a changed system prompt or first user message changes the anchor", () => {
  const base = anchorHash([SYSTEM, FIRST_USER]);
  assert.notEqual(anchorHash([{ role: "system", content: "Other." }, FIRST_USER]), base);
  assert.notEqual(anchorHash([SYSTEM, { role: "user", content: "Different ask." }]), base);
});

test("anchorHash: multiple leading system messages are all included; a non-system role ends the block", () => {
  const two = anchorHash([SYSTEM, { role: "system", content: "More preamble." }, FIRST_USER]);
  const one = anchorHash([SYSTEM, FIRST_USER]);
  assert.notEqual(two, one);
  // Assistant/tool messages before any system are skipped; the first
  // system-or-user message found still anchors.
  const withLeadingJunk = anchorHash([
    { role: "assistant", content: "stale replay" },
    SYSTEM,
    FIRST_USER,
  ]);
  assert.equal(withLeadingJunk, anchorHash([SYSTEM, FIRST_USER]));
});

test("anchorHash: an assistant message between system and user ends the system block", () => {
  const interrupted = anchorHash([SYSTEM, { role: "assistant", content: "hi" }, FIRST_USER]);
  assert.notEqual(interrupted, anchorHash([SYSTEM, FIRST_USER]));
});

// ---------------------------------------------------------------------------
// sessionUid / newRequestId
// ---------------------------------------------------------------------------

test("sessionUid: 12-char prefix of the anchor; distinct anchors give distinct uids", () => {
  const anchor = anchorHash([SYSTEM, FIRST_USER]);
  assert.equal(sessionUid(anchor), anchor.slice(0, 12));
  assert.equal(sessionUid(anchor).length, 12);
  const other = anchorHash([SYSTEM, { role: "user", content: "else" }]);
  assert.notEqual(sessionUid(anchor), sessionUid(other));
});

test("newRequestId: unique per call", () => {
  const ids = new Set(Array.from({ length: 50 }, () => newRequestId()));
  assert.equal(ids.size, 50);
});

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

test("approxTokens: ~4 characters per token, rounded up", () => {
  assert.equal(approxTokens(""), 0);
  assert.equal(approxTokens("abcd"), 1);
  assert.equal(approxTokens("abcde"), 2);
});

test("messageApproxTokens: tracks the canonical JSON size", () => {
  const small = messageApproxTokens({ role: "user", content: "hi" });
  const big = messageApproxTokens({ role: "user", content: "x".repeat(400) });
  assert.ok(small >= 1);
  assert.ok(big > small * 10);
});
