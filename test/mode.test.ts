import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isJsonMode,
  isQuietMode,
  isYesMode,
  resetGlobalFlags,
  setGlobalFlags,
} from "../src/ui/mode.js";

test("mode: all modes default to off", () => {
  resetGlobalFlags();
  assert.equal(isJsonMode(), false);
  assert.equal(isQuietMode(), false);
  assert.equal(isYesMode(), false);
});

test("mode: setGlobalFlags sets and merges flags", () => {
  resetGlobalFlags();
  try {
    setGlobalFlags({ json: true });
    assert.equal(isJsonMode(), true);
    assert.equal(isQuietMode(), false);

    // A later call merges, it does not replace.
    setGlobalFlags({ quiet: true });
    assert.equal(isJsonMode(), true);
    assert.equal(isQuietMode(), true);
    assert.equal(isYesMode(), false);
  } finally {
    resetGlobalFlags();
  }
});

test("mode: resetGlobalFlags restores the defaults", () => {
  setGlobalFlags({ json: true, quiet: true, yes: true });
  resetGlobalFlags();
  assert.equal(isJsonMode(), false);
  assert.equal(isQuietMode(), false);
  assert.equal(isYesMode(), false);
});
