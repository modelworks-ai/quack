/**
 * Tests for the optional input optimizer.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createInputOptimizer } from "../src/optimizer.js";

function makeJsonRequest(): Buffer {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: i,
    name: `user_${i}`,
    email: `user${i}@example.com`,
    status: i === 7 ? "error" : "ok",
    score: i * 1.5,
  }));
  return Buffer.from(
    JSON.stringify({
      model: "gpt-4o",
      messages: [
        { role: "user", content: "Analyze these users." },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: JSON.stringify(rows),
        },
      ],
    }),
  );
}

test("createInputOptimizer: none/undefined disables optimization", () => {
  assert.equal(createInputOptimizer(undefined), null);
  assert.equal(createInputOptimizer("none"), null);
});

test("createInputOptimizer: rejects unknown optimizers", () => {
  assert.throws(
    () => createInputOptimizer("bogus" as never),
    /Unknown input_optimizer/,
  );
});

test("llmtrim: compresses a JSON-heavy request without shaping output", async () => {
  const optimizer = createInputOptimizer("llmtrim");
  assert.ok(optimizer);
  assert.equal(optimizer.name, "llmtrim");

  const original = makeJsonRequest();
  const result = await optimizer.optimize(original);

  assert.equal(result.changed, true);
  assert.ok(result.inputTokensBefore > 0);
  assert.ok(
    result.inputTokensAfter < result.inputTokensBefore,
    `expected fewer tokens, got ${result.inputTokensBefore} → ${result.inputTokensAfter}`,
  );
  assert.ok(result.appliedStages.length > 0);

  const compressed = JSON.parse(result.body.toString("utf8")) as {
    messages?: Array<{ role: string; content: string }>;
  };
  const serialized = JSON.stringify(compressed);
  assert.equal(
    serialized.includes("Be concise: no preamble"),
    false,
    "input optimizer must not inject output-shaping instructions",
  );
});

test("llmtrim: returns the original body when there is nothing to compress", async () => {
  const optimizer = createInputOptimizer("llmtrim");
  assert.ok(optimizer);

  const original = Buffer.from(
    JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  const result = await optimizer.optimize(original);
  assert.equal(result.changed, false);
  assert.deepEqual(result.body, original);
});