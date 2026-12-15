/**
 * Tests for the bundled manifest.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  defaultFamily,
  findManifestCircuit,
  loadManifest,
  searchManifest,
  validateManifest,
} from "../src/manifest.js";

test("manifest: bundled manifest is valid", () => {
  const manifest = loadManifest();
  assert.ok(manifest.families.length >= 7);
  assert.doesNotThrow(() => validateManifest(manifest));
});

test("manifest: default family is DeepSeek V4.1 Flash", () => {
  const manifest = loadManifest();
  const family = defaultFamily(manifest);
  assert.equal(family.id, "deepseek-v4.1-flash");
  assert.equal(family.circuit_versions.length, 2);
});

test("manifest: findManifestCircuit locates a circuit and its family", () => {
  const manifest = loadManifest();
  const found = findManifestCircuit(
    manifest,
    "c-v9aqpu1yzmqyc99yuuhfb7d4",
  );
  assert.ok(found);
  assert.equal(found!.family.id, "deepseek-v4.1-flash");
});

test("manifest: findManifestCircuit returns null for unknown UID", () => {
  const manifest = loadManifest();
  assert.equal(findManifestCircuit(manifest, "c-nope"), null);
});

test("manifest: deprecated MiniMax circuit is not included", () => {
  const manifest = loadManifest();
  assert.equal(
    findManifestCircuit(manifest, "c-nu56wm7pxo7pzf5lgbfi4cbx"),
    null,
  );
});

test("manifest: search matches family metadata", () => {
  const manifest = loadManifest();
  const results = searchManifest(manifest, "glm");
  const ids = results.map((r) => r.family.id);
  assert.ok(ids.includes("glm-5.3"));
  assert.ok(ids.includes("glm-5.3-flash"));
});

test("manifest: search matches circuit UID", () => {
  const manifest = loadManifest();
  const results = searchManifest(manifest, "c-gy8pnu8ffw9fq465o0kxqyu4");
  assert.equal(results.length, 1);
  assert.equal(results[0].family.id, "kimi-k3");
  assert.equal(results[0].circuits.length, 1);
});

test("manifest: search returns empty for no match", () => {
  const manifest = loadManifest();
  assert.deepEqual(searchManifest(manifest, "zzz-no-such-model"), []);
});