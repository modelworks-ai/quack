import { test } from "node:test";
import assert from "node:assert/strict";
import stream from "node:stream";
import { Command } from "commander";

import { saveCredentials } from "../src/auth.js";
import { registerWalletCommand, walletCheckStep } from "../src/wallet.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";
import type { Credentials } from "../src/types.js";
import { mockFetch, withTempConfigHome, type MockResponse } from "./helpers.js";

const testCreds: Credentials = {
  access_token: "tok_test",
  refresh_token: "refresh_test",
  expires_at: 9999999999,
  token_type: "Bearer",
  user_uid: "usr-test",
  api_base: "http://wallet.test",
};

/** Wire up an isolated config home + API base with a logged-in user. */
function setupLoggedIn(): { cleanup: () => void } {
  const config = withTempConfigHome();
  saveCredentials(testCreds);
  const prevEnv = process.env.XROUTER_API_BASE;
  process.env.XROUTER_API_BASE = "http://wallet.test";
  return {
    cleanup: () => {
      if (prevEnv === undefined) delete process.env.XROUTER_API_BASE;
      else process.env.XROUTER_API_BASE = prevEnv;
      config.cleanup();
    },
  };
}

/** Wire up an isolated config home with nobody logged in. */
function setupLoggedOut(): { cleanup: () => void } {
  const config = withTempConfigHome();
  const prevEnv = process.env.XROUTER_API_BASE;
  process.env.XROUTER_API_BASE = "http://wallet.test";
  return {
    cleanup: () => {
      if (prevEnv === undefined) delete process.env.XROUTER_API_BASE;
      else process.env.XROUTER_API_BASE = prevEnv;
      config.cleanup();
    },
  };
}

/** Capture console.log output. */
function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => { console.log = orig; } };
}

/** Replace process.stdin with a PassThrough carrying canned input. */
function withStdinInput(data: string): { restore: () => void } {
  const descriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const input = new stream.PassThrough();
  input.write(data);
  input.end();
  Object.defineProperty(process, "stdin", {
    value: input,
    configurable: true,
  });
  return {
    restore: () => {
      if (descriptor) Object.defineProperty(process, "stdin", descriptor);
    },
  };
}

/** Strip ANSI color codes so output assertions are readable. */
const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

/** Envelope-wrap a payload the way the API does. */
function envelope(payload: unknown, meta?: unknown): MockResponse {
  return { json: { status: "ok", status_code: 200, payload, meta } };
}

/** Build a commander program with the wallet namespace registered. */
function walletProgram(): Command {
  const program = new Command();
  registerWalletCommand(program);
  return program;
}

// ---------------------------------------------------------------------------
// walletCheckStep (xrouter init step)
// ---------------------------------------------------------------------------

test("walletCheckStep: prints a ✓ step with the balance when funded", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/user/wallet": envelope({ credits: "12.5", overrage: "0", earnings: "1.25" }),
  });
  const log = captureLog();
  try {
    await walletCheckStep();
    const out = plain(log.lines.join("\n"));
    assert.match(out, /✓/);
    assert.match(out, /wallet has credits/);
    assert.match(out, /12\.5 credits/);
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("walletCheckStep: 404 means no wallet — warns and hints reload", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/user/wallet": { status: 404, json: { status: "error" } },
  });
  const log = captureLog();
  try {
    await walletCheckStep();
    const out = plain(log.lines.join("\n"));
    assert.match(out, /no credits/);
    assert.match(out, /xrouter wallet reload/);
    assert.doesNotMatch(out, /✓/);
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("walletCheckStep: bows out with a note when there is no token", async () => {
  const config = setupLoggedOut();
  const log = captureLog();
  try {
    await walletCheckStep();
    const out = plain(log.lines.join("\n"));
    assert.match(out, /log in to check/);
  } finally {
    log.restore();
    config.cleanup();
  }
});

// ---------------------------------------------------------------------------
// xrouter wallet balance
// ---------------------------------------------------------------------------

test("wallet balance: renders credits, overrage, and earnings", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/user/wallet": envelope({
      credits: 42,
      overrage: "1.5",
      earnings: "0.25",
    }),
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet", "balance"], { from: "user" });
    const out = plain(log.lines.join("\n"));
    assert.match(out, /Credits\s+42/);
    assert.match(out, /Overage\s+1\.5/);
    assert.match(out, /Earnings\s+0\.25/);
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet balance: 404 renders zero credits and the reload hint", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/user/wallet": { status: 404, json: { status: "error" } },
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet"], { from: "user" });
    const out = plain(log.lines.join("\n"));
    assert.match(out, /Credits\s+0/);
    assert.match(out, /no credits/);
    assert.match(out, /xrouter wallet reload/);
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

