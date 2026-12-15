import { test } from "node:test";
import assert from "node:assert/strict";

import { printTable } from "../src/ui/table.js";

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
