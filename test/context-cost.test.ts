/**
 * Tests for `xrouter context cost` (src/bin.ts): wallet reconciliation of
 * one session — run-uid joins across upstream.jsonl / compartments.jsonl,
 * turn + historian spend, and net optimizer savings.
 *
 * bin.ts auto-runs main() on import, so the module is imported behind
 * XROUTER_SKIP_MAIN (#3847) and the exported handler is called directly.
 * The wallet API is stubbed with mockFetch, matching wallet.test.ts; the
 * API base is redirected via XROUTER_API_BASE (getApiBase() env precedence),
 * also matching wallet.test.ts.
 *
 * Wallet fixtures are dated in the FUTURE relative to the local records:
 * turns.jsonl / upstream.jsonl / compartments.jsonl are stamped "now" when
 * seeded, and the scan early-breaks on the first row older than the
 * session's oldest local record — past-dated rows would break the scan
 * before any join happens.
 *
 * @module
 */

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

process.env.XROUTER_SKIP_MAIN = "1";
const bin = await import("../src/bin.js");

import { mockFetch, withTempConfigHome, type MockResponse } from "./helpers.js";
import { saveCredentials } from "../src/auth.js";
import type { Credentials } from "../src/types.js";
import { SessionStore } from "../src/context/store.js";
import type {
  Compartment,
  SessionRecord,
  TurnRecord,
} from "../src/context/types.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

/** The store's configHome convention: xrouterDir() = <XDG>/xrouter. */
function xrouterHome(dir: string): string {
  return path.join(dir, "xrouter");
}

const testCreds: Credentials = {
  access_token: "tok_test",
  refresh_token: "refresh_test",
  expires_at: 9999999999,
  token_type: "Bearer",
  user_uid: "usr-test",
  api_base: "http://cost.test",
};

/**
 * Isolated config home + logged-in user. Sets XROUTER_API_BASE so the
 * bare `getApiBase()` in cmdContextCost hits the mock instead of the
 * production default base (wallet.test.ts does the same).
 */
function setupLoggedIn(): { dir: string; cleanup: () => void } {
  const { dir, cleanup } = withTempConfigHome();
  const prevEnv = process.env.XROUTER_API_BASE;
  process.env.XROUTER_API_BASE = "http://cost.test";
  saveCredentials(testCreds);
  return {
    dir,
    cleanup: () => {
      if (prevEnv === undefined) delete process.env.XROUTER_API_BASE;
      else process.env.XROUTER_API_BASE = prevEnv;
      cleanup();
    },
  };
}

function envelope(payload: unknown, meta?: unknown): MockResponse {
  return { json: { status: "ok", status_code: 200, payload, meta } };
}

function newRecord(uid: string): Omit<
  SessionRecord,
  "message_count" | "compacted_upto" | "mc_active"
> {
  return {
    session_uid: uid,
    anchor_hash: `hash-${uid}`,
    model_id: "m",
    created_at: new Date().toISOString(),
    last_activity: new Date().toISOString(),
  };
}

function seedStore(dir: string, uid: string): SessionStore {
  const store = SessionStore.create(xrouterHome(dir), newRecord(uid));
  for (let i = 0; i < 3; i += 1) {
    store.pushMessage({ role: "user", content: `body ${i + 1}` }, `hash-${i + 1}`, 100);
  }
  return store;
}

function logTurn(
  store: SessionStore,
  turn: number,
  opts: {
    mode: TurnRecord["mode"];
    agentTokens: number;
    wireTokens: number;
    /** Served compartments — non-empty marks the turn as spliced. */
    compartments?: TurnRecord["compartments"];
  },
): void {
  const record: Omit<TurnRecord, "turn" | "at"> = {
    request_id: `req-${turn}`,
    mode: opts.mode,
    agent_tokens: opts.agentTokens,
    wire_tokens: opts.wireTokens,
    agent_body_sha: "a".repeat(64),
    wire_body_sha: "a".repeat(64),
    cache_stable: true,
    compartments: opts.compartments ?? [],
  };
  store.logTurn(turn, record);
}