// ---------------------------------------------------------------------------
// xrouter wallet transactions
// ---------------------------------------------------------------------------

test("wallet transactions: renders rows and the pagination footer", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope(
      [
        {
          uid: "uwt-aaaaaaaaaaaaaaaaaaaaaaaa",
          description: "Credit pack purchase",
          transaction_type: "CREDIT",
          credits: "20",
          created_at: "2026-12-14T01:02:03Z",
        },
        {
          uid: "uwt-bbbbbbbbbbbbbbbbbbbbbbbb",
          description: "Circuit run",
          transaction_type: "TRANSACTION_CREDIT_DEBIT",
          credits: 0.05,
          circuit_uid: "c-test",
          created_at: "2026-12-13T09:00:00Z",
        },
      ],
      { total_count: 2, page: 1, limit: 10 },
    ),
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet", "transactions"], { from: "user" });
    const out = plain(log.lines.join("\n"));
    // The lean table: Date | Txn Id | Type | Credits.
    assert.match(out, /2026-12-14\s+uwt-aaaaaaaaaaaaaaaaaaaaaaaa\s+CREDIT\s+\+20/);
    assert.match(
      out,
      /2026-12-13\s+uwt-bbbbbbbbbbbbbbbbbbbbbbbb\s+TRANSACTION_CREDIT_DEBIT\s+-0\.05/,
    );
    // Description moved out of the table into describe.
    assert.ok(!out.includes("Credit pack purchase"));
    assert.ok(!out.includes("Circuit run"));
    assert.ok(!out.includes("c-test"));
    assert.match(out, /2 transactions — page 1 of 1/);
    assert.match(out, /xrouter wallet transactions describe/);
    assert.equal(mock.calls.length, 1);
    assert.ok(!mock.calls[0].url.includes("transaction_type"));
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet transactions: empty history prints a friendly line", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope([], { total_count: 0, page: 1, limit: 10 }),
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet", "transactions"], { from: "user" });
    assert.match(plain(log.lines.join("\n")), /No transactions found/);
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet transactions: --type DEBIT maps to the API enum", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope([], { total_count: 0, page: 1, limit: 10 }),
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(
      ["wallet", "transactions", "--type", "debit"],
      { from: "user" },
    );
    assert.equal(mock.calls.length, 1);
    assert.match(mock.calls[0].url, /transaction_type=TRANSACTION_CREDIT_DEBIT/);
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

// ---------------------------------------------------------------------------
// xrouter wallet transactions describe
// ---------------------------------------------------------------------------

test("wallet transactions describe: renders full details for a run deduction", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions/uwt-jdzem58pej7pk9z150f6kapq": envelope({
      uid: "uwt-jdzem58pej7pk9z150f6kapq",
      description: "Circuit run deduction",
      transaction_type: "TRANSACTION_CREDIT_DEBIT",
      credits: "0.000468",
      circuit_name: "deepseek-v41-flash",
      circuit_uid: "cv-test",
      circuit_version_uid: "cv-gztzpvt2xnze1yzf",
      circuit_run_uid: "cr-xqavz7hle9r66rmaid94drla",
      run_state: "COMPLETED",
      owner_username: "openscale",
      tags: [],
      created_at: "2026-12-14T12:34:56.789Z",
    }),
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(
      ["wallet", "transactions", "describe", "uwt-jdzem58pej7pk9z150f6kapq"],
      { from: "user" },
    );
    const out = plain(log.lines.join("\n"));
    assert.match(out, /Transaction uwt-jdzem58pej7pk9z150f6kapq/);
    assert.match(out, /Circuit run deduction/);
    assert.match(out, /-0\.000468/);
    assert.match(out, /2026-12-14 12:34:56 UTC/);
    assert.match(out, /deepseek-v41-flash \(cv-test\)/);
    assert.match(out, /Circuit version\s+cv-gztzpvt2xnze1yzf/);
    assert.match(out, /cr-xqavz7hle9r66rmaid94drla \(COMPLETED\)/);
    assert.match(out, /Owner\s+openscale/);
    assert.equal(mock.calls.length, 1);
    assert.ok(
      mock.calls[0].url.endsWith("/api/wallets/transactions/uwt-jdzem58pej7pk9z150f6kapq"),
    );
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet transactions describe: renders a top-up without circuit rows", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions/uwt-cccccccccccccccccccccccc": envelope({
      uid: "uwt-cccccccccccccccccccccccc",
      description: "Credit pack purchase",
      transaction_type: "CREDIT",
      credits: "20",
      created_at: "2026-12-14T01:02:03Z",
    }),
  });
  const log = captureLog();
  try {
    await walletProgram().parseAsync(
      ["wallet", "transactions", "describe", "uwt-cccccccccccccccccccccccc"],
      { from: "user" },
    );
    const out = plain(log.lines.join("\n"));
    assert.match(out, /Credit \(top-up\)/);
    assert.match(out, /\+20/);
    assert.match(out, /Credit pack purchase/);
    assert.ok(!out.includes("Circuit"));
    assert.ok(!out.includes("Circuit version"));
    assert.ok(!out.includes("Run "));
  } finally {
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet transactions describe: missing or foreign uid → friendly 404", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions/uwt-missing": { status: 404, json: { status: "error" } },
  });
  const log = captureLog();
  const origErr = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await walletProgram().parseAsync(
      ["wallet", "transactions", "describe", "uwt-missing"],
      { from: "user" },
    );
    const out = plain(lines.join("\n"));
    assert.match(out, /No transaction found for "uwt-missing"/);
    assert.equal(process.exitCode, 1);
  } finally {
    console.error = origErr;
    log.restore();
    mock.cleanup();
    config.cleanup();
    process.exitCode = 0;
  }
});

