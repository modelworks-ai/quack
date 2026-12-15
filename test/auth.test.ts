/**
 * Tests for auth.ts pure functions: PKCE, path resolution, config dir.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";

import {
  LoginCancelledError,
  LoginTimeoutError,
  generateVerifier,
  computeChallenge,
  generateState,
  getConfigDir,
  credentialsPath,
  clientPath,
  getApiBase,
  loadCredentials,
  migrateLegacyConfig,
  waitForCallback,
} from "../src/auth.js";
import type { Credentials } from "../src/types.js";
import { withTempConfigHome } from "./helpers.js";

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

test("generateVerifier: returns base64url string of 43+ chars", () => {
  const v = generateVerifier();
  assert.equal(typeof v, "string");
  assert.ok(v.length >= 43, `verifier too short: ${v.length}`);
  // base64url charset only
  assert.match(v, /^[A-Za-z0-9_-]+$/);
});

test("generateVerifier: produces different values", () => {
  const a = generateVerifier();
  const b = generateVerifier();
  assert.notEqual(a, b);
});

test("computeChallenge: deterministic for same verifier", async () => {
  const verifier = "test-verifier-1234567890123456789012345678";
  const a = await computeChallenge(verifier);
  const b = await computeChallenge(verifier);
  assert.equal(a, b);
});

test("computeChallenge: different verifiers produce different challenges", async () => {
  const a = await computeChallenge("verifier-a-123456789012345678901234567");
  const b = await computeChallenge("verifier-b-123456789012345678901234567");
  assert.notEqual(a, b);
});

test("computeChallenge: S256 produces base64url", async () => {
  const challenge = await computeChallenge("test-verifier-1234567890123456789012345678");
  assert.match(challenge, /^[A-Za-z0-9_-]+$/);
});

test("generateState: returns hex string", () => {
  const s = generateState();
  assert.match(s, /^[0-9a-f]+$/);
  assert.ok(s.length >= 32);
});

test("generateState: produces different values", () => {
  assert.notEqual(generateState(), generateState());
});

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

test("getConfigDir: uses XDG_CONFIG_HOME when set", () => {
  const { dir, cleanup } = withTempConfigHome();
  try {
    assert.equal(getConfigDir(), `${dir}/xrouter`);
  } finally {
    cleanup();
  }
});

test("getConfigDir: falls back to ~/.config/xrouter", () => {
  const { cleanup } = withTempConfigHome();
  // with XDG unset, should use homedir
  delete process.env.XDG_CONFIG_HOME;
  try {
    const expected = `${process.env.HOME}/.config/xrouter`;
    assert.equal(getConfigDir(), expected);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Legacy (pre-rename) config migration
// ---------------------------------------------------------------------------

test("migrateLegacyConfig: copies quack credentials and client to xrouter", () => {
  const { dir, cleanup } = withTempConfigHome();
  try {
    fs.mkdirSync(path.join(dir, "quack"), { recursive: true });
    fs.writeFileSync(path.join(dir, "quack", "credentials.json"), "{}");
    fs.writeFileSync(path.join(dir, "quack", "client.json"), "{}");
    migrateLegacyConfig();
    assert.ok(fs.existsSync(path.join(dir, "xrouter", "credentials.json")));
    assert.ok(fs.existsSync(path.join(dir, "xrouter", "client.json")));
  } finally {
    cleanup();
  }
});

test("migrateLegacyConfig: no-op when the new location already has credentials", () => {
  const { dir, cleanup } = withTempConfigHome();
  try {
    fs.mkdirSync(path.join(dir, "xrouter"), { recursive: true });
    fs.writeFileSync(path.join(dir, "xrouter", "credentials.json"), '{"new":1}');
    fs.mkdirSync(path.join(dir, "quack"), { recursive: true });
    fs.writeFileSync(path.join(dir, "quack", "credentials.json"), '{"old":1}');
    migrateLegacyConfig();
    const kept = JSON.parse(
      fs.readFileSync(path.join(dir, "xrouter", "credentials.json"), "utf8"),
    );
    assert.deepEqual(kept, { new: 1 });
  } finally {
    cleanup();
  }
});

test("migrateLegacyConfig: no legacy dir is a silent no-op", () => {
  const { cleanup } = withTempConfigHome();
  try {
    migrateLegacyConfig();
    assert.equal(loadCredentials(), null);
  } finally {
    cleanup();
  }
});

test("loadCredentials: picks up migrated credentials from the quack dir", () => {
  const { dir, cleanup } = withTempConfigHome();
  try {
    fs.mkdirSync(path.join(dir, "quack"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "quack", "credentials.json"),
      JSON.stringify({ access_token: "tok", api_base: "https://example.test" }),
    );
    const creds = loadCredentials();
    assert.ok(creds);
    assert.equal(creds.access_token, "tok");
    assert.ok(fs.existsSync(path.join(dir, "xrouter", "credentials.json")));
  } finally {
    cleanup();
  }
});

test("credentialsPath: ends with credentials.json", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.ok(credentialsPath().endsWith("credentials.json"));
  } finally {
    cleanup();
  }
});

test("clientPath: ends with client.json", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.ok(clientPath().endsWith("client.json"));
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// getApiBase
// ---------------------------------------------------------------------------

test("getApiBase: env var takes precedence", () => {
  const prev = process.env.XROUTER_API_BASE;
  process.env.XROUTER_API_BASE = "https://custom.example.com";
  try {
    assert.equal(getApiBase(), "https://custom.example.com");
  } finally {
    if (prev === undefined) delete process.env.XROUTER_API_BASE;
    else process.env.XROUTER_API_BASE = prev;
  }
});

test("getApiBase: strips trailing slash", () => {
  const prev = process.env.XROUTER_API_BASE;
  process.env.XROUTER_API_BASE = "https://custom.example.com/";
  try {
    assert.equal(getApiBase(), "https://custom.example.com");
  } finally {
    if (prev === undefined) delete process.env.XROUTER_API_BASE;
    else process.env.XROUTER_API_BASE = prev;
  }
});

test("getApiBase: falls back to stored credentials api_base", () => {
  const prev = process.env.XROUTER_API_BASE;
  delete process.env.XROUTER_API_BASE;
  try {
    const creds: Credentials = {
      access_token: "x",
      refresh_token: "y",
      expires_at: 0,
      token_type: "Bearer",
      user_uid: "usr-x",
      api_base: "https://stored.example.com",
    };
    assert.equal(getApiBase(creds), "https://stored.example.com");
  } finally {
    if (prev === undefined) delete process.env.XROUTER_API_BASE;
    else process.env.XROUTER_API_BASE = prev;
  }
});

test("getApiBase: defaults to modelworks.ai", () => {
  const prev = process.env.XROUTER_API_BASE;
  delete process.env.XROUTER_API_BASE;
  try {
    assert.equal(getApiBase(null), "https://modelworks.ai");
  } finally {
    if (prev === undefined) delete process.env.XROUTER_API_BASE;
    else process.env.XROUTER_API_BASE = prev;
  }
});

// ---------------------------------------------------------------------------
// OAuth callback server
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait until port 8421 can be bound, proving the callback server closed. */
async function assertCallbackPortFree(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const free = await new Promise<boolean>((resolve) => {
      const server = http.createServer();
      server.once("error", () => resolve(false));
      server.listen(8421, "127.0.0.1", () => {
        server.close(() => resolve(true));
      });
    });
    if (free) return;
    await sleep(10);
  }
  assert.fail("callback port 8421 is still in use");
}

/** Fetch the callback endpoint, retrying until the server is listening. */
async function fetchCallback(query: string): Promise<Response> {
  let lastError: unknown;
  for (let i = 0; i < 30; i++) {
    try {
      return await fetch(`http://127.0.0.1:8421/callback${query}`, {
        headers: { connection: "close" },
      });
    } catch (err) {
      lastError = err;
      await sleep(10);
    }
  }
  throw lastError;
}

test("waitForCallback: resolves with the authorization code", async () => {
  const pending = waitForCallback("expected-state", { timeoutMs: 5000 });
  const res = await fetchCallback("?code=abc123&state=expected-state");
  await res.text();
  assert.equal(res.status, 200);
  assert.deepEqual(await pending, { code: "abc123" });
  await assertCallbackPortFree();
});

test("waitForCallback: rejects on OAuth error", async () => {
  const pending = waitForCallback("expected-state", { timeoutMs: 5000 });
  const rejection = assert.rejects(pending, /OAuth error: access_denied/);
  const res = await fetchCallback("?error=access_denied");
  await res.text();
  assert.equal(res.status, 400);
  await rejection;
  await assertCallbackPortFree();
});

test("waitForCallback: rejects on state mismatch", async () => {
  const pending = waitForCallback("expected-state", { timeoutMs: 5000 });
  const rejection = assert.rejects(pending, /missing code or state mismatch/);
  const res = await fetchCallback("?code=abc&state=wrong");
  await res.text();
  assert.equal(res.status, 400);
  await rejection;
  await assertCallbackPortFree();
});

test("waitForCallback: times out and releases the port", async () => {
  await assert.rejects(
    waitForCallback("expected-state", { timeoutMs: 25 }),
    LoginTimeoutError,
  );
  await assertCallbackPortFree();
});

test("waitForCallback: abort rejects and releases the port", async () => {
  const controller = new AbortController();
  const pending = waitForCallback("expected-state", {
    timeoutMs: 5000,
    signal: controller.signal,
  });
  const rejection = assert.rejects(pending, LoginCancelledError);
  controller.abort();
  await rejection;
  await assertCallbackPortFree();
});

test("waitForCallback: already-aborted signal rejects immediately", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    waitForCallback("expected-state", {
      timeoutMs: 5000,
      signal: controller.signal,
    }),
    LoginCancelledError,
  );
});
