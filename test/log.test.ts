/**
 * Tests for the prefixed CLI logger.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { formatLogMessage } from "../src/log.js";

test("formatLogMessage: prefixes the first line and indents continuations", () => {
  assert.equal(
    formatLogMessage("info", "first\nsecond", { color: false }),
    "[*] first\n    second",
  );
});

test("formatLogMessage: uses the right prefix per level", () => {
  assert.equal(formatLogMessage("success", "ok", { color: false }), "[+] ok");
  assert.equal(formatLogMessage("warn", "careful", { color: false }), "[!] careful");
  assert.equal(formatLogMessage("error", "bad", { color: false }), "[x] bad");
  assert.equal(formatLogMessage("prompt", "pick", { color: false }), "[?] pick");
});

test("formatLogMessage: can emit ANSI color", () => {
  const line = formatLogMessage("success", "ok", { color: true });
  assert.ok(line.includes("\x1b[32m[+]\x1b[0m"));
});

test("formatLogMessage: NO_COLOR disables color", () => {
  const previous = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    const line = formatLogMessage("success", "ok");
    assert.equal(line, "[+] ok");
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});
