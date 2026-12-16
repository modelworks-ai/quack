/**
 * Tests for context/detect-mc.ts: magic-context markers on the wire —
 * `ctx_*` tool definitions (nested and flat) and
 * `<project-memory>` injection blocks (string and parts content).
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { detectMagicContext } from "../src/context/detect-mc.js";

function body(messages: unknown[], tools?: unknown[]): Parameters<typeof detectMagicContext>[0] {
  return { messages, ...(tools ? { tools } : {}) } as Parameters<typeof detectMagicContext>[0];
}

const PLAIN = [{ role: "user", content: "hello" }];

// ---------------------------------------------------------------------------
// Marker 1: ctx_* tool definitions
// ---------------------------------------------------------------------------

test("detectMagicContext: nested function.name starting with ctx_ → true", () => {
  const b = body(PLAIN, [
    { type: "function", function: { name: "ctx_search", parameters: {} } },
    { type: "function", function: { name: "run_tests", parameters: {} } },
  ]);
  assert.equal(detectMagicContext(b), true);
});

test("detectMagicContext: flat name starting with ctx_ → true", () => {
  const b = body(PLAIN, [{ type: "function", name: "ctx_expand" }]);
  assert.equal(detectMagicContext(b), true);
});

test("detectMagicContext: a ctx_ substring not at the start does not match", () => {
  const b = body(PLAIN, [{ type: "function", function: { name: "inspect_ctx_block" } }]);
  assert.equal(detectMagicContext(b), false);
});

// ---------------------------------------------------------------------------
// Marker 2: <project-memory> in message text
// ---------------------------------------------------------------------------

test("detectMagicContext: <project-memory> in string content → true", () => {
  const b = body([{ role: "user", content: "preamble\n<project-memory>\n#1: fact\n</project-memory>" }]);
  assert.equal(detectMagicContext(b), true);
});

test("detectMagicContext: <project-memory> inside a text part of a parts array → true", () => {
  const b = body([
    {
      role: "user",
      content: [
        { type: "text", text: "question" },
        { type: "text", text: "<project-memory>rules</project-memory>" },
      ],
    },
  ]);
  assert.equal(detectMagicContext(b), true);
});

// ---------------------------------------------------------------------------
// Neither marker
// ---------------------------------------------------------------------------

test("detectMagicContext: ordinary tools and ordinary text → false", () => {
  const b = body(
    [{ role: "user", content: "use the tools please" }],
    [
      { type: "function", function: { name: "read_file", parameters: {} } },
      { type: "function", function: { name: "grep", parameters: {} } },
    ],
  );
  assert.equal(detectMagicContext(b), false);
});

test("detectMagicContext: empty tools array and non-text parts → false", () => {
  const b = body(
    [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:..." } }] }],
    [],
  );
  assert.equal(detectMagicContext(b), false);
});
