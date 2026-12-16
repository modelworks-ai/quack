import { test } from "node:test";
import assert from "node:assert/strict";

import {
  levenshtein,
  scanGlobalArgv,
  suggestCommand,
  TOP_LEVEL_COMMANDS,
} from "../src/ui/suggest.js";

// ---------------------------------------------------------------------------
// scanGlobalArgv
// ---------------------------------------------------------------------------

test("scanGlobalArgv: bare launch has no positional and no flags", () => {
  const scan = scanGlobalArgv([]);
  assert.equal(scan.firstPositional, null);
  assert.equal(scan.json, false);
  assert.equal(scan.quiet, false);
  assert.equal(scan.yes, false);
});

test("scanGlobalArgv: flags before the subcommand are collected", () => {
  const scan = scanGlobalArgv(["--json", "--quiet", "--yes", "models", "list"]);
  assert.equal(scan.json, true);
  assert.equal(scan.quiet, true);
  assert.equal(scan.yes, true);
  assert.equal(scan.firstPositional, "models");
});

test("scanGlobalArgv: --api-base consumes its URL value", () => {
  const scan = scanGlobalArgv([
    "--api-base",
    "http://localhost:8080",
    "--json",
    "wallet",
    "balance",
  ]);
  assert.equal(scan.firstPositional, "wallet");
  assert.equal(scan.json, true);
  // The URL must not be mistaken for the positional.
  assert.notEqual(scan.firstPositional, "http://localhost:8080");
});

test("scanGlobalArgv: unknown flags are skipped, next positional wins", () => {
  const scan = scanGlobalArgv(["--fresh", "models", "list"]);
  assert.equal(scan.firstPositional, "models");
});

test("scanGlobalArgv: -- stops the scan (agent prompt args)", () => {
  const scan = scanGlobalArgv(["--json", "--", "hello"]);
  assert.equal(scan.json, true);
  assert.equal(scan.firstPositional, null);
});

// ---------------------------------------------------------------------------
// levenshtein
// ---------------------------------------------------------------------------

test("levenshtein: known distances", () => {
  assert.equal(levenshtein("models", "models"), 0);
  assert.equal(levenshtein("modls", "models"), 1); // one insertion
  // Classic Levenshtein (not Damerau): a transposition costs 2 — still
  // within suggestCommand's threshold, so "modles" is still suggested.
  assert.equal(levenshtein("modles", "models"), 2);
  assert.equal(levenshtein("kitten", "sitting"), 3);
  assert.equal(levenshtein("", "abc"), 3);
  assert.equal(levenshtein("abc", ""), 3);
});

// ---------------------------------------------------------------------------
// suggestCommand
// ---------------------------------------------------------------------------

test("suggestCommand: a unique prefix wins", () => {
  assert.equal(suggestCommand("ag", TOP_LEVEL_COMMANDS), "agent");
  assert.equal(suggestCommand("wal", TOP_LEVEL_COMMANDS), "wallet");
});

test("suggestCommand: an exact-ish typo with no prefix match falls through to distance", () => {
  // "modles" is not a prefix of anything but is one edit away from "models".
  assert.equal(suggestCommand("modles", TOP_LEVEL_COMMANDS), "models");
});

test("suggestCommand: distance within 2 is suggested", () => {
  assert.equal(suggestCommand("walet", TOP_LEVEL_COMMANDS), "wallet");
  assert.equal(suggestCommand("agnt", TOP_LEVEL_COMMANDS), "agent");
});

test("TOP_LEVEL_COMMANDS: includes the context command group", () => {
  // main()'s argv pre-scan must accept `xrouter context ...` before the
  // commander dispatch, otherwise the group is unreachable from the CLI.
  assert.ok(TOP_LEVEL_COMMANDS.includes("context"));
  assert.equal(suggestCommand("cntext", TOP_LEVEL_COMMANDS), "context");
});

test("suggestCommand: far tokens get no suggestion", () => {
  assert.equal(suggestCommand("zzzzzz", TOP_LEVEL_COMMANDS), null);
  assert.equal(suggestCommand("", TOP_LEVEL_COMMANDS), null);
});
