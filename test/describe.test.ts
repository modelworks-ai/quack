/**
 * Tests for `quack models describe` formatting.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { formatCircuitDescription } from "../src/catalog.js";
import type { Catalog } from "../src/types.js";

function makeCatalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "test",
    api_base: "https://modelworks.ai",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "glm-5.3",
        name: "GLM-5.3",
        vendor: "Z.ai",
        description: "Flagship reasoning model",
        circuits: [
          {
            circuit_uid: "c-abc",
            version_uid: "cv-abc",
            version_state: "RUNNING",
            adaptor_uid: "ca-xxx",
            zero_data_retention: true,
            name: "glm-53",
            owner_username: "novita",
            description: "GLM-5.3 on Novita",
            family_id: "glm-5.3",
            model_id: "glm-5.3/novita/glm-53",
            weight: 1,
            enabled: true,
            pricing: {
              input_per_token: 0.0000014,
              output_per_token: 0.0000044,
              cache_read_per_token: 0.00000026,
            },
            stats: {
              runs: 8,
              errors: 0,
              avg_response_time_ms: 11946.875,
              avg_tokens_per_sec: 96.7,
              error_rate: 0,
              availability_3d: 100,
              availability_status: "green",
              avg_spend_per_run: 0.25,
            },
            available: true,
          },
        ],
      },
    ],
  };
}

test("formatCircuitDescription: includes identity, primary, pricing, and stats", () => {
  const text = formatCircuitDescription(makeCatalog(), "c-abc");
  assert.ok(text);
  assert.match(text!, /Family:\s+GLM-5\.3 \(glm-5\.3\)/);
  assert.match(text!, /Circuit:\s+novita\/glm-53/);
  assert.match(text!, /Circuit UID:\s+c-abc/);
  assert.match(text!, /Model:\s+modelworks\/glm-5\.3\/novita\/glm-53/);
  assert.match(text!, /Auto Route:\s+modelworks\/glm-5\.3/);
  assert.match(text!, /Primary:\s+cv-abc \(RUNNING\)/);
  assert.match(text!, /ZDR:\s+yes/);
  assert.match(text!, /Pricing:\s+1\.4 Cr input \/ 4\.4 Cr output per 1M tokens/);
  assert.match(text!, /Stats:\s+8 runs, 11\.9s avg latency, 97 tok\/s, 100% availability/);
});

test("formatCircuitDescription: marks the project default circuit", () => {
  const text = formatCircuitDescription(makeCatalog(), "c-abc", "c-abc");
  assert.match(text!, /Default:\s+yes/);
});

test("formatCircuitDescription: returns null for unknown UID", () => {
  assert.equal(formatCircuitDescription(makeCatalog(), "c-nope"), null);
});