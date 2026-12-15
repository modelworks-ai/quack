/**
 * Tests for catalog resolution and caching.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import {
  catalogCachePath,
  creditsPerMillion,
  familyZdrStatus,
  findCatalogCircuit,
  formatCreditsPerMillion,
  formatUsdPerMillion,
  loadCatalog,
  usdPerMillion,
} from "../src/catalog.js";
import type { Manifest } from "../src/types.js";
import { mockFetch, withTempConfigHome } from "./helpers.js";

const API = "https://api.test";

function makeManifest(): Manifest {
  return {
    version: 1,
    families: [
      {
        id: "test-model",
        name: "Test Model",
        vendor: "Test",
        default: true,
        meta: { context: 1000, output: 100 },
        circuit_versions: [{ circuit_uid: "c-test" }],
      },
    ],
  };
}

function envelope(payload: unknown) {
  return { status: "success", status_code: 200, payload };
}

function routes() {
  return {
    "GET /api/circuits/c-test": {
      json: envelope({
        uid: "c-test",
        name: "test-circuit",
        user_uid: "usr-test",
        description: "A test circuit",
        is_private: false,
        is_protected: true,
        zero_data_retention: true,
      }),
    },
    "GET /api/circuits/c-test/primary": {
      json: envelope({
        uid: "cv-test",
        circuit_uid: "c-test",
        state: "RUNNING",
        updated_at: "2026-01-01T00:00:00Z",
      }),
    },
    "GET /api/users/usr-test": {
      json: envelope({ uid: "usr-test", username: "alice" }),
    },
    "GET /api/circuit-adaptors/by-circuit-version/cv-test": {
      json: envelope([
        {
          uid: "ca-test",
          circuit_version_uid: "cv-test",
          adapter_type: "OPEN_AI_SSE",
          user_uid: null,
          user_token_uid: null,
        },
      ]),
    },
    "GET /api/circuit-versions/cv-test/circuit-pricing": {
      json: envelope({
        min_cost_per_input_token: 0.000001,
        min_cost_per_output_token: 0.000002,
        max_cost_per_input_token: 0.000001,
        max_cost_per_output_token: 0.000002,
        pricing_entries: [{ cost_per_input_cache_token: 0.0000001 }],
      }),
    },
    "GET /api/circuit-versions/cv-test/stats": {
      json: envelope({
        runs: 10,
        errors: 1,
        avg_response_time: 1234,
        error_rate: 0.1,
        avg_tokens_per_sec: 42,
        avg_spend_per_run: 0.5,
        avg_cache_hit_rate: 0,
        availability_3d: 99,
        availability_status: "green",
      }),
    },
  };
}

test("loadCatalog: resolves manifest circuits into a catalog", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });

    assert.equal(catalog.api_base, API);
    assert.equal(catalog.families.length, 1);
    const circuit = catalog.families[0].circuits[0];
    assert.equal(familyZdrStatus(catalog.families[0]), "all");
    assert.equal(circuit.circuit_uid, "c-test");
    assert.equal(circuit.version_uid, "cv-test");
    assert.equal(circuit.version_state, "RUNNING");
    assert.equal(circuit.adaptor_uid, "ca-test");
    assert.equal(circuit.name, "test-circuit");
    assert.equal(circuit.owner_username, "alice");
    assert.equal(circuit.model_id, "test-model/alice/test-circuit");
    assert.equal(circuit.available, true);
    assert.equal(circuit.zero_data_retention, true);
    assert.equal(circuit.pricing?.input_per_token, 0.000001);
    assert.equal(circuit.pricing?.cache_read_per_token, 0.0000001);
    assert.equal(circuit.stats?.avg_response_time_ms, 1234);
    assert.equal(circuit.stats?.availability_status, "green");
    assert.ok(fs.existsSync(catalogCachePath()));
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: uses cache on second call", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    const first = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const callsAfterFirst = mock.calls.length;

    const second = await loadCatalog({
      apiBase: API,
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:05:00Z"),
    });

    assert.equal(second.generated_at, first.generated_at);
    assert.equal(mock.calls.length, callsAfterFirst, "cache should avoid API calls");
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: refresh bypasses cache", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const callsAfterFirst = mock.calls.length;

    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      refresh: true,
      now: new Date("2026-01-01T00:05:00Z"),
    });

    assert.ok(mock.calls.length > callsAfterFirst);
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: unavailable circuit is recorded without throwing", async () => {
  const { cleanup } = withTempConfigHome();
  const broken = routes();
  broken["GET /api/circuits/c-test/primary"] = {
    json: envelope(null),
  };
  const mock = mockFetch(broken);
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const circuit = findCatalogCircuit(catalog, "c-test");
    assert.ok(circuit);
    assert.equal(circuit!.available, false);
    assert.match(circuit!.error ?? "", /no primary/);
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("pricing conversions", () => {
  assert.equal(creditsPerMillion(0.000001), 1);
  assert.equal(usdPerMillion(0.000001), 0.01);
});

test("formatUsdPerMillion: readable USD prices", () => {
  // 30 credits per 1M tokens = $0.30 per 1M.
  assert.equal(formatUsdPerMillion(0.00003), "$0.30");
  assert.equal(formatUsdPerMillion(0.000006), "$0.06");
  assert.equal(formatUsdPerMillion(0.000012), "$0.12");
  assert.equal(formatUsdPerMillion(0.0000075), "$0.075");
  assert.equal(formatUsdPerMillion(0.00014), "$1.40");
  assert.equal(formatUsdPerMillion(0), "free");
});

test("formatCreditsPerMillion: readable credit prices", () => {
  assert.equal(formatCreditsPerMillion(0.000006), "6 Cr");
  assert.equal(formatCreditsPerMillion(0.00003), "30 Cr");
  assert.equal(formatCreditsPerMillion(0.00014), "140 Cr");
  assert.equal(formatCreditsPerMillion(0.0000015), "1.5 Cr");
  assert.equal(formatCreditsPerMillion(0.00000075), "0.75 Cr");
  assert.equal(formatCreditsPerMillion(0.000000075), "0.075 Cr");
  assert.equal(formatCreditsPerMillion(0), "free");
});