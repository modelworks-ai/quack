/**
 * Tests for the picker module: candidate building, fuzzy filtering and
 * ranking, query resolution, and the non-TTY guards.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildModelCandidates,
  filterAndRankCandidates,
  fuzzySelect,
  numberedSelect,
  resolveModelQuery,
} from "../src/ui/picker.js";
import type {
  Catalog,
  CatalogCircuit,
  CatalogFamily,
} from "../src/types.js";

// ---------------------------------------------------------------------------
// Fixture catalog
// ---------------------------------------------------------------------------

function makeCircuit(overrides: Partial<CatalogCircuit>): CatalogCircuit {
  return {
    circuit_uid: "c-unknown",
    version_uid: "cv-unknown",
    version_state: "RUNNING",
    adaptor_uid: null,
    zero_data_retention: true,
    name: "unnamed",
    owner_username: "alice",
    description: "",
    family_id: "test-family",
    model_id: "test-family/alice/unnamed",
    weight: 1,
    enabled: true,
    pricing: null,
    stats: null,
    available: true,
    ...overrides,
  };
}

function makeFamily(overrides: Partial<CatalogFamily>): CatalogFamily {
  return {
    id: "test-family",
    name: "Test Family",
    circuits: [],
    ...overrides,
  };
}

/** A 3-family catalog: gpt-x (default), deepseek-v4, claude-z. */
function makeCatalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "hash",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      makeFamily({
        id: "gpt-x",
        name: "GPT X",
        vendor: "OpenAI",
        default: true,
        circuits: [
          makeCircuit({
            circuit_uid: "c-gpt-fast",
            family_id: "gpt-x",
            name: "gpt-fast",
            owner_username: "alice",
            model_id: "gpt-x/alice/gpt-fast",
          }),
          makeCircuit({
            circuit_uid: "c-gpt-slow",
            family_id: "gpt-x",
            name: "gpt-slow",
            owner_username: "bob",
            model_id: "gpt-x/bob/gpt-slow",
            available: false, // unavailable: must be excluded
          }),
        ],
      }),
      makeFamily({
        id: "deepseek-v4",
        name: "DeepSeek V4",
        vendor: "DeepSeek",
        circuits: [
          makeCircuit({
            circuit_uid: "c-dsk-flash",
            family_id: "deepseek-v4",
            name: "dsk-flash",
            owner_username: "carol",
            model_id: "deepseek-v4/carol/dsk-flash",
          }),
        ],
      }),
      makeFamily({
        id: "claude-z",
        name: "Claude Z",
        vendor: "Anthropic",
        circuits: [
          makeCircuit({
            circuit_uid: "c-claude-pro",
            family_id: "claude-z",
            name: "claude-pro",
            owner_username: "alice",
            model_id: "claude-z/alice/claude-pro",
            enabled: false, // disabled: must be excluded
          }),
        ],
      }),
    ],
  };
}

// ---------------------------------------------------------------------------
// buildModelCandidates
// ---------------------------------------------------------------------------

test("buildModelCandidates: default family's Auto Route first, recommended", () => {
  const candidates = buildModelCandidates(makeCatalog());

  assert.equal(candidates[0].kind, "auto-route");
  assert.equal(candidates[0].familyId, "gpt-x");
  assert.equal(candidates[0].circuitUid, null);
  assert.equal(candidates[0].recommended, true);

  // Only one auto-route row, and only for the default family.
  const autoRoutes = candidates.filter((c) => c.kind === "auto-route");
  assert.equal(autoRoutes.length, 1);
});

test("buildModelCandidates: skips unavailable and disabled circuits", () => {
  const candidates = buildModelCandidates(makeCatalog());

  const uids = candidates.map((c) => c.circuitUid).filter(Boolean);
  assert.ok(uids.includes("c-gpt-fast"));
  assert.ok(uids.includes("c-dsk-flash"));
  assert.ok(!uids.includes("c-gpt-slow")); // available: false
  assert.ok(!uids.includes("c-claude-pro")); // enabled: false
});

test("buildModelCandidates: circuit rows carry family + uid + label", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const fast = candidates.find((c) => c.circuitUid === "c-gpt-fast");

  assert.ok(fast);
  assert.equal(fast.kind, "circuit");
  assert.equal(fast.familyId, "gpt-x");
  assert.equal(fast.familyName, "GPT X");
  assert.equal(fast.vendor, "OpenAI");
  assert.equal(fast.label, "alice/gpt-fast");
  assert.notEqual(fast.recommended, true);
});

// ---------------------------------------------------------------------------
// filterAndRankCandidates
// ---------------------------------------------------------------------------

test("filterAndRankCandidates: empty query returns candidates as-is", () => {
  const candidates = buildModelCandidates(makeCatalog());
  assert.deepEqual(filterAndRankCandidates(candidates, ""), candidates);
  assert.deepEqual(filterAndRankCandidates(candidates, "   "), candidates);
});

test("filterAndRankCandidates: family id substring matches filter to that family", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const matches = filterAndRankCandidates(candidates, "seek");
  assert.ok(matches.length >= 1);
  assert.ok(matches.every((c) => c.familyId === "deepseek-v4"));
});