test("wallet transactions describe: requires a uid argument", async () => {
  // exitOverride turns commander's exit(1) into a thrown error, which
  // node:test can observe. The argument error is raised on the nested
  // `describe` subcommand, so the override must reach every level.
  const program = walletProgram();
  const arm = (cmd: Command): void => {
    cmd.exitOverride();
    for (const child of cmd.commands) arm(child);
  };
  arm(program);
  await assert.rejects(
    program.parseAsync(["wallet", "transactions", "describe"], { from: "user" }),
    /missing required argument/,
  );
});

// ---------------------------------------------------------------------------
// xrouter wallet reload
// ---------------------------------------------------------------------------

const packsPayload = [
  { product_id: "prod_x", amount_cents: 2000, credits: 20, currency: "usd" },
];

test("wallet reload: charges the saved default card headlessly", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/buy-credits": envelope(packsPayload),
    "GET /api/wallets/payment-methods": envelope([
      {
        uid: "pm1",
        card_brand: "Visa",
        card_last4: "4242",
        is_default: true,
      },
    ]),
    "POST /api/wallets/buy-credits": envelope({
      message: "ok",
      credits: 45,
      credits_granted: 20,
      bonus_granted: 5,
    }),
    "GET /api/user/wallet": envelope({ credits: 45 }),
  });
  const stdin = withStdinInput("y\n");
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet", "reload", "prod_x"], { from: "user" });
    const out = plain(log.lines.join("\n"));
    assert.match(out, /Charged \$20\.00 to Visa •••• 4242/);
    assert.match(out, /\+20 credits added/);
    assert.match(out, /5 bonus/);
    assert.match(out, /New balance: 45 credits/);

    const charge = mock.calls.find((c) => c.method === "POST");
    assert.ok(charge, "buy-credits POST was made");
    assert.ok(charge!.body!.includes('"product_id":"prod_x"'));
    assert.ok(charge!.url.endsWith("/api/wallets/buy-credits"));
  } finally {
    log.restore();
    stdin.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet reload: declines the confirm prompt and aborts without charging", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/buy-credits": envelope(packsPayload),
    "GET /api/wallets/payment-methods": envelope([
      { uid: "pm1", card_brand: "Visa", card_last4: "4242", is_default: true },
    ]),
  });
  const stdin = withStdinInput("n\n");
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet", "reload", "prod_x"], { from: "user" });
    assert.match(log.lines.join("\n"), /Aborted\./);
    assert.ok(!mock.calls.some((c) => c.method === "POST"), "no charge was made");
  } finally {
    log.restore();
    stdin.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet reload: no saved card — offers browser checkout and aborts on decline", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/buy-credits": envelope(packsPayload),
    "GET /api/wallets/payment-methods": envelope([]),
  });
  const stdin = withStdinInput("n\n");
  const log = captureLog();
  try {
    await walletProgram().parseAsync(["wallet", "reload", "prod_x"], { from: "user" });
    const out = plain(log.lines.join("\n"));
    assert.match(out, /No saved payment method/);
    assert.match(out, /Aborted\./);
    assert.ok(!mock.calls.some((c) => c.method === "POST"), "no charge was made");
  } finally {
    log.restore();
    stdin.restore();
    mock.cleanup();
    config.cleanup();
  }
});

