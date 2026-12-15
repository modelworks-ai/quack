/**
 * Tests for OpenCode Desktop detection.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  desktopAppCandidates,
  findDesktopApp,
  findDesktopCli,
} from "../src/agents/opencode-desktop.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-desktop-test-"));
}

test("desktopAppCandidates: macOS checks ~/Applications then /Applications", () => {
  const candidates = desktopAppCandidates("darwin", "/Users/test", {});
  assert.deepEqual(candidates, [
    "/Users/test/Applications/OpenCode.app",
    "/Applications/OpenCode.app",
  ]);
});

test("desktopAppCandidates: Windows includes per-user and system installs", () => {
  const candidates = desktopAppCandidates("win32", "C:\\Users\\test", {
    LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
  });
  assert.ok(
    candidates.some((c) =>
      c.includes("Programs/OpenCode/OpenCode.exe"),
    ),
  );
  assert.ok(candidates.some((c) => c.includes("OpenCode.exe")));
});

test("desktopAppCandidates: Linux includes ~/Applications AppImage", () => {
  const candidates = desktopAppCandidates("linux", "/home/test", {});
  assert.ok(
    candidates.includes("/home/test/Applications/OpenCode.AppImage"),
  );
});

test("findDesktopApp: finds an app in ~/Applications", () => {
  const home = tmpDir();
  const app = path.join(home, "Applications", "OpenCode.app");
  fs.mkdirSync(app, { recursive: true });
  try {
    const found = findDesktopApp("darwin", home, {});
    assert.equal(found?.path, app);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("findDesktopCli: finds the CLI bundled inside the macOS app", () => {
  const home = tmpDir();
  const app = path.join(home, "Applications", "OpenCode.app");
  const cli = path.join(app, "Contents", "Resources", "opencode-cli");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "#!/bin/sh\n");
  fs.chmodSync(cli, 0o755);
  try {
    const found = findDesktopCli({ path: app, platform: "darwin" }, home, {});
    assert.equal(found, cli);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});