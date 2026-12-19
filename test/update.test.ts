/**
 * Tests for update.ts: version comparison, the throttled startup
 * notice, install-method detection, and the verified tarball swap.
 *
 * @module
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  applyUpdateFromTarball,
  assetUrl,
  compareVersions,
  detectInstallMethod,
  fetchLatestVersion,
  maybeNotifyUpdate,
  recordLastUpdateCheck,
  sha256Hex,
  shouldProbeNow,
  tagToVersion,
  updateNotice,
} from "../src/update.js";
import { mockFetch, withXrouterConfigHome } from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Capture process.stderr writes for the duration of `fn`. */
async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return chunks.join("");
}

/** Set an env var for one test and restore it afterwards. */
function withEnv(
  name: string,
  value: string | undefined,
  fn: () => Promise<void> | void,
): () => Promise<void> {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return async () => {
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    }
  };
}

// ---------------------------------------------------------------------------
// version comparison
// ---------------------------------------------------------------------------

test("compareVersions: equality and ordering", () => {
  assert.equal(compareVersions("0.4.4", "0.4.4"), 0);
  assert.equal(compareVersions("0.4.5", "0.4.4"), 1);
  assert.equal(compareVersions("0.4.4", "0.4.5"), -1);
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
});

test("compareVersions: accepts a leading v and partial tails", () => {
  assert.equal(compareVersions("v0.4.4", "0.4.4"), 0);
  assert.equal(compareVersions("0.5", "0.4.4"), 1);
  assert.equal(compareVersions("0.4", "0.4.4"), -1);
});

test("compareVersions: prerelease tails compare by their core", () => {
  // Documented behavior: `1.2.3-beta` parses as `1.2.3`.
  assert.equal(compareVersions("0.5.0-beta", "0.4.4"), 1);
  assert.equal(compareVersions("0.5.0-beta", "0.5.0"), 0);
});

test("tagToVersion: strips the leading v", () => {
  assert.equal(tagToVersion("v1.2.3"), "1.2.3");
  assert.equal(tagToVersion("1.2.3"), "1.2.3");
});

// ---------------------------------------------------------------------------
// startup check cache
// ---------------------------------------------------------------------------

test("shouldProbeNow: true when never checked or cache is empty", () => {
  assert.equal(shouldProbeNow({}, Date.now()), true);
  assert.equal(
    shouldProbeNow(
      { update_check: { last_check_ms: Date.now(), latest_version: "" } },
      Date.now(),
    ),
    true,
  );
});

test("shouldProbeNow: false within 24h, true after", () => {
  const now = Date.now();
  assert.equal(
    shouldProbeNow(
      { update_check: { last_check_ms: now - 1000, latest_version: "0.4.4" } },
      now,
    ),
    false,
  );
  assert.equal(
    shouldProbeNow(
      { update_check: { last_check_ms: now - DAY_MS - 1, latest_version: "0.4.4" } },
      now,
    ),
    true,
  );
});

test("updateNotice: null without cache, on same, or on older versions", () => {
  assert.equal(updateNotice({}, "0.4.4"), null);
  assert.equal(
    updateNotice(
      { update_check: { last_check_ms: 0, latest_version: "0.4.4" } },
      "0.4.4",
    ),
    null,
  );
  assert.equal(
    updateNotice(
      { update_check: { last_check_ms: 0, latest_version: "0.4.3" } },
      "0.4.4",
    ),
    null,
  );
});

test("updateNotice: names the newer version and the update command", () => {
  const line = updateNotice(
    { update_check: { last_check_ms: 0, latest_version: "0.4.9" } },
    "0.4.4",
  );
  assert.ok(line !== null);
  assert.ok(line.includes("0.4.9"));
  assert.ok(line.includes("xrouter update"));
});

// ---------------------------------------------------------------------------
// GitHub latest-release lookup
// ---------------------------------------------------------------------------

test("fetchLatestVersion: returns the bare version from a v-tag", async () => {
  const { calls, cleanup } = mockFetch({
    "GET /repos/x-route/xrouter/releases/latest": { json: { tag_name: "v0.4.5" } },
  });
  try {
    assert.equal(await fetchLatestVersion(), "0.4.5");
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});

test("fetchLatestVersion: HTTP errors throw", async () => {
  const { cleanup } = mockFetch({
    "GET /repos/x-route/xrouter/releases/latest": { status: 500 },
  });
  try {
    await assert.rejects(fetchLatestVersion(), /HTTP 500/);
  } finally {
    cleanup();
  }
});

test("fetchLatestVersion: a release without tag_name throws", async () => {
  const { cleanup } = mockFetch({
    "GET /repos/x-route/xrouter/releases/latest": { json: {} },
  });
  try {
    await assert.rejects(fetchLatestVersion(), /tag_name/);
  } finally {
    cleanup();
  }
});

test("assetUrl: points at the canonical repo's release download", () => {
  assert.equal(
    assetUrl("v0.4.5", "xrouter-v0.4.5.tar.gz"),
    "https://github.com/x-route/xrouter/releases/download/v0.4.5/xrouter-v0.4.5.tar.gz",
  );
});

// ---------------------------------------------------------------------------
// install-method detection
// ---------------------------------------------------------------------------

test("detectInstallMethod: curl layout yields the install root", () => {
  const method = detectInstallMethod("/fake/home/.xrouter/dist/bin.js");
  assert.equal(method.kind, "curl");
  if (method.kind === "curl") {
    assert.equal(method.installDir, "/fake/home/.xrouter");
  }
});

test("detectInstallMethod: npm marker beats the curl pattern", () => {
  // An npm bin path is also <pkg>/dist/bin.js — it must be classified
  // npm, not curl, or self-update would clobber the npm install.
  const method = detectInstallMethod(
    "/usr/local/lib/node_modules/@modelworks/xrouter/dist/bin.js",
  );
  assert.equal(method.kind, "npm");
});

test("detectInstallMethod: plain npm path yields the npm hint", () => {
  const method = detectInstallMethod(
    "/usr/local/lib/node_modules/@modelworks/xrouter/bin.js",
  );
  assert.equal(method.kind, "npm");
  if (method.kind === "npm") {
    assert.match(method.message, /npm i -g @modelworks\/xrouter@latest/);
  }
});

test("detectInstallMethod: git checkout yields the dev hint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-dev-"));
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  try {
    const method = detectInstallMethod(path.join(dir, "dist-test", "bin.js"));
    assert.equal(method.kind, "dev");
    if (method.kind === "dev") {
      assert.match(method.message, /git pull/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("detectInstallMethod: a repo's own dist/bin.js is dev, not curl", () => {
  // The dev walk must win over the curl pattern: <repo>/dist/bin.js
  // matches both, and self-updating a git checkout would clobber the
  // repo's build output instead of printing the git pull recipe.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-dev-"));
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  try {
    const method = detectInstallMethod(path.join(dir, "dist", "bin.js"));
    assert.equal(method.kind, "dev");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("detectInstallMethod: missing binary path falls back to the npm hint", () => {
  const method = detectInstallMethod(undefined);
  assert.equal(method.kind, "npm");
});

// ---------------------------------------------------------------------------
// startup notice orchestration
// ---------------------------------------------------------------------------

test("maybeNotifyUpdate: fresh cache prints the notice without fetching", async () => {
  const { cleanup: home } = withXrouterConfigHome(undefined, {
    update_check: { last_check_ms: Date.now(), latest_version: "9.9.9" },
  });
  const { calls, cleanup } = mockFetch({});
  try {
    const out = await captureStderr(() =>
      maybeNotifyUpdate({ json: false, quiet: false, firstPositional: "models" }),
    );
    assert.match(out, /9\.9\.9/);
    assert.match(out, /xrouter update/);
    assert.equal(calls.length, 0); // fresh cache: no network
  } finally {
    cleanup();
    home();
  }
});

test("maybeNotifyUpdate: stale cache fetches, records, and notifies on newer", async () => {
  const { dir, cleanup: home } = withXrouterConfigHome();
  const { cleanup } = mockFetch({
    "GET /repos/x-route/xrouter/releases/latest": { json: { tag_name: "v9.9.9" } },
  });
  try {
    const out = await captureStderr(() =>
      maybeNotifyUpdate({ json: false, quiet: false, firstPositional: null }),
    );
    assert.match(out, /9\.9\.9/);
    const state = JSON.parse(
      fs.readFileSync(path.join(dir, "state.json"), "utf8"),
    );
    assert.equal(state.update_check.latest_version, "9.9.9");
    assert.ok(typeof state.update_check.last_check_ms === "number");
  } finally {
    cleanup();
    home();
  }
});

test("maybeNotifyUpdate: same version records the cache but stays quiet", async () => {
  const { dir, cleanup: home } = withXrouterConfigHome();
  const { cleanup } = mockFetch({
    "GET /repos/x-route/xrouter/releases/latest": { json: { tag_name: "v0.0.1" } },
  });
  try {
    const out = await captureStderr(() =>
      maybeNotifyUpdate({ json: false, quiet: false, firstPositional: null }),
    );
    assert.equal(out, "");
    const state = JSON.parse(
      fs.readFileSync(path.join(dir, "state.json"), "utf8"),
    );
    assert.equal(state.update_check.latest_version, "0.0.1");
  } finally {
    cleanup();
    home();
  }
});

test("maybeNotifyUpdate: network failure is swallowed, cache untouched", async () => {
  const { dir, cleanup: home } = withXrouterConfigHome();
  const { cleanup } = mockFetch({}); // no routes: every fetch throws
  try {
    const out = await captureStderr(() =>
      maybeNotifyUpdate({ json: false, quiet: false, firstPositional: null }),
    );
    assert.equal(out, "");
    assert.equal(fs.existsSync(path.join(dir, "state.json")), false);
  } finally {
    cleanup();
    home();
  }
});

test("maybeNotifyUpdate: XROUTER_NO_UPDATE_CHECK=1 suppresses everything", async () => {
  const { cleanup: home } = withXrouterConfigHome(undefined, {
    update_check: { last_check_ms: Date.now(), latest_version: "9.9.9" },
  });
  const { calls, cleanup } = mockFetch({});
  const run = withEnv("XROUTER_NO_UPDATE_CHECK", "1", async () => {
    const out = await captureStderr(() =>
      maybeNotifyUpdate({ json: false, quiet: false, firstPositional: null }),
    );
    assert.equal(out, "");
    assert.equal(calls.length, 0);
  });
  try {
    await run();
  } finally {
    cleanup();
    home();
  }
});

test("maybeNotifyUpdate: --json and the update command suppress the notice", async () => {
  const { cleanup: home } = withXrouterConfigHome(undefined, {
    update_check: { last_check_ms: Date.now(), latest_version: "9.9.9" },
  });
  const { calls, cleanup } = mockFetch({});
  try {
    const outJson = await captureStderr(() =>
      maybeNotifyUpdate({ json: true, quiet: false, firstPositional: null }),
    );
    const outUpdate = await captureStderr(() =>
      maybeNotifyUpdate({ json: false, quiet: false, firstPositional: "update" }),
    );
    assert.equal(outJson, "");
    assert.equal(outUpdate, "");
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
    home();
  }
});

// ---------------------------------------------------------------------------
// verified tarball swap
// ---------------------------------------------------------------------------

/** Build a fake release tarball: `package/dist/bin.js` with the given content. */
function makeReleaseTarball(
  dir: string,
  binContent: string,
): { tarballPath: string; sha256: string } {
  const stage = path.join(dir, "stage");
  fs.mkdirSync(path.join(stage, "package", "dist"), { recursive: true });
  fs.writeFileSync(path.join(stage, "package", "dist", "bin.js"), binContent);
  fs.writeFileSync(path.join(stage, "package", "dist", "extra.js"), "// extra\n");
  const tarballPath = path.join(dir, "release.tar.gz");
  execFileSync("tar", ["-czf", tarballPath, "-C", stage, "package"]);
  return { tarballPath, sha256: sha256Hex(fs.readFileSync(tarballPath)) };
}

/** A fake curl install dir with an old dist. */
function makeInstallDir(): string {
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-install-"));
  fs.mkdirSync(path.join(installDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(installDir, "dist", "bin.js"), "// old\n");
  return installDir;
}

/** Leftover staging dirs in the install root (must be none after a run). */
function stagingLeftovers(installDir: string): string[] {
  return fs
    .readdirSync(installDir)
    .filter((name) => name.startsWith(".update-tmp-"));
}

test("applyUpdateFromTarball: swaps dist, writes the marker, cleans up", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-rel-"));
  const installDir = makeInstallDir();
  try {
    const { tarballPath, sha256 } = makeReleaseTarball(work, "// new bin\n");
    applyUpdateFromTarball(tarballPath, sha256, installDir);

    const dist = path.join(installDir, "dist");
    assert.equal(
      fs.readFileSync(path.join(dist, "bin.js"), "utf8"),
      "// new bin\n",
    );
    assert.ok(fs.existsSync(path.join(dist, "extra.js")));
    // marker package.json for npm cleanups that hoist marker-less copies
    const marker = JSON.parse(
      fs.readFileSync(path.join(dist, "package.json"), "utf8"),
    );
    assert.deepEqual(marker, { type: "module" });
    assert.equal(fs.existsSync(path.join(installDir, "dist.old")), false);
    assert.deepEqual(stagingLeftovers(installDir), []);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test("applyUpdateFromTarball: checksum mismatch aborts before touching disk", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-rel-"));
  const installDir = makeInstallDir();
  try {
    const { tarballPath } = makeReleaseTarball(work, "// new bin\n");
    assert.throws(
      () => applyUpdateFromTarball(tarballPath, "deadbeef", installDir),
      /Checksum mismatch/,
    );
    assert.equal(
      fs.readFileSync(path.join(installDir, "dist", "bin.js"), "utf8"),
      "// old\n",
    );
    assert.deepEqual(stagingLeftovers(installDir), []);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test("applyUpdateFromTarball: bad layout keeps the old dist intact", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-rel-"));
  const installDir = makeInstallDir();
  try {
    // A tarball whose package/ has no dist/bin.js.
    const stage = path.join(work, "stage");
    fs.mkdirSync(path.join(stage, "package"), { recursive: true });
    fs.writeFileSync(path.join(stage, "package", "README.md"), "nope\n");
    const tarballPath = path.join(work, "bad.tar.gz");
    execFileSync("tar", ["-czf", tarballPath, "-C", stage, "package"]);
    const sha256 = sha256Hex(fs.readFileSync(tarballPath));

    assert.throws(
      () => applyUpdateFromTarball(tarballPath, sha256, installDir),
      /unexpected layout|missing dist\/bin\.js/,
    );
    assert.equal(
      fs.readFileSync(path.join(installDir, "dist", "bin.js"), "utf8"),
      "// old\n",
    );
    assert.deepEqual(stagingLeftovers(installDir), []);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// last-check cache persistence
// ---------------------------------------------------------------------------

test("recordLastUpdateCheck: writes the cache and preserves other state", () => {
  const { dir, cleanup } = withXrouterConfigHome(undefined, {
    last_agent: "opencode",
  });
  try {
    recordLastUpdateCheck("0.4.9", 1234);
    const state = JSON.parse(
      fs.readFileSync(path.join(dir, "state.json"), "utf8"),
    );
    assert.equal(state.last_agent, "opencode");
    assert.deepEqual(state.update_check, {
      last_check_ms: 1234,
      latest_version: "0.4.9",
    });
  } finally {
    cleanup();
  }
});