function logUpstream(
  store: SessionStore,
  turn: number,
  opts: { runUid: string | null; ttfb: number | null; total: number },
): void {
  store.logUpstream({
    request_id: `req-${turn}`,
    ttfb_ms: opts.ttfb,
    total_ms: opts.total,
    circuit_run_uid: opts.runUid,
    status: 200,
  });
}

function addCompartment(store: SessionStore, runUid: string): void {
  const compartment: Compartment = {
    uid: `comp-${runUid}`,
    start_seq: 0,
    end_seq: 3,
    episode_type: "test",
    importance: 50,
    tiers: { p1: "t1", p2: "t2", p3: "t3", p4: "t4" },
    created_at: new Date().toISOString(),
    created_turn: 3,
    historian_in_tokens: 100,
    historian_out_tokens: 50,
    historian_run_uid: runUid,
  };
  store.addCompartment(compartment);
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

/** Replace process.exit so not-found doesn't kill the runner. */
function stubExit(): { codes(): number[]; restore(): void } {
  const codes: number[] = [];
  const orig = process.exit;
  process.exit = ((code?: number) => {
    codes.push(code ?? 0);
    throw new ExitSignal();
  }) as typeof process.exit;
  return { codes: () => codes, restore: () => { process.exit = orig; } };
}

const TURN_RUN_UID = "crun-turn-0001";
const TURN_RUN_UID_2 = "crun-turn-0002";
const HISTORIAN_RUN_UID = "crun-hist-0001";
const UNRELATED_RUN_UID = "crun-other-9999";

/** A served-compartment entry — non-empty `compartments` marks a spliced turn. */
const SERVED_COMPARTMENT: TurnRecord["compartments"] = [
  { uid: "comp-1", tier: "p1", range: [1, 2] },
];

function seededCostSession(dir: string): SessionStore {
  const store = seedStore(dir, "ses-cost");
  logTurn(store, 1, { mode: "passthrough", agentTokens: 3000, wireTokens: 3000 });
  // Turn 2 served one compartment, so it is genuinely spliced — its 3.5s
  // belongs in the spliced bucket, turn 1's 12s in the passthrough bucket.
  logTurn(store, 2, {
    mode: "prefix-extend",
    agentTokens: 9000,
    wireTokens: 6000,
    compartments: SERVED_COMPARTMENT,
  });
  logUpstream(store, 1, { runUid: TURN_RUN_UID, ttfb: 800, total: 12000 });
  logUpstream(store, 2, { runUid: TURN_RUN_UID_2, ttfb: 500, total: 3500 });
  addCompartment(store, HISTORIAN_RUN_UID);
  return store;
}

/**
 * Wallet rows dated in the future (newest first, matching the API's desc
 * order) so the scan never hits its early-break before the join.
 */
function walletRows(): Array<Record<string, unknown>> {
  const now = new Date();
  const iso = (minutesFromNow: number) =>
    new Date(now.getTime() + minutesFromNow * 60_000).toISOString();
  return [
    {
      uid: "uwt-cccccccccccccccccccccccc",
      description: "Unrelated circuit run",
      transaction_type: "TRANSACTION_CREDIT_DEBIT",
      credits: 0.9,
      circuit_run_uid: UNRELATED_RUN_UID,
      created_at: iso(30),
    },
    {
      uid: "uwt-bbbbbbbbbbbbbbbbbbbbbbbb",
      description: "Historian compaction",
      transaction_type: "TRANSACTION_CREDIT_DEBIT",
      credits: "0.03",
      circuit_run_uid: HISTORIAN_RUN_UID,
      created_at: iso(25),
    },
    {
      uid: "uwt-aaaaaaaaaaaaaaaaaaaaaaaa",
      description: "Circuit run",
      transaction_type: "TRANSACTION_CREDIT_DEBIT",
      credits: 0.06,
      circuit_run_uid: TURN_RUN_UID,
      created_at: iso(20),
    },
    {
      uid: "uwt-dddddddddddddddddddddddd",
      description: "Circuit run",
      transaction_type: "TRANSACTION_CREDIT_DEBIT",
      credits: 0.04,
      circuit_run_uid: TURN_RUN_UID_2,
      created_at: iso(15),
    },
  ];
}

// ---------------------------------------------------------------------------
// not found
// ---------------------------------------------------------------------------

test("context cost: unknown session exits 1 with a registry hint", async () => {
  const { dir, cleanup } = setupLoggedIn();
  const log = captureLog();
  const err = captureErr();
  const exit = stubExit();
  try {
    await assert.rejects(bin.cmdContextCost("ses-missing"), ExitSignal);
    assert.deepEqual(exit.codes(), [1]);
    assert.match(err.output(), /ses-missing not found/);
    assert.match(err.output(), /Registry location:/);
  } finally {
    exit.restore();
    err.restore();
    log.restore();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// text mode
// ---------------------------------------------------------------------------

test("context cost: reconciles turns, historian, and net savings", async () => {
  const { dir, cleanup } = setupLoggedIn();
  seededCostSession(dir);
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope(walletRows(), {
      total_count: 4,
      page: 1,
      limit: 100,
    }),
  });
  const log = captureLog();
  try {
    await bin.cmdContextCost("ses-cost");
    const out = log.output();
    assert.match(out, /Session\s+ses-cost/);
    assert.match(out, /Turns\s+2 \(2 with upstream timing\)/);
    // 0.06 + 0.04 turn debits.
    assert.match(out, /Turn Spend\s+0\.1 credits \(2 wallet debit/);
    assert.match(out, /Historian Spend\s+0\.03 credits \(1 compartment/);
    assert.match(out, /Total xRouter Cost\s+0\.13 credits/);
    // wire=9000 tokens for 0.1 credits → 0.011111 per 1K.
    assert.match(out, /Wire Tokens\s+9000 \(0\.0111 credits\/1K\)/);
    // saved=3000 → 0.033333 est; net = 0.0333 − 0.03 ≈ 0.0033.
    assert.match(out, /Est\. Saved\s+0\.0333 credits/);
    assert.match(out, /Net \(Saved − Historian\)\s+0\.0033 credits/);
    // ttfb avg (800+500)/2=650ms; spliced 3.5s; passthrough 12s.
    assert.match(out, /ttfb 0\.65s, spliced total 3\.50s, passthrough total 12\.00s/);
    assert.equal(mock.calls.length, 1);
    // Unrelated run uid must not be billed to this session.
    assert.ok(!out.includes(String(0.9)));
  } finally {
    log.restore();
    mock.cleanup();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// JSON mode
// ---------------------------------------------------------------------------

test("context cost: JSON mode emits the full reconciliation object", async () => {
  const { dir, cleanup } = setupLoggedIn();
  seededCostSession(dir);
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope(walletRows(), {
      total_count: 4,
      page: 1,
      limit: 100,
    }),
  });
  const log = captureLog();
  try {
    setGlobalFlags({ json: true });
    await bin.cmdContextCost("ses-cost");
    const parsed = JSON.parse(log.output()) as Record<string, unknown>;
    assert.equal(parsed.session_uid, "ses-cost");
    assert.equal(parsed.turn_credits, 0.1);
    assert.equal(parsed.historian_credits, 0.03);
    assert.equal(parsed.total_credits, 0.13);
    assert.equal(parsed.agent_tokens, 12000);
    assert.equal(parsed.wire_tokens, 9000);
    assert.equal(parsed.tokens_saved, 3000);
    assert.equal(parsed.credits_per_1k_tokens, 0.1 / 9);
    assert.equal(parsed.est_saved_credits, 0.1 / 3);
    assert.equal(parsed.net_saved_credits, 0.1 / 3 - 0.03);
    assert.equal(parsed.avg_ttfb_ms, 650);
    assert.equal(parsed.spliced_turns, 1);
    assert.equal(parsed.aligned_turns, 0);
    assert.equal(parsed.passthrough_turns, 1);
    assert.equal(parsed.avg_spliced_total_ms, 3500);
    assert.equal(parsed.avg_aligned_total_ms, null);
    assert.equal(parsed.avg_passthrough_total_ms, 12000);
    assert.equal(parsed.wallet_rows_scanned, 4);
  } finally {
    resetGlobalFlags();
    log.restore();
    mock.cleanup();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// latency buckets
// ---------------------------------------------------------------------------

test("context cost: latency splits spliced / aligned / passthrough by served compartments", async () => {
  const { dir, cleanup } = setupLoggedIn();
  const store = seedStore(dir, "ses-latency");
  // Three optimizer-identical token totals; the split comes only from the
  // turn's mode + served-compartments fields.
  logTurn(store, 1, { mode: "prefix-extend", agentTokens: 1000, wireTokens: 1000 });
  logTurn(store, 2, {
    mode: "prefix-extend",
    agentTokens: 1000,
    wireTokens: 400,
    compartments: SERVED_COMPARTMENT,
  });
  logTurn(store, 3, { mode: "passthrough", agentTokens: 1000, wireTokens: 1000 });
  logUpstream(store, 1, { runUid: null, ttfb: 100, total: 4000 });
  logUpstream(store, 2, { runUid: null, ttfb: 200, total: 2000 });
  logUpstream(store, 3, { runUid: null, ttfb: 300, total: 8000 });
  // An upstream row with no matching turn record must land in no bucket.
  logUpstream(store, 99, { runUid: null, ttfb: null, total: 60000 });
  // No run uids → the wallet is never queried.
  const mock = mockFetch({ "GET /api/wallets/transactions": envelope([], {}) });
  const log = captureLog();
  try {
    await bin.cmdContextCost("ses-latency");
    const out = log.output();
    assert.match(out, /Turns\s+3 \(4 with upstream timing\)/);
    // ttfb avg (100+200+300)/3 = 200ms; unjoined row has ttfb null so it
    // does not disturb the average either.
    assert.match(
      out,
      /ttfb 0\.20s, spliced total 2\.00s, aligned total 4\.00s, passthrough total 8\.00s/,
    );
    // The unjoined row's 60s must not leak into any bucket.
    assert.ok(!out.includes("60.00s"));
    assert.equal(mock.calls.length, 0);
  } finally {
    log.restore();
    mock.cleanup();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// no run uids / no matching debits
// ---------------------------------------------------------------------------

test("context cost: without run uids it skips the wallet and says so", async () => {
  const { dir, cleanup } = setupLoggedIn();
  const store = seedStore(dir, "ses-bare");
  logTurn(store, 1, { mode: "prefix-extend", agentTokens: 500, wireTokens: 500 });
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope([], {}),
  });
  const log = captureLog();
  try {
    await bin.cmdContextCost("ses-bare");
    const out = log.output();
    assert.match(out, /Turn Spend\s+0 credits/);
    assert.match(out, /Net\s+—/);
    assert.match(out, /No run uids recorded yet/);
    assert.equal(mock.calls.length, 0);
  } finally {
    log.restore();
    mock.cleanup();
    cleanup();
  }
});

test("context cost: unmatched run uids get a scanned-rows footnote", async () => {
  const { dir, cleanup } = setupLoggedIn();
  const store = seedStore(dir, "ses-unmatched");
  logTurn(store, 1, { mode: "prefix-extend", agentTokens: 1000, wireTokens: 900 });
  logUpstream(store, 1, { runUid: "crun-not-in-wallet", ttfb: 100, total: 2000 });
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope(
      [
        {
          uid: "uwt-ffffffffffffffffffffffff",
          description: "Someone else's run",
          transaction_type: "TRANSACTION_CREDIT_DEBIT",
          credits: 1,
          circuit_run_uid: "crun-a-different-run",
          // Future-dated so the scan reaches it instead of early-breaking.
          created_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        },
      ],
      { total_count: 1, page: 1, limit: 100 },
    ),
  });
  const log = captureLog();
  try {
    await bin.cmdContextCost("ses-unmatched");
    const out = log.output();
    assert.match(out, /Turn Spend\s+0 credits/);
    assert.match(out, /No wallet debits matched this session's 1 run uid\(s\) \(1 row\(s\) scanned\)/);
  } finally {
    log.restore();
    mock.cleanup();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// paging + early stop
// ---------------------------------------------------------------------------

test("context cost: pages the wallet and stops before the session began", async () => {
  const { dir, cleanup } = setupLoggedIn();
  // Session whose turns are logged "now"; page 1 is entirely newer than the
  // session (future-dated filler), page 2 opens with the session's own
  // matching row, and page 2's remaining rows predate the session — so the
  // scan must stop before page 3.
  const store = seedStore(dir, "ses-page");
  logTurn(store, 1, { mode: "prefix-extend", agentTokens: 1000, wireTokens: 800 });
  logUpstream(store, 1, { runUid: TURN_RUN_UID, ttfb: 100, total: 2000 });

  const now = new Date();
  const iso = (minutesFromNow: number) =>
    new Date(now.getTime() + minutesFromNow * 60_000).toISOString();

  // Page 1: a FULL page (100 rows = the page limit) of future-dated fillers
  // (desc, +200..+101 minutes) — full pages force the scan to page 2.
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    uid: `uwt-p1${i}aaaaaaaaaaaaaaaaaaaaaa`,
    description: "Circuit run",
    transaction_type: "TRANSACTION_CREDIT_DEBIT",
    credits: 0.001,
    circuit_run_uid: `crun-p1-${i}`,
    created_at: iso(200 - i),
  }));
  const targetRow = {
    uid: "uwt-targetaaaaaaaaaaaaaaaaaaa",
    description: "Circuit run",
    transaction_type: "TRANSACTION_CREDIT_DEBIT",
    credits: 0.05,
    circuit_run_uid: TURN_RUN_UID,
    created_at: iso(50),
  };
  // Page 2: the target row first, then 99 rows that predate the session
  // (−10,000 minutes) — the first of those triggers the early break, so
  // page 3 (total_count says 250 exist) must never be requested.
  const page2 = [
    targetRow,
    ...Array.from({ length: 99 }, (_, i) => ({
      uid: `uwt-p2${i}aaaaaaaaaaaaaaaaaaaaaa`,
      description: "Circuit run",
      transaction_type: "TRANSACTION_CREDIT_DEBIT",
      credits: 0.001,
      circuit_run_uid: `crun-p2-${i}`,
      created_at: iso(-10_000 - i),
    })),
  ];

  let calls = 0;
  const mock = mockFetch({
    "GET /api/wallets/transactions": (req: Request): MockResponse => {
      calls += 1;
      const n = new URL(req.url).searchParams.get("page") ?? "1";
      return envelope(
        n === "1" ? page1 : page2,
        { total_count: 250, page: Number(n), limit: 100 },
      );
    },
  });
  const log = captureLog();
  try {
    await bin.cmdContextCost("ses-page");
    const out = log.output();
    // 0.05 from the target row (matched on page 2, counted once).
    assert.match(out, /Turn Spend\s+0\.05 credits/);
    // Page 3 must never be requested: page 2's second row predates the session.
    assert.ok(calls <= 2, `expected at most 2 wallet pages, got ${calls}`);
  } finally {
    log.restore();
    mock.cleanup();
    cleanup();
  }
});
