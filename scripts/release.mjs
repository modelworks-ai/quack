#!/usr/bin/env node
/**
 * xrouter release script — publish to GitHub Releases (never npm).
 *
 * The curl|bash installer (install/install.sh) resolves versions and
 * downloads tarballs from GitHub Releases, so a release consists of exactly
 * two assets:
 *
 *   xrouter-v<version>.tar.gz         — the release tarball
 *   xrouter-v<version>.tar.gz.sha256  — its SHA256 checksum
 *
 * The tarball layout mirrors the npm pack layout so the Node install phase
 * (dist/install.js) works unchanged:
 *
 *   package/dist/...        the built CLI (esbuild bundle + assets)
 *   package/package.json    type: module marker (used by install.js)
 *
 * Steps:
 *   1. Verify the working tree is clean and HEAD is pushed
 *   2. Run the build (npm run build)
 *   3. Stage package/ and create the tar.gz + .sha256 in a temp dir
 *   4. `gh release create v<version>` attaching both assets
 *
 * Usage:
 *   node scripts/release.mjs            # release the current version
 *   node scripts/release.mjs --dry-run   # build + package, skip the upload
 *
 * @module
 */

import { execSync } from "node:child_process";
import {
  createHash,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const GITHUB_REPO = "modelworks-ai/xrouter";

const dryRun = process.argv.includes("--dry-run");

function fail(msg) {
  console.error(`release: ${msg}`);
  process.exit(1);
}

function run(cmd, opts = {}) {
  return execSync(cmd, { encoding: "utf8", cwd: root, ...opts }).trim();
}

// ---------------------------------------------------------------------------
// 0. Preflight
// ---------------------------------------------------------------------------

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const version = pkg.version;

if (run("git status --porcelain") !== "") {
  fail("working tree is not clean — commit first (the release must match a commit)");
}

const currentBranch = run("git rev-parse --abbrev-ref HEAD");
const pushedCommit = run(`git rev-parse origin/${currentBranch} 2>/dev/null || echo none`);
if (pushedCommit !== run("git rev-parse HEAD")) {
  fail(`HEAD is not pushed to origin/${currentBranch} — push before releasing`);
}

try {
  const existing = run(
    `gh release view v${version} --repo ${GITHUB_REPO} --json tagName 2>/dev/null || true`,
  );
  if (existing) {
    fail(`release v${version} already exists in ${GITHUB_REPO}`);
  }
} catch {
  // gh not authenticated or no release — the create step will surface any error.
}

console.log(`==> Releasing xrouter v${version} (${currentBranch} @ ${run("git rev-parse --short HEAD")})`);

// ---------------------------------------------------------------------------
// 1. Build
// ---------------------------------------------------------------------------

console.log("==> Building...");
execSync("npm run build", { cwd: root, stdio: "inherit" });

// ---------------------------------------------------------------------------
// 2. Stage the tarball layout
// ---------------------------------------------------------------------------

console.log("==> Packaging...");
const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-release-"));
const stagingPackage = path.join(stagingRoot, "package");
fs.mkdirSync(stagingPackage, { recursive: true });

// Copy dist/ — the built CLI.
execSync(`cp -R "${path.join(root, "dist")}" "${stagingPackage}/dist"`);

// package.json at the tarball root: Node needs "type": "module" to run
// package/dist/install.js as ESM (mirrors the npm pack layout).
fs.writeFileSync(
  path.join(stagingPackage, "package.json"),
  JSON.stringify({ name: pkg.name, version: pkg.version, type: "module" }, null, 2) + "\n",
);

if (fs.existsSync(path.join(root, "LICENSE"))) {
  fs.copyFileSync(path.join(root, "LICENSE"), path.join(stagingPackage, "LICENSE"));
}

// ---------------------------------------------------------------------------
// 3. Tarball + SHA256
// ---------------------------------------------------------------------------

const tarName = `xrouter-v${version}.tar.gz`;
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-release-out-"));
const tarPath = path.join(outDir, tarName);

execSync(`tar -czf "${tarPath}" -C "${stagingRoot}" package`);

const sha256 = createHash("sha256").update(fs.readFileSync(tarPath)).digest("hex");
const shaPath = `${tarPath}.sha256`;
fs.writeFileSync(shaPath, `${sha256}  ${tarName}\n`);

const sizeMb = (fs.statSync(tarPath).size / 1024 / 1024).toFixed(2);
console.log(`==> ${tarName} (${sizeMb} MB)`);
console.log(`    sha256: ${sha256}`);

// Sanity check: the tarball must contain the Node installer entry point.
const tarListing = execSync(`tar -tzf "${tarPath}"`, { encoding: "utf8" });
if (!tarListing.includes("package/dist/install.js")) {
  fail("tarball is missing package/dist/install.js — install.sh hand-off would break");
}

fs.rmSync(stagingRoot, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// 4. Publish
// ---------------------------------------------------------------------------

if (dryRun) {
  console.log(`==> Dry run — assets staged in ${outDir}, not uploaded`);
  process.exit(0);
}

console.log(`==> Creating GitHub release v${version} in ${GITHUB_REPO}...`);
const notes = [
  `xrouter v${version}`,
  "",
  "Install:",
  "",
  "```bash",
  "curl -fsSL https://raw.githubusercontent.com/modelworks-ai/xrouter/main/install/install.sh | bash",
  "```",
  "",
  "Pinned install:",
  "",
  "```bash",
  `curl -fsSL https://raw.githubusercontent.com/modelworks-ai/xrouter/main/install/install.sh | bash -s -- -v ${version}`,
  "```",
].join("\n");

// Notes go through a file, never a shell argument: the notes contain
// markdown code fences (backticks), which a shell would treat as command
// substitution when interpolated into a double-quoted argv string.
const notesPath = path.join(outDir, "RELEASE_NOTES.md");
fs.writeFileSync(notesPath, notes);

execSync(
  [
    `gh release create "v${version}"`,
    `--repo ${GITHUB_REPO}`,
    `--target ${currentBranch}`,
    `--title "xrouter v${version}"`,
    `--notes-file "${notesPath}"`,
    `"${tarPath}"`,
    `"${shaPath}"`,
  ].join(" "),
  { cwd: root, stdio: "inherit" },
);

fs.rmSync(outDir, { recursive: true, force: true });
console.log(`==> Released: https://github.com/${GITHUB_REPO}/releases/tag/v${version}`);
