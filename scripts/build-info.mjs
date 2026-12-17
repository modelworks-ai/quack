/**
 * Generate build info (version, build number, git commit, timestamp).
 *
 * Writes `src/build-info.json` which is imported by `bin.ts` and
 * `agents/opencode.ts` at runtime. Run automatically by the `build`
 * and `prebuild` npm scripts.
 *
 * @module
 */

import { writeFileSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gitCommit, gitCommitLong, gitDirty } from "./build-info-lib.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const now = new Date();
const buildNumber = now.toISOString().replace(/[-:T]/g, "").slice(0, 14); // YYYYMMDDHHmmss
const commit = gitCommit();
const commitLong = gitCommitLong();
const dirty = gitDirty();

// Read the version from package.json so the build-time version never drifts
// from the npm package version (previously hardcoded here, causing
// `xrouter --version` to report a stale value).
const pkgPath = resolve(__dirname, "..", "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

const info = {
  version: pkg.version,
  build: buildNumber,
  commit,
  commitLong,
  dirty,
  builtAt: now.toISOString(),
};

const outPath = resolve(__dirname, "..", "src", "build-info.json");
writeFileSync(outPath, JSON.stringify(info, null, 2) + "\n");
console.log(`build-info: v${info.version}+${info.build} (${info.commit}${info.dirty ? "-dirty" : ""})`);
