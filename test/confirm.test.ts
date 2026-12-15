import { test } from "node:test";
import assert from "node:assert/strict";
import stream from "node:stream";

import { confirm } from "../src/ui/confirm.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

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

test("confirm: --yes short-circuits without reading stdin", async () => {
  // EOF'd stdin: if the prompt ran, the answer would be "" → false.
  const stdin = withStdinInput("");
  setGlobalFlags({ yes: true });
  try {
    assert.equal(await confirm("Proceed?"), true);
  } finally {
    resetGlobalFlags();
    stdin.restore();
  }
});

test("confirm: y answers yes", async () => {
  const stdin = withStdinInput("y\n");
  try {
    assert.equal(await confirm("Proceed?"), true);
  } finally {
    stdin.restore();
  }
});

test("confirm: yes (spelled out) answers yes", async () => {
  const stdin = withStdinInput("YES\n");
  try {
    assert.equal(await confirm("Proceed?"), true);
  } finally {
    stdin.restore();
  }
});

test("confirm: n answers no", async () => {
  const stdin = withStdinInput("n\n");
  try {
    assert.equal(await confirm("Proceed?"), false);
  } finally {
    stdin.restore();
  }
});

test("confirm: EOF (empty stdin) answers no", async () => {
  const stdin = withStdinInput("");
  try {
    assert.equal(await confirm("Proceed?"), false);
  } finally {
    stdin.restore();
  }
});
