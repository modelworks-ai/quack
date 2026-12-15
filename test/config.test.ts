/**
 * Tests for the OpenCode config builder.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildOpenCodeConfig,
  resolveDefaultModel,
  summarizeInjection,
} from "../src/agents/opencode.js";
import type { Catalog, XrouterConfig } from "../src/types.js";

const PORT = 54321;
const PROXY_BASE = `http://localhost:${PORT}`;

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
        default: true,
        meta: {
          context: 1000000,
          output: 131072,
          reasoning: true,
          tool_call: true,
          modalities: { input: ["text"], output: ["text"] },
        },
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
          {
            circuit_uid: "c-bad",
            version_uid: "",
            version_state: "",
            adaptor_uid: null,
            zero_data_retention: false,
            name: "broken",
            owner_username: "novita",
            description: "",
            family_id: "glm-5.3",
            model_id: "glm-5.3/novita/broken",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: false,
            error: "no primary (RUNNING) version",
          },
        ],
      },
    ],
  };
}

test("buildOpenCodeConfig: includes the global modelworks MCP server", () => {
  const config = buildOpenCodeConfig(makeCatalog(), PORT);
  const mcp = config.mcp?.servers?.["ModelWorks x.MCP"];
  assert.ok(mcp, "ModelWorks x.MCP server missing");
  assert.equal(mcp!.type, "remote");
  assert.equal(mcp!.url, `${PROXY_BASE}/api/x.mcp`);
  assert.equal(mcp!.oauth, false);
  assert.equal(mcp!.protocol, "2026-07-28");
  assert.equal(mcp!.headers?.Authorization, "Bearer xrouter");
});

test("buildOpenCodeConfig: uses a single modelworks provider routed through the proxy", () => {
  const config = buildOpenCodeConfig(makeCatalog(), PORT);
  assert.deepEqual(Object.keys(config.providers ?? {}), ["modelworks"]);
  const provider = config.providers!.modelworks;
  assert.equal(provider.name, "ModelWorks");
  assert.equal(provider.package, "@opencode/ai/providers/openai-compatible");
  assert.equal(provider.settings.baseURL, `${PROXY_BASE}/router/query`);
  assert.equal(provider.settings.apiKey, "xrouter");
});

test("buildOpenCodeConfig: adds a family Auto Route model", () => {
  const config = buildOpenCodeConfig(makeCatalog(), PORT);
  const router = config.providers!.modelworks.models["glm-5.3"];
  assert.ok(router, "family router missing");
  assert.equal(router.name, "[GLM-5.3] Auto Route");
  assert.equal(router.family, "glm-5.3");
  assert.equal(router.limit?.context, 1000000);
  assert.equal(router.limit?.output, 131072);
  assert.deepEqual(router.capabilities?.reasoning, { supported: true });
  assert.equal(router.capabilities?.tools, true);
  assert.deepEqual(router.capabilities?.input, ["text"]);
});

test("buildOpenCodeConfig: adds pinned circuit models with slashed keys", () => {
  const config = buildOpenCodeConfig(makeCatalog(), PORT);
  const model = config.providers!.modelworks.models["glm-5.3/novita/glm-53"];
  assert.ok(model, "pinned circuit model missing");
  assert.equal(model.name, "[GLM-5.3] novita/glm-53");
  assert.equal(model.family, "glm-5.3");
  // 1.4 credits per 1M tokens × $0.01/credit = $0.014 per 1M.
  assert.ok(Math.abs((model.cost?.input ?? 0) - 0.014) < 1e-12);
  assert.ok(Math.abs((model.cost?.output ?? 0) - 0.044) < 1e-12);
  assert.ok(Math.abs((model.cost?.cache?.read ?? 0) - 0.0026) < 1e-12);
});

test("buildOpenCodeConfig: skips unavailable circuits", () => {
  const config = buildOpenCodeConfig(makeCatalog(), PORT);
  assert.equal(
    config.providers!.modelworks.models["glm-5.3/novita/broken"],
    undefined,
  );
});

test("buildOpenCodeConfig: sets the default model with provider prefix", () => {
  const config = buildOpenCodeConfig(makeCatalog(), PORT, "glm-5.3");
  assert.equal(config.model, "modelworks/glm-5.3");
});

// ---------------------------------------------------------------------------
// resolveDefaultModel
// ---------------------------------------------------------------------------

test("resolveDefaultModel: uses default_circuit when available", () => {
  const config: XrouterConfig = { version: 1, default_circuit: "c-abc" };
  assert.equal(
    resolveDefaultModel(config, makeCatalog()),
    "glm-5.3/novita/glm-53",
  );
});

test("resolveDefaultModel: falls back to the default family router", () => {
  const config: XrouterConfig = { version: 1, default_circuit: "c-missing" };
  assert.equal(resolveDefaultModel(config, makeCatalog()), "glm-5.3");
});

// ---------------------------------------------------------------------------
// summarizeInjection
// ---------------------------------------------------------------------------

test("summarizeInjection: reports injected and skipped circuits", () => {
  const summary = summarizeInjection(makeCatalog());
  assert.equal(summary.injected.length, 1);
  assert.equal(summary.injected[0].model_id, "glm-5.3/novita/glm-53");
  assert.equal(summary.skipped.length, 1);
  assert.equal(summary.skipped[0].circuit_uid, "c-bad");
});
test("buildOpenCodeConfig: prefixes circuit names with the family", () => {
  const catalog = makeCatalog();
  const first = catalog.families[0].circuits[0];
  catalog.families[0].circuits.push({
    ...first,
    circuit_uid: "c-def",
    model_id: "glm-5.3/other/glm-53",
    name: "glm-53",
    owner_username: "other",
  });

  const models = buildOpenCodeConfig(catalog, PORT).providers!.modelworks
    .models;
  assert.equal(
    models["glm-5.3/novita/glm-53"].name,
    "[GLM-5.3] novita/glm-53",
  );
  assert.equal(
    models["glm-5.3/other/glm-53"].name,
    "[GLM-5.3] other/glm-53",
  );
});
