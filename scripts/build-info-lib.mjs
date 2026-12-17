/**
 * Git helpers for build-info stamping — pure, no side effects, safe to
 * import from tests (scripts/build-info.mjs does the actual writing).
 *
 * All helpers take an optional cwd so tests can point them at a fixture
 * repo instead of the real checkout.
 *
 * @module
 */

import { execSync } from "node:child_process";

function gitOutput(args, cwd) {
  try {
    return execSync(`git ${args}`, { encoding: "utf8", cwd }).trim();
  } catch {
    return "unknown";
  }
}

/** Short commit hash of the checkout at `cwd` ("unknown" outside a repo). */
export function gitCommit(cwd = process.cwd()) {
  return gitOutput("rev-parse --short HEAD", cwd);
}

/** Full commit hash of the checkout at `cwd`. */
export function gitCommitLong(cwd = process.cwd()) {
  return gitOutput("rev-parse HEAD", cwd);
}

/**
 * Whether the working tree at `cwd` has uncommitted changes.
 *
 * `git status --porcelain` lists tracked modifications and untracked
 * files, but never ignored ones — so a build artifact like
 * src/build-info.json (gitignored) cannot dirty a release stamp. This is
 * the invariant that keeps `-dirty` out of tagged releases; it is pinned
 * by test/release.test.ts.
 */
export function gitDirty(cwd = process.cwd()) {
  try {
    return execSync("git status --porcelain", { encoding: "utf8", cwd }).trim().length > 0;
  } catch {
    return false;
  }
}