// ---------------------------------------------------------------------------
// global flags: --json / --quiet
// ---------------------------------------------------------------------------

test("wallet balance: --json emits the raw wallet payload", async () => {
  const config = setupLoggedIn();
  const wallet = { credits: 42, overrage: "1.5", earnings: "0.25" };
  const mock = mockFetch({
    "GET /api/user/wallet": envelope(wallet),
  });
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    await walletProgram().parseAsync(["wallet", "balance"], { from: "user" });
    assert.deepEqual(JSON.parse(log.lines.join("\n")), wallet);
  } finally {
    resetGlobalFlags();
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet balance: --json on a 404 emits JSON null, not the hint table", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/user/wallet": { status: 404, json: { status: "error" } },
  });
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    await walletProgram().parseAsync(["wallet"], { from: "user" });
    assert.equal(JSON.parse(log.lines.join("\n")), null);
    assert.ok(!plain(log.lines.join("\n")).includes("xrouter wallet reload"));
  } finally {
    resetGlobalFlags();
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet transactions: --json emits { transactions, meta }", async () => {
  const config = setupLoggedIn();
  const transactions = [
    {
      uid: "uwt-aaaaaaaaaaaaaaaaaaaaaaaa",
      description: "Credit pack purchase",
      transaction_type: "CREDIT",
      credits: "20",
      created_at: "2026-12-14T01:02:03Z",
    },
  ];
  const meta = { total_count: 1, page: 1, limit: 10 };
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope(transactions, meta),
  });
  const log = captureLog();
  setGlobalFlags({ json: true });
  try {
    await walletProgram().parseAsync(["wallet", "transactions"], { from: "user" });
    assert.deepEqual(JSON.parse(log.lines.join("\n")), { transactions, meta });
  } finally {
    resetGlobalFlags();
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});

test("wallet transactions: --quiet keeps the table, drops the hint lines", async () => {
  const config = setupLoggedIn();
  const mock = mockFetch({
    "GET /api/wallets/transactions": envelope(
      [
        {
          uid: "uwt-aaaaaaaaaaaaaaaaaaaaaaaa",
          transaction_type: "CREDIT",
          credits: "20",
          created_at: "2026-12-14T01:02:03Z",
        },
      ],
      { total_count: 1, page: 1, limit: 10 },
    ),
  });
  const log = captureLog();
  setGlobalFlags({ quiet: true });
  try {
    await walletProgram().parseAsync(["wallet", "transactions"], { from: "user" });
    const out = plain(log.lines.join("\n"));
    // Data stays.
    assert.match(out, /uwt-aaaaaaaaaaaaaaaaaaaaaaaa/);
    // Hints go.
    assert.ok(!out.includes("1 transaction"));
    assert.ok(!out.includes("xrouter wallet transactions describe"));
  } finally {
    resetGlobalFlags();
    log.restore();
    mock.cleanup();
    config.cleanup();
  }
});
