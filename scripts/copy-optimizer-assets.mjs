#!/usr/bin/env node
/**
 * Copy runtime optimizer assets (llmtrim's WASM binary) next to the compiled
 * optimizer module.
 *
 * The JS glue is bundled by tsc/esbuild, but the .wasm binary must remain a
 * separate file. The installer copies the whole dist/ directory, so keeping
 * this beside the compiled module works for both node and bundled installs.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.argv[2] ?? "dist";

const source = path.join(
  root,
  "node_modules",
  "@llmtrim",
  "js",
  "llmtrim_wasm_bg.wasm",
);
// Test builds compile to dist-test/src/optimizer.js; production tsc emits
// dist/optimizer.js, but the final bundle is dist/bin.js.
const subdir = path.basename(outDir) === "dist-test" ? "src" : "optimizer";
const destDir = path.join(root, outDir, subdir);
const dest = path.join(destDir, "llmtrim_wasm_bg.wasm");

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(source, dest);
console.log(`copied optimizer wasm → ${path.relative(root, dest)}`);

// Mark the output as ESM. The dist/ directory is copied standalone by the
// curl installer (no repo package.json beside it), so without this Node
// walks up the tree and may hit a typeless package.json, warning and
// reparsing every module as ESM (MODULE_TYPELESS_PACKAGE_JSON).
const marker = path.join(root, outDir, "package.json");
fs.writeFileSync(marker, `${JSON.stringify({ type: "module" }, null, 2)}\n`);
console.log(`wrote ESM marker → ${path.relative(root, marker)}`);