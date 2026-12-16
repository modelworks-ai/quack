/**
 * Tests for the `xrouter context` CLI handlers (src/bin.ts): list/show/
 * stats/purge driven directly against a temp config home.
 *
 * bin.ts auto-runs main() on import, so the module is imported behind
 * XROUTER_SKIP_MAIN (#3847) and the exported handlers are called
 * directly. xrouterDir() resolves XDG_CONFIG_HOME at call time (#3860),
 * so a temp config home redirects both the registry and the CLI reads.
 *
 * @module
 */

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

process.env.XROUTER_SKIP_MAIN = "1";
const bin = await import("../src/bin.js");

import { withTempConfigHome } from "./helpers.js";
import { SessionStore } from "../src/context/store.js";
import type { SessionRecord, TurnRecord } from "../src/context/types.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

/** The store's configHome convention: xrouterDir() = <XDG>/xrouter. */
function xrouterHome(dir: string): string {
  return path.join(dir, "xrouter");
}

function newRecord(uid: string): Omit<SessionRecord, "message_count" | "compacted_upto" | "mc_active"> {
  return {
    session_uid: uid,
    anchor_hash: `hash-${uid}`,
    model_id: "m",
    created_at: new Date().toISOString(),
    last_activity: new Date().toISOString(),
  };
}

function seededStore(dir: string, uid: string, messages = 3): SessionStore {
  const store = SessionStore.create(xrouterHome(dir), newRecord(uid));
  for (let i = 0; i < messages; i += 1) {
    store.pushMessage({ role: "user", content: `body ${i + 1}` }, `hash-${i + 1}`, 100);
  }
  return store;
}

function logOneTurn(store: SessionStore, turn: number): void {
  const record: Omit<TurnRecord, "turn" | "at"> = {
    request_id: `req-${turn}`,
    mode: "prefix-extend",
    agent_tokens: 300,
    wire_tokens: 300,
    agent_body_sha: "a".repeat(64),
    wire_body_sha: "a".repeat(64),
    cache_stable: true,
    compartments: [],
  };
  store.logTurn(turn, record);
}

/** Capture console.log (text and JSON paths both print through it). */
function captureLog(): { output(): string; restore(): void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  return { output: () => lines.join("\n"), restore: () => { console.log = orig; } };
}

/** Capture console.error, in case failures print diagnostics. */
function captureErr(): { output(): string; restore(): void } {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  return { output: () => lines.join("\n"), restore: () => { console.error = orig; } };
}

class ExitSignal extends Error {}

/** Replace process.exit so not-found / no-yes refusals don't kill the runner. */
function stubExit(): { codes(): number[]; restore(): void } {
  const codes: number[] = [];
  const orig = process.exit;
  process.exit = ((code?: number) => {
    codes.push(code ?? 0);
    throw new ExitSignal();
  }) as typeof process.exit;
  return { codes: () => codes, restore: () => { process.exit = orig; } };
}

// ---------------------------------------------------------------------------
// context list
// ---------------------------------------------------------------------------

test("context list: empty registry explains itself in text mode", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  try {
    await bin.cmdContextList();
    assert.match(log.output(), /No context sessions/);
    assert.match(log.output(), /context_optimizer router/);
  } finally {
    log.restore();
    cleanup();
  }
});

test("context list: empty registry emits [] in json mode", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    await bin.cmdContextList();
    assert.deepEqual(JSON.parse(log.output()), []);
  } finally {
    resetGlobalFlags();
    log.restore();
    cleanup();
  }
});

test("context list: lists seeded sessions with counts in json mode", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    seededStore(dir, "ses-alpha", 3);
    const second = seededStore(dir, "ses-beta", 5);
    second.markMcActive();
    await bin.cmdContextList();
    const sessions = JSON.parse(log.output()) as Array<{
      session_uid: string;
      message_count: number;
      mc_active: boolean;
    }>;
    assert.equal(sessions.length, 2);
    const alpha = sessions.find((s) => s.session_uid === "ses-alpha");
    const beta = sessions.find((s) => s.session_uid === "ses-beta");
    assert.ok(alpha);
    assert.equal(alpha.message_count, 3);
    assert.equal(alpha.mc_active, false);
    assert.ok(beta);
    assert.equal(beta.message_count, 5);
    assert.equal(beta.mc_active, true);
  } finally {
    resetGlobalFlags();
    log.restore();
    cleanup();
  }
});

test("context list: text mode includes the session uid", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  try {
    seededStore(dir, "ses-alpha", 1);
    await bin.cmdContextList();
    assert.ok(log.output().includes("ses-alpha"));
  } finally {
    log.restore();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// context show
// ---------------------------------------------------------------------------

test("context show: unknown uid exits 1", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const err = captureErr();
  const exit = stubExit();
  try {
    await assert.rejects(bin.cmdContextShow("ses-missing", {}), ExitSignal);
    assert.deepEqual(exit.codes(), [1]);
    assert.match(err.output(), /not found/);
  } finally {
    exit.restore();
    err.restore();
    cleanup();
  }
});

test("context show: json mode emits the record and compartments", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    seededStore(dir, "ses-alpha", 4);
    await bin.cmdContextShow("ses-alpha", {});
    const shown = JSON.parse(log.output()) as {
      session: { session_uid: string; message_count: number; compacted_upto: number };
      compartments: unknown[];
    };
    assert.equal(shown.session.session_uid, "ses-alpha");
    assert.equal(shown.session.message_count, 4);
    assert.equal(shown.session.compacted_upto, 0);
    assert.deepEqual(shown.compartments, []);
  } finally {
    resetGlobalFlags();
    log.restore();
    cleanup();
  }
});

test("context show --turn: prints one logged turn in json mode", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    const store = seededStore(dir, "ses-alpha", 2);
    logOneTurn(store, 1);
    logOneTurn(store, 2);
    await bin.cmdContextShow("ses-alpha", { turn: 2 });
    const rec = JSON.parse(log.output()) as TurnRecord;
    assert.equal(rec.turn, 2);
    assert.equal(rec.request_id, "req-2");
    assert.equal(rec.mode, "prefix-extend");
    assert.equal(rec.cache_stable, true);
    assert.equal(rec.wire_tokens, 300);
  } finally {
    resetGlobalFlags();
    log.restore();
    cleanup();
  }
});

test("context show --turn: a turn that was never logged exits 1", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const exit = stubExit();
  try {
    seededStore(dir, "ses-alpha", 2);
    await assert.rejects(bin.cmdContextShow("ses-alpha", { turn: 7 }), ExitSignal);
    assert.deepEqual(exit.codes(), [1]);
  } finally {
    exit.restore();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// context stats
// ---------------------------------------------------------------------------

test("context stats: missing ledger reads as zeroed in json mode", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    await bin.cmdContextStats();
    const stats = JSON.parse(log.output()) as Record<string, number | string>;
    assert.equal(stats.turns, 0);
    assert.equal(stats.cache_stable_turns, 0);
    assert.equal(stats.historian_calls, 0);
    assert.equal(stats.sessions_purged, 0);
    assert.equal(stats.tokens_saved, 0);
  } finally {
    resetGlobalFlags();
    log.restore();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// context purge
// ---------------------------------------------------------------------------

test("context purge: refuses without --yes and deletes nothing", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const err = captureErr();
  const exit = stubExit();
  try {
    seededStore(dir, "ses-alpha", 2);
    await assert.rejects(bin.cmdContextPurge("ses-alpha", {}), ExitSignal);
    assert.deepEqual(exit.codes(), [1]);
    assert.match(err.output(), /--yes/);
    // The session survives.
    const stillThere = await (async () => {
      const log = captureLog();
      setGlobalFlags({ json: true });
      try {
        await bin.cmdContextList();
        return JSON.parse(log.output()) as Array<{ session_uid: string }>;
      } finally {
        resetGlobalFlags();
        log.restore();
      }
    })();
    assert.equal(stillThere.length, 1);
  } finally {
    exit.restore();
    err.restore();
    cleanup();
  }
});

test("context purge --yes: removes the session, keeps the ledger counting", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  try {
    seededStore(dir, "ses-alpha", 2);
    await bin.cmdContextPurge("ses-alpha", { yes: true });
    assert.match(log.output(), /Purged context session ses-alpha/);

    setGlobalFlags({ json: true });
    log.restore();
    const freshLog = captureLog();
    try {
      await bin.cmdContextList();
      assert.deepEqual(JSON.parse(freshLog.output()), []);
      freshLog.restore();
      const statsLog = captureLog();
      await bin.cmdContextStats();
      const stats = JSON.parse(statsLog.output()) as Record<string, number>;
      assert.equal(stats.sessions_purged, 1);
      statsLog.restore();
    } finally {
      resetGlobalFlags();
      freshLog.restore();
    }
  } finally {
    log.restore();
    cleanup();
  }
});

test("context purge --yes: an unknown uid exits 1 and purges nothing", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const exit = stubExit();
  try {
    seededStore(dir, "ses-alpha", 1);
    await assert.rejects(bin.cmdContextPurge("ses-ghost", { yes: true }), ExitSignal);
    assert.deepEqual(exit.codes(), [1]);
    const log = captureLog();
    setGlobalFlags({ json: true });
    try {
      await bin.cmdContextList();
      const sessions = JSON.parse(log.output()) as Array<{ session_uid: string }>;
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].session_uid, "ses-alpha");
    } finally {
      resetGlobalFlags();
      log.restore();
    }
  } finally {
    exit.restore();
    cleanup();
  }
});

test("context purge --all: loops every session; empty registry is a no-op", async () => {
  const { dir, cleanup } = withTempConfigHome();
  const log = captureLog();
  try {
    // Empty registry first: no exit, friendly line.
    await bin.cmdContextPurge("ignored", { all: true, yes: true });
    assert.match(log.output(), /No context sessions to purge/);

    seededStore(dir, "ses-alpha", 1);
    seededStore(dir, "ses-beta", 1);
    log.restore();
    const purgeLog = captureLog();
    try {
      await bin.cmdContextPurge("ignored", { all: true, yes: true });
      assert.match(purgeLog.output(), /Purged 2 context session/);
    } finally {
      purgeLog.restore();
    }

    const listLog = captureLog();
    setGlobalFlags({ json: true });
    try {
      await bin.cmdContextList();
      assert.deepEqual(JSON.parse(listLog.output()), []);
    } finally {
      resetGlobalFlags();
      listLog.restore();
    }
  } finally {
    log.restore();
    cleanup();
  }
});
