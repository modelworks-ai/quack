import { test } from "node:test";
import assert from "node:assert/strict";

import { printTable, printFootnote } from "../src/ui/table.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

/** Capture console.log output. */
function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => { console.log = orig; } };
}

/** Pin process.stdout.columns (undefined simulates a pipe). */
function withStdoutColumns(width: number | undefined): { restore: () => void } {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "columns", {
    value: width,
    configurable: true,
  });
  return {
    restore: () => {
      if (descriptor) Object.defineProperty(process.stdout, "columns", descriptor);
    },
  };
}

test("printTable: piped stdout (no columns) keeps natural widths, no truncation", () => {
  const cols = withStdoutColumns(undefined);
  const log = captureLog();
  try {
    printTable([
      { header: "Txn Id", values: ["uwt-aaaaaaaaaaaaaaaaaaaaaaaa", "uwt-bbbbbbbbbbbbbbbbbbbbbbbb"] },
      { header: "Type", truncatable: true, minWidth: 10, values: ["TRANSACTION_CREDIT_DEBIT", "CREDIT"] },
    ]);
    const out = log.lines.join("\n");
    // Long values survive un-truncated even though they exceed 80 columns.
    assert.ok(out.includes("uwt-aaaaaaaaaaaaaaaaaaaaaaaa"));
    assert.ok(out.includes("TRANSACTION_CREDIT_DEBIT"));
    assert.ok(!out.includes("…"));
  } finally {
    log.restore();
    cols.restore();
  }
});

test("printTable: narrow terminal truncates only truncatable columns", () => {
  const cols = withStdoutColumns(30);
  const log = captureLog();
  try {
    printTable([
      { header: "Txn Id", values: ["uwt-aaaaaaaaaaaaaaaaaaaaaaaa"] },
      { header: "Type", truncatable: true, minWidth: 10, values: ["TRANSACTION_CREDIT_DEBIT"] },
    ]);
    const out = log.lines.join("\n");
    // The never-truncatable uid survives intact; the type column is cut.
    assert.ok(out.includes("uwt-aaaaaaaaaaaaaaaaaaaaaaaa"));
    assert.ok(!out.includes("TRANSACTION_CREDIT_DEBIT"));
    assert.ok(out.includes("…"));
  } finally {
    log.restore();
    cols.restore();
  }
});

test("printTable: renders header, separator, and padded rows", () => {
  const cols = withStdoutColumns(undefined);
  const log = captureLog();
  try {
    printTable([
      { header: "Date", values: ["2026-12-14", "2026-12-13"] },
      { header: "Credits", values: ["+20", "-0.05"] },
    ]);
    const lines = log.lines;
    assert.equal(lines.length, 4); // header, separator, two rows
    assert.equal(lines[0], "Date        Credits");
    assert.equal(lines[1], "──────────  ───────");
    assert.equal(lines[2], "2026-12-14  +20");
    assert.equal(lines[3], "2026-12-13  -0.05");
  } finally {
    log.restore();
    cols.restore();
  }
});

test("printFootnote: blank line above, multiple lines stay one block", () => {
  const log = captureLog();
  try {
    printFootnote("Config file: /home/u/.config/xrouter/config.json", "Second pointer line");
    // One leading blank line, then the lines together — no gap between them.
    assert.equal(log.lines[0], "");
    assert.equal(log.lines[1], "Config file: /home/u/.config/xrouter/config.json");
    assert.equal(log.lines[2], "Second pointer line");
    assert.equal(log.lines.length, 3);
  } finally {
    log.restore();
  }
});

test("printFootnote: --quiet suppresses the footnote entirely", () => {
  const log = captureLog();
  setGlobalFlags({ quiet: true });
  try {
    printFootnote("Config file: /home/u/.config/xrouter/config.json");
    assert.equal(log.lines.length, 0);
  } finally {
    log.restore();
    resetGlobalFlags();
  }
});

test("printFootnote: no lines prints nothing (not even the blank line)", () => {
  const log = captureLog();
  try {
    printFootnote();
    assert.equal(log.lines.length, 0);
  } finally {
    log.restore();
  }
});
