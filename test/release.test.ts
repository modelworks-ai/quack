/**
 * Release-integrity regression tests.
 *
 * Two shipped bugs live here, never to return:
 *
 * 1. v0.4.3 printed the top-level help for `--version`/`-v` in
 *    non-interactive shells (no TTY on stdin). The bare-launch
 *    help fallback (non-interactive `xrouter` with no command prints
 *    help, gh's convention) swallowed the version flags before
 *    Commander ever saw them. Fixed by the versionRequested/
 *    helpRequested guard in main() (56c1c05) — these tests pin it.
 *
 * 2. Release 0.3.28 stamped `-dirty` into its version: build-info
 *    writing src/build-info.json dirtied the tree mid-build. That file
 *    is gitignored and the release script preflights a clean tree, so
 *    the stamp must stay clean — the gitDirty tests below pin the
 *    mechanism (ignored files never count as dirty) against a fixture
 *    repo.
 *
 * The launch tests spawn the compiled CLI (dist-test/src/bin.js) as a real
 * subprocess: the bug only reproduced when stdin was not a TTY, which is
 * exactly what a subprocess gives us. bin.ts auto-runs main() on import
 * unless XROUTER_SKIP_MAIN is set — the subprocess simply doesn't set
 * it, so `main()` runs for real.
 *
 * @module
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

// The compiled test tree runs from dist-test/test/.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const binPath = path.resolve(__dirname, "..", "src", "bin.js");
const libPath = path.resolve(__dirname, "..", "..", "scripts", "build-info-lib.mjs");

/** Run the compiled CLI as a subprocess (stdin is a pipe: never a TTY). */
function runCli(args: string[]): { stdout: string; stderr: string; status: number | null } {
  const proc = spawnSync(process.execPath, [binPath, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, XROUTER_NO_UPDATE_CHECK: "1" },
  });
  // Trim so anchored regexes don't fight the trailing newline.
  return { stdout: (proc.stdout ?? "").trim(), stderr: (proc.stderr ?? "").trim(), status: proc.status };
}

/**
 * BUILD_ID shape: "<semver>+<YYYYMMDDHHmmss build> (<commit>[-dirty])".
 * A dev tree may legitimately be dirty, so -dirty is allowed here; the
 * release-side guarantee (clean stamps ship) is covered by the gitDirty
 * tests and the release preflight.
 */
const VERSION_STAMP = /^\d+\.\d+\.\d+\+\d{14} \([0-9a-f]{7,40}(?:-dirty)?\)$/;

// ---------------------------------------------------------------------------
// Non-interactive --version / -v / --help (v0.4.3 regression)
// ---------------------------------------------------------------------------

test("launch: --version in a non-interactive shell prints the version, not help", () => {
  assert.ok(fs.existsSync(binPath), "dist-test/bin.js is missing — run `npm test` (full build) first");
  const res = runCli(["--version"]);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  assert.match(res.stdout, VERSION_STAMP);
  assert.doesNotMatch(res.stdout, /Usage:/, "--version printed the help fallback");
});

test("launch: -v in a non-interactive shell prints the version, not help", () => {
  const res = runCli(["-v"]);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  assert.match(res.stdout, VERSION_STAMP);
  assert.doesNotMatch(res.stdout, /Usage:/, "-v printed the help fallback");
});

test("launch: --help in a non-interactive shell prints help", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  assert.match(res.stdout, /Usage:/);
});

test("launch: -h in a non-interactive shell prints help", () => {
  const res = runCli(["-h"]);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  assert.match(res.stdout, /Usage:/);
});

test("launch: bare xrouter in a non-interactive shell prints help and exits 0", () => {
  const res = runCli([]);
  assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
  assert.match(res.stdout, /Usage:/);
  assert.doesNotMatch(res.stdout, VERSION_STAMP);
});

// ---------------------------------------------------------------------------
// gitDirty — the -dirty release-leak mechanism (0.3.28)
// ---------------------------------------------------------------------------

/** Run git in a fixture repo; identity comes from -c flags (no global config). */
function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8", stdio: "pipe" },
  );
}

/** A fresh committed repo with `ignored.json` gitignored and present. */
function fixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-gitdirty-"));
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.json\n");
  fs.writeFileSync(path.join(dir, "ignored.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "tracked.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** Evaluate scripts/build-info-lib.mjs's gitDirty() with cwd = a fixture repo. */
function gitDirtyAt(cwd: string): boolean {
  const code = `import(${JSON.stringify(pathToFileURL(libPath).href)}).then((m) => process.stdout.write(String(m.gitDirty(process.cwd()))))`;
  const proc = spawnSync(process.execPath, ["-e", code], { cwd, encoding: "utf8" });
  assert.equal(proc.status, 0, `gitDirty probe failed:\n${proc.stderr}`);
  assert.ok(proc.stdout === "true" || proc.stdout === "false");
  return proc.stdout === "true";
}

test("gitDirty: ignored build artifacts never count as dirty (the 0.3.28 leak)", () => {
  const repo = fixtureRepo();
  try {
    // ignored.json exists on disk but is ignored — the exact condition
    // under which a build writing src/build-info.json must not dirty the
    // release stamp.
    assert.equal(fs.existsSync(path.join(repo, "ignored.json")), true);
    assert.equal(gitDirtyAt(repo), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("gitDirty: tracked modifications and untracked files do count", () => {
  const repo = fixtureRepo();
  try {
    fs.appendFileSync(path.join(repo, "tracked.txt"), "two\n");
    assert.equal(gitDirtyAt(repo), true);

    // Restore clean, then add an untracked (non-ignored) file.
    fs.writeFileSync(path.join(repo, "tracked.txt"), "one\n");
    assert.equal(gitDirtyAt(repo), false);
    fs.writeFileSync(path.join(repo, "untracked.txt"), "new\n");
    assert.equal(gitDirtyAt(repo), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