test("filterAndRankCandidates: family id prefix outranks vendor substring", () => {
  // "zeta" is a family-id prefix for zeta-family candidates (+50) and a
  // vendor substring for alpha-family candidates (+30) — zeta must rank
  // above alpha even though both match.
  const catalog: Catalog = {
    version: 1,
    manifest_hash: "hash",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      makeFamily({
        id: "zeta",
        name: "Zeta",
        vendor: "ZetaLabs",
        circuits: [
          makeCircuit({
            circuit_uid: "c-zeta-1",
            family_id: "zeta",
            name: "zeta-one",
            owner_username: "alice",
            model_id: "zeta/alice/zeta-one",
          }),
        ],
      }),
      makeFamily({
        id: "alpha",
        name: "Alpha",
        vendor: "ZetaCorp",
        circuits: [
          makeCircuit({
            circuit_uid: "c-alpha-1",
            family_id: "alpha",
            name: "alpha-one",
            owner_username: "bob",
            model_id: "alpha/bob/alpha-one",
          }),
        ],
      }),
    ],
  };
  const candidates = buildModelCandidates(catalog);
  const matches = filterAndRankCandidates(candidates, "zeta");

  // 3 matches: zeta's Auto Route row (families[0] is the fallback default
  // family when none is flagged `default: true`), c-zeta-1, and the
  // vendor-substring alpha row — in ranking order.
  assert.equal(matches.length, 3);
  assert.equal(matches[0].kind, "auto-route");
  assert.equal(matches[0].familyId, "zeta");
  assert.equal(matches[1].circuitUid, "c-zeta-1");
  assert.equal(matches[2].circuitUid, "c-alpha-1");
});

test("filterAndRankCandidates: multi-token queries are AND-ed", () => {
  const candidates = buildModelCandidates(makeCatalog());
  // "gpt" matches the family id; "fast" matches the circuit name.
  const matches = filterAndRankCandidates(candidates, "gpt fast");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].circuitUid, "c-gpt-fast");
});

test("filterAndRankCandidates: one unmatched token excludes the candidate", () => {
  const candidates = buildModelCandidates(makeCatalog());
  assert.equal(filterAndRankCandidates(candidates, "gpt nomatch").length, 0);
});

test("filterAndRankCandidates: no matches returns empty", () => {
  const candidates = buildModelCandidates(makeCatalog());
  assert.equal(filterAndRankCandidates(candidates, "zzz").length, 0);
});

test("filterAndRankCandidates: case-insensitive", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const matches = filterAndRankCandidates(candidates, "GPT");
  assert.ok(matches.length >= 1);
  assert.ok(matches.every((c) => c.familyId === "gpt-x"));
});

test("filterAndRankCandidates: description matches are ranked last", () => {
  const catalog = makeCatalog();
  catalog.families[1].circuits[0].description = "great for coding agents";
  const candidates = buildModelCandidates(catalog);

  const matches = filterAndRankCandidates(candidates, "coding");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].circuitUid, "c-dsk-flash");
});

test("filterAndRankCandidates: stable on ties", () => {
  const candidates = buildModelCandidates(makeCatalog());
  // "openai" matches the gpt candidates' vendor only — one tier for both,
  // so they stay in build order (auto-route row, then the circuit).
  const matches = filterAndRankCandidates(candidates, "openai");
  assert.deepEqual(
    matches.map((c) => [c.kind, c.circuitUid]),
    [
      ["auto-route", null],
      ["circuit", "c-gpt-fast"],
    ],
  );
});

// ---------------------------------------------------------------------------
// resolveModelQuery
// ---------------------------------------------------------------------------

test("resolveModelQuery: exact circuit UID wins", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const res = resolveModelQuery(candidates, "c-dsk-flash");
  assert.equal(res.kind, "unique");
  assert.equal(res.kind === "unique" && res.candidate.circuitUid, "c-dsk-flash");
});

test("resolveModelQuery: exact UID wins; a UID prefix is only a fuzzy match", () => {
  const candidates = buildModelCandidates(makeCatalog());
  // "c-dsk-flash" is an exact UID → unique via the exact path.
  assert.equal(resolveModelQuery(candidates, "c-dsk-flash").kind, "unique");
  // "c-dsk" is a UID prefix — fuzzy-matches the same single circuit.
  const res = resolveModelQuery(candidates, "c-dsk");
  assert.equal(res.kind, "unique");
  assert.equal(res.kind === "unique" && res.candidate.circuitUid, "c-dsk-flash");
});

test("resolveModelQuery: UID match is case-insensitive", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const res = resolveModelQuery(candidates, "C-DSK-FLASH");
  assert.equal(res.kind, "unique");
});

test("resolveModelQuery: unique fuzzy match", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const res = resolveModelQuery(candidates, "flash");
  assert.equal(res.kind, "unique");
  assert.equal(res.kind === "unique" && res.candidate.circuitUid, "c-dsk-flash");
});

test("resolveModelQuery: ambiguous matches", () => {
  const candidates = buildModelCandidates(makeCatalog());
  const res = resolveModelQuery(candidates, "gpt");
  assert.equal(res.kind, "ambiguous");
  if (res.kind === "ambiguous") {
    assert.equal(res.matches.length, 2); // auto-route row + c-gpt-fast
  }
});

test("resolveModelQuery: none", () => {
  const candidates = buildModelCandidates(makeCatalog());
  assert.equal(resolveModelQuery(candidates, "zzz").kind, "none");
  assert.equal(resolveModelQuery(candidates, "").kind, "none");
  assert.equal(resolveModelQuery(candidates, "   ").kind, "none");
});

// ---------------------------------------------------------------------------
// Non-TTY guards
// ---------------------------------------------------------------------------

test("fuzzySelect: empty candidates resolve to null without touching the TTY", async () => {
  assert.equal(await fuzzySelect([]), null);
});

test("numberedSelect: empty items resolve to null", async () => {
  assert.equal(await numberedSelect([]), null);
});
