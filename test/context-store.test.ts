/**
 * Tests for context/store.ts: the JSONL + atomic-index shadow-transcript
 * store — create/resume, seq assignment, torn-tail tolerance, truncate +
 * orphaning, the purge path, and the cumulative stats ledger.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

import { withTempDir } from "./helpers.js";
import {
  SessionStore,
  atomicWriteJson,
  bumpStats,
  contextRoot,
  findSession,
  purgeSession,
  readIndex,
  readJsonl,
  readStats,
  writeIndex,
} from "../src/context/store.js";
import type { Compartment, SessionRecord, StoredMessage } from "../src/context/types.js";

let configHome: string;
let cleanup: () => void;

beforeEach(() => {
  ({ dir: configHome, cleanup } = withTempDir());
});

after(() => {
  cleanup();
});

function record(seed: string): Omit<SessionRecord, "message_count" | "compacted_upto" | "mc_active"> {
  return {
    session_uid: `ses-${seed}`,
    anchor_hash: `hash-${seed}`,
    model_id: "m",
    created_at: new Date().toISOString(),
    last_activity: new Date().toISOString(),
  };
}

function compartment(uid: string, start: number, end: number): Compartment {
  return {
    uid,
    start_seq: start,
    end_seq: end,
    episode_type: "episode",
    importance: 40,
    tiers: { p1: `t1-${uid}`, p2: `t2-${uid}`, p3: `t3-${uid}`, p4: `t4-${uid}` },
    created_at: new Date().toISOString(),
    created_turn: 1,
    historian_in_tokens: 100,
    historian_out_tokens: 50,
  };
}

// ---------------------------------------------------------------------------
// Create / push / resume
// ---------------------------------------------------------------------------

test("SessionStore.create: registers the session and makes the dir", () => {
  const store = SessionStore.create(configHome, record("a"));
  const sessions = readIndex(configHome);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].session_uid, "ses-a");
  assert.equal(sessions[0].message_count, 0);
  assert.equal(sessions[0].compacted_upto, 0);
  assert.equal(sessions[0].mc_active, false);
  assert.ok(fs.existsSync(store.dir));
  assert.ok(store.dir.startsWith(path.join(contextRoot(configHome), "sessions")));
});

test("pushMessage: assigns 1-based seqs, persists JSONL, updates the index", () => {
  const store = SessionStore.create(configHome, record("a"));
  const m1 = store.pushMessage({ role: "user", content: "one" }, "h1", 5);
  const m2 = store.pushMessage({ role: "assistant", content: "two" }, "h2", 9);
  assert.equal(m1.seq, 1);
  assert.equal(m2.seq, 2);
  assert.equal(m2.role, "assistant");

  const lines = fs
    .readFileSync(store.messagesPath, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].content_hash, "h1");
  assert.equal(lines[1].approx_tokens, 9);

  assert.equal(findSession(configHome, "ses-a")?.message_count, 2);
});

test("resume: a fresh SessionStore(load) reads back messages, compartments, and turns", () => {
  const store = SessionStore.create(configHome, record("a"));
  store.pushMessage({ role: "user", content: "one" }, "h1", 5);
  store.pushMessage({ role: "assistant", content: "two" }, "h2", 9);
  store.addCompartment(compartment("c1", 1, 2));
  store.logTurn(1, {
    request_id: "req-1",
    mode: "prefix-extend",
    agent_tokens: 14,
    wire_tokens: 14,
    agent_body_sha: "x",
    wire_body_sha: "y",
    cache_stable: null,
    compartments: [],
  });

  const rec = findSession(configHome, "ses-a");
  assert.ok(rec);
  const resumed = new SessionStore(configHome, rec, true);
  assert.equal(resumed.rawMessages.length, 2);
  assert.equal(resumed.rawMessages[1].content_hash, "h2");
  assert.equal(resumed.frozenCompartments.length, 1);
  assert.equal(resumed.compactedUpto, 2);
  assert.equal(resumed.turnNumber, 1); // counter resumes across restarts
});

// ---------------------------------------------------------------------------
// JSONL durability details
// ---------------------------------------------------------------------------

test("readJsonl: a torn final line is skipped, mid-file corruption still throws", () => {
  const file = path.join(configHome, "torn.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ a: 1 })}\n${JSON.stringify({ a: 2 })}\n{"a": 3` );
  assert.deepEqual(readJsonl(file), [{ a: 1 }, { a: 2 }]);

  fs.writeFileSync(file, `${JSON.stringify({ a: 1 })}\nnot json\n${JSON.stringify({ a: 2 })}\n`);
  assert.throws(() => readJsonl(file));

  assert.deepEqual(readJsonl(path.join(configHome, "missing.jsonl")), []);
});

test("atomicWriteJson: leaves no temp files behind", () => {
  const file = path.join(configHome, "nested", "x.json");
  atomicWriteJson(file, { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ok: true });
  const leftovers = fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".tmp-"));
  assert.deepEqual(leftovers, []);
});

// ---------------------------------------------------------------------------
// Truncate / orphan
// ---------------------------------------------------------------------------

test("truncateTo: moved to orphaned.jsonl, never destroyed", () => {
  const store = SessionStore.create(configHome, record("a"));
  for (const [i, h] of ["h1", "h2", "h3", "h4"].entries()) {
    store.pushMessage({ role: "user", content: `m${i + 1}` }, h, 1);
  }
  store.truncateTo(2);
  assert.equal(store.rawMessages.length, 2);

  const orphaned = readJsonl<StoredMessage>(path.join(store.dir, "orphaned.jsonl"));
  assert.equal(orphaned.length, 2);
  assert.equal(orphaned[0].content_hash, "h3");

  // The durable transcript matches the truncation.
  const lines = readJsonl<StoredMessage>(store.messagesPath);
  assert.equal(lines.length, 2);
  assert.equal(findSession(configHome, "ses-a")?.message_count, 2);
});

test("truncateCompartmentsTo: compartments past the cut are orphaned", () => {
  const store = SessionStore.create(configHome, record("a"));
  store.addCompartment(compartment("c1", 1, 2));
  store.addCompartment(compartment("c2", 3, 4));
  store.truncateCompartmentsTo(2);
  assert.equal(store.frozenCompartments.length, 1);
  assert.equal(store.frozenCompartments[0].uid, "c1");
  assert.equal(store.compactedUpto, 2);

  const orphaned = readJsonl<Compartment>(path.join(store.dir, "orphaned.jsonl"));
  assert.equal(orphaned.length, 1);
  assert.equal(orphaned[0].uid, "c2");
});

// ---------------------------------------------------------------------------
// Purge (the only deletion path) + the cumulative ledger
// ---------------------------------------------------------------------------

test("purgeSession: removes the session but never the ledger's contribution", () => {
  const store = SessionStore.create(configHome, record("a"));
  const other = SessionStore.create(configHome, record("b"));
  store.pushMessage({ role: "user", content: "one" }, "h1", 5);
  other.pushMessage({ role: "user", content: "keep" }, "h1", 5);
  bumpStats(configHome, { turns: 3, agent_tokens: 30, wire_tokens: 30 });

  const result = purgeSession(configHome, "ses-a");
  assert.deepEqual(result, { removed: ["ses-a"], missing: [] });
  assert.equal(fs.existsSync(store.dir), false);
  assert.equal(readIndex(configHome).length, 1);
  assert.equal(readIndex(configHome)[0].session_uid, "ses-b");
  assert.ok(fs.existsSync(other.dir));

  // The ledger keeps the session's numbers and counts the purge.
  const stats = readStats(configHome);
  assert.equal(stats.turns, 3);
  assert.equal(stats.sessions_purged, 1);

  // Purging an unknown uid reports it as missing.
  const again = purgeSession(configHome, "ses-a");
  assert.deepEqual(again, { removed: [], missing: ["ses-a"] });
});

test("readStats: missing file = zeroed ledger; bumpStats merges cumulatively", () => {
  const zero = readStats(configHome);
  assert.equal(zero.turns, 0);
  assert.equal(zero.cache_busts, 0);

  bumpStats(configHome, { turns: 1, historian_calls: 2 });
  bumpStats(configHome, { turns: 1, cache_busts: 1 });
  const stats = readStats(configHome);
  assert.equal(stats.turns, 2);
  assert.equal(stats.historian_calls, 2);
  assert.equal(stats.cache_busts, 1);
});

// ---------------------------------------------------------------------------
// Registry helpers
// ---------------------------------------------------------------------------

test("markMcActive persists through the index", () => {
  const store = SessionStore.create(configHome, record("a"));
  assert.equal(findSession(configHome, "ses-a")?.mc_active, false);
  store.markMcActive();
  assert.equal(findSession(configHome, "ses-a")?.mc_active, true);
});

test("writeIndex / readIndex round-trip; findSession misses return null", () => {
  assert.equal(readIndex(configHome).length, 0);
  writeIndex(configHome, [record("x") as SessionRecord]);
  assert.equal(readIndex(configHome)[0].session_uid, "ses-x");
  assert.equal(findSession(configHome, "nope"), null);
});
