/**
 * Self-update: install-method detection, release lookup, verified
 * download, and the throttled startup update check.
 *
 * Install method decides the action: curl installs update themselves
 * in place (download, verify, swap `~/.xrouter/dist`), npm installs are
 * handed the matching `npm i -g` command, and git checkouts the
 * `git pull && npm run build` recipe. Nothing outside a curl install
 * is ever modified from here.
 *
 * @module
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { palette } from "./ui/color.js";
import { confirm } from "./ui/confirm.js";
import buildInfo from "./build-info.json" with { type: "json" };
import { GITHUB_REPO } from "./constants.js";
import { readState, writeState } from "./project.js";
import type { XrouterState } from "./types.js";
import { withSpinner } from "./spinner.js";

const VERSION = buildInfo.version;

/** GitHub API base (pointed at a local test server by unit tests). */
const API_BASE = process.env.XROUTER_API_BASE ?? "https://api.github.com";

/** Update-check interval: at most one metadata fetch per 24h. */
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Probe timeout: startup must never block on a slow network. */
const PROBE_TIMEOUT_MS = 3000;

/** Download timeout: interactive `xrouter update` may be slow, but not forever. */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/**
 * Budget the background startup probe may add to a quick command
 * (at most once per 24h): a GitHub response slower than this is
 * abandoned — the fetch is aborted so the process can exit, and the
 * next run retries.
 */
const NOTIFY_BUDGET_MS = 1500;

/** Seconds to wait after GitHub says "slow down" before retrying once. */
const RATE_LIMIT_RETRY_SECONDS = 5;

// ---------------------------------------------------------------------------
// version comparison
// ---------------------------------------------------------------------------

/**
 * Compare two versions in semver-ish order (accepts a leading `v` and a
 * partial tail like `1.2` or `1.2.3-beta`): -1 / 0 / +1.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function parseVersion(v: string): number[] {
  const core = v.trim().replace(/^v/i, "").split("-")[0];
  return core.split(".").map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
}

/** Normalize a GitHub tag to a bare version (`v1.2.3` -> `1.2.3`). */
export function tagToVersion(tag: string): string {
  return tag.replace(/^v/, "");
}

// ---------------------------------------------------------------------------
// startup check cache
// ---------------------------------------------------------------------------

/** Cache of the latest known release, persisted in `state.json`. */
export interface UpdateCheckState {
  last_check_ms: number;
  latest_version: string;
}

/** Whether a metadata fetch is due (never checked, or >24h ago). */
export function shouldProbeNow(state: XrouterState, nowMs: number): boolean {
  const check = state.update_check;
  if (!check || !check.latest_version) return true;
  return nowMs - check.last_check_ms >= CHECK_INTERVAL_MS;
}

/** Formatted dim notice block for a newer release (gcloud-style). */
function noticeBlock(latest: string, current: string): string {
  const C = palette(process.stderr);
  return [
    `${C.dim}A new version of xrouter is available: ${latest} (you are on ${current}).${C.reset}`,
    `${C.dim}To update, run:${C.reset}`,
    `${C.dim}  $ xrouter update${C.reset}`,
  ].join("\n");
}

/** The notice block when a newer release is already known, else null. */
export function updateNotice(
  state: XrouterState,
  currentVersion: string,
): string | null {
  const check = state.update_check;
  if (!check || !check.latest_version) return null;
  if (compareVersions(check.latest_version, currentVersion) <= 0) return null;
  return noticeBlock(check.latest_version, currentVersion);
}

/**
 * Update the last-check cache in state.json (atomically on the write
 * side; readState may fail on a concurrent write, so try both paths).
 */
export function recordLastUpdateCheck(
  latestVersion: string,
  nowMs: number = Date.now(),
): void {
  let next: XrouterState;
  try {
    next = readState();
  } catch {
    next = {} as XrouterState;
  }
  next.update_check = {
    last_check_ms: nowMs,
    latest_version: latestVersion,
  };
  try {
    writeState(next);
  } catch {
    // Lost a concurrent write — the other run's cache is equally fresh.
  }
}

/** Whether the update probe/notice is off for this invocation. */
function updateSuppressed(scan: {
  json: boolean;
  quiet: boolean;
  firstPositional: string | null;
}): boolean {
  if (process.env.XROUTER_NO_UPDATE_CHECK === "1") return true;
  if (scan.json || scan.quiet) return true;
  if (scan.firstPositional === "update") return true;
  if (process.argv.includes("--version") || process.argv.includes("-v")) return true;
  return false;
}

/**
 * Startup probe: refresh the update cache when the 24h window has
 * lapsed — awaited with a short budget so the process never lingers
 * on a pending fetch. Prints nothing; the nag happens at exit. Never
 * throws.
 */
export async function probeUpdateCache(scan: {
  json: boolean;
  quiet: boolean;
  firstPositional: string | null;
}): Promise<void> {
  if (updateSuppressed(scan)) return;

  let state: XrouterState;
  try {
    state = readState();
  } catch {
    state = {};
  }

  if (!shouldProbeNow(state, Date.now())) return;

  // Bounded refresh: a fast GitHub response updates the cache for the
  // exit notice; a slow one is aborted so this command's exit is not
  // delayed. Offline and throttled errors are swallowed either way.
  try {
    const latest = await fetchLatestVersion(NOTIFY_BUDGET_MS);
    recordLastUpdateCheck(latest, Date.now());
  } catch {
    // Offline or throttled: keep the old cache; the next run retries.
  }
}

/**
 * Exit nag (gcloud-style): after every command completes, print the
 * update notice when the cache knows of a newer release — the network
 * check is throttled to once per 24h, but the nag repeats on every
 * invocation until the user updates. Suppressed by --json/--quiet,
 * XROUTER_NO_UPDATE_CHECK=1, and for `update`/`--version`. Never
 * throws.
 */
export function printUpdateNotice(scan: {
  json: boolean;
  quiet: boolean;
  firstPositional: string | null;
}): void {
  if (updateSuppressed(scan)) return;

  let state: XrouterState;
  try {
    state = readState();
  } catch {
    state = {};
  }

  const notice = updateNotice(state, VERSION);
  if (notice) {
    // Leading newline: separate the nag from command output (or the
    // restored prompt after quitting an interactive session).
    process.stderr.write(`\n${notice}\n`);
  }
}

/**
 * Exit offer: the update nag with context, plus an interactive
 * yes/no prompt when stderr is a TTY — "a new version is available,
 * you are on X, update now?" Answering yes runs `xrouter update`
 * in place (curl installs self-update immediately; npm/dev prints
 * their recipe). Answering no keeps the nag coming on every run.
 * Non-interactive sessions (piped output, CI, tests) get the plain
 * printed block instead of a prompt, so nothing ever blocks. Never
 * throws.
 */
export async function offerUpdate(
  scan: {
    json: boolean;
    quiet: boolean;
    firstPositional: string | null;
  },
  opts: {
    /** Prompt instead of printing; defaults to "stderr is a TTY". */
    interactive?: boolean;
    /** The y/n ask; defaults to the shared confirm() helper. */
    ask?: (question: string) => Promise<boolean>;
    /** What a "yes" runs; defaults to the `xrouter update` flow. */
    onAccept?: () => Promise<void>;
  } = {},
): Promise<void> {
  if (updateSuppressed(scan)) return;

  let state: XrouterState;
  try {
    state = readState();
  } catch {
    state = {};
  }
  const check = state.update_check;
  if (!check || !check.latest_version) return;
  if (compareVersions(check.latest_version, VERSION) <= 0) return;

  const interactive = opts.interactive ?? (process.stderr.isTTY ?? false);
  if (!interactive) {
    printUpdateNotice(scan);
    return;
  }

  const C = palette(process.stderr);
  process.stderr.write(
    `\n${C.dim}A new version of xrouter is available: ${check.latest_version} (you are on ${VERSION}).${C.reset}\n`,
  );
  const ask = opts.ask ?? confirm;
  const go = await ask(`Update to ${check.latest_version} now?`);
  if (!go) {
    process.stderr.write(
      `${C.dim}You can update any time with \`xrouter update\`.${C.reset}\n`,
    );
    return;
  }
  try {
    const onAccept = opts.onAccept ?? (() => cmdUpdate({}));
    await onAccept();
  } catch (err) {
    process.stderr.write(
      `${C.dim}Update failed: ${(err as Error).message} — retry with \`xrouter update\`.${C.reset}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// GitHub releases
// ---------------------------------------------------------------------------

/** Bare latest version string from GitHub Releases. */
export async function fetchLatestVersion(
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<string> {
  const res = await fetchWithRetry(
    `${API_BASE}/repos/${GITHUB_REPO}/releases/latest`,
    { headers: { Accept: "application/vnd.github+json" } },
    timeoutMs,
  );
  if (!res.ok) throw new Error(`GitHub API: HTTP ${res.status}`);
  const body = (await res.json()) as { tag_name?: string };
  if (!body.tag_name) throw new Error("GitHub API: release has no tag_name");
  return tagToVersion(body.tag_name);
}

/** Downloadable asset names for a version (`v` prefix included). */
function assetNames(version: string): { tarball: string; checksum: string } {
  const tag = `v${version}`;
  return {
    tarball: `xrouter-${tag}.tar.gz`,
    checksum: `xrouter-${tag}.tar.gz.sha256`,
  };
}

/** GitHub asset URL for a release tag and file name. */
export function assetUrl(tag: string, file: string): string {
  return `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${file}`;
}

/** sha256 hex digest of a buffer. */
export function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// install-method detection
// ---------------------------------------------------------------------------

/** How this invocation was installed, and what update means for it. */
export type InstallMethod =
  | { kind: "curl"; installDir: string }
  | { kind: "npm"; message: string }
  | { kind: "dev"; message: string };

/** Classify the running binary's realpath. Never throws. */
export function detectInstallMethod(binPath: string | undefined): InstallMethod {
  if (!binPath) {
    return {
      kind: "npm",
      message: "Cannot locate the running binary — reinstall with:\n  npm i -g @modelworks/xrouter@latest",
    };
  }
  let real: string;
  try {
    real = realpathSync(binPath);
  } catch {
    real = binPath;
  }

  // npm global install: .../node_modules/@modelworks/xrouter/... — this
  // must be checked before the curl pattern below, because an npm bin
  // is also <pkg>/dist/bin.js and would otherwise be misclassified.
  const npmMarker = "node_modules/@modelworks/xrouter";
  if (real.includes(npmMarker)) {
    return {
      kind: "npm",
      message:
        "This xrouter was installed with npm — update it with:\n  npm i -g @modelworks/xrouter@latest",
    };
  }

  // Git checkout run via `npm link` or `node bin.js` (local dev, CI) —
  // checked before the curl pattern below, because a repo's own
  // <repo>/dist/bin.js matches that pattern too.
  try {
    for (let dir = dirname(real); ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) {
        return {
          kind: "dev",
          message:
            "This is a git checkout of xrouter — update it with:\n  git pull && npm install && npm run build",
        };
      }
      if (dir === dirname(dir)) break;
    }
  } catch {
    // Fall through to the curl pattern below.
  }

  // Curl install: .../<install-root>/dist/bin.js (the installer's
  // default is ~/.xrouter, but --target installs anywhere).
  const segments = real.split(/\/+/);
  if (
    segments.length >= 3 &&
    segments[segments.length - 1] === "bin.js" &&
    segments[segments.length - 2] === "dist"
  ) {
    return { kind: "curl", installDir: dirname(dirname(real)) };
  }

  return {
    kind: "npm",
    message:
      "Install method not recognized — reinstall with:\n  npm i -g @modelworks/xrouter@latest",
  };
}

// ---------------------------------------------------------------------------
// self-update
// ---------------------------------------------------------------------------

/**
 * Apply a release tarball over a curl install's dist directory:
 * verify the checksum, extract to a temp dir, validate the layout,
 * then swap it over the old dist with a rename (and roll back on any
 * failure).
 */
export function applyUpdateFromTarball(
  tarballPath: string,
  expectedSha256: string,
  installDir: string,
): void {
  // Verify before touching anything on disk.
  const actual = sha256Hex(readFileSync(tarballPath));
  if (actual !== expectedSha256) {
    throw new Error(
      `Checksum mismatch (expected ${expectedSha256}, got ${actual}). Aborting.`,
    );
  }

  // Extract into a temp dir *inside* the install dir so the final
  // rename is atomic on the same volume (tmpdir may be elsewhere).
  const work = mkdtempSync(join(installDir, ".update-tmp-"));
  try {
    execFileSync("tar", ["-xzf", tarballPath, "-C", work]);
    const stage = join(work, "package");
    if (!existsSync(stage) || !statSync(stage).isDirectory()) {
      throw new Error("Release tarball has an unexpected layout.");
    }
    const newDist = join(stage, "dist");
    if (!existsSync(join(newDist, "bin.js"))) {
      throw new Error("Release tarball is missing dist/bin.js.");
    }

    // Marker package.json: the install must survive `npm rm -rf
    // node_modules` cleanups that hoist out a marker-less copy.
    writeFileSync(
      join(newDist, "package.json"),
      JSON.stringify({ type: "module" }),
    );

    const dist = join(installDir, "dist");
    const backup = join(installDir, "dist.old");
    rmSync(backup, { recursive: true, force: true });
    mkdirSync(installDir, { recursive: true });

    if (existsSync(dist)) {
      renameSync(dist, backup);
    }
    try {
      renameSync(newDist, dist);
    } catch (err) {
      // Roll back so the user is left on the working old version.
      if (existsSync(backup)) {
        rmSync(dist, { recursive: true, force: true });
        renameSync(backup, dist);
      }
      throw err;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// download
// ---------------------------------------------------------------------------

/** Download a release tarball and its .sha256 sidecar to a temp dir. */
async function downloadRelease(
  version: string,
): Promise<{ tarballPath: string; sha256: string }> {
  const tag = `v${version}`;
  const { tarball, checksum } = assetNames(version);
  const dir = mkdtempSync(join(tmpdir(), "xrouter-download-"));
  const tarballPath = join(dir, tarball);

  try {
    // Checksum first: a mismatch after a long download is the expensive
    // failure, so fetch the 64-byte file before the tarball.
    const shaBuf = await downloadBinary(
      assetUrl(tag, checksum),
      DOWNLOAD_TIMEOUT_MS,
    );
    const expected = shaBuf.toString("utf8").trim().split(/\s+/)[0];

    const tarBuf = await downloadBinary(assetUrl(tag, tarball), DOWNLOAD_TIMEOUT_MS);
    writeFileSync(tarballPath, tarBuf);
    return { tarballPath, sha256: expected };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** GET a binary asset with a timeout and one retry after rate limits. */
async function downloadBinary(
  url: string,
  timeoutMs: number,
): Promise<Buffer> {
  const res = await fetchWithRetry(url, undefined, timeoutMs);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

// ---------------------------------------------------------------------------
// fetch with timeout + retry
// ---------------------------------------------------------------------------

/** fetch with an AbortController timeout and one rate-limit backoff. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetchOnce(url, init, timeoutMs);
  } catch (err) {
    if ((err as Error).name === "RateLimitedError") {
      await sleepAbortable(RATE_LIMIT_RETRY_SECONDS * 1000);
      return fetchOnce(url, init, timeoutMs);
    }
    throw err;
  }
}

async function fetchOnce(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": "xrouter-cli",
        ...(init?.headers ?? {}),
      },
    });
    if (res.status === 429 || res.status === 403) {
      const err = new Error(`HTTP ${res.status} from ${url}`);
      err.name = "RateLimitedError";
      throw err;
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function sleepAbortable(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ---------------------------------------------------------------------------
// `xrouter update` command
// ---------------------------------------------------------------------------

/**
 * `xrouter update [--check]`: report or install the latest release.
 * Safe to run from any install method; only curl installs modify
 * anything on disk.
 */
export async function cmdUpdate(opts: {
  check?: boolean;
}): Promise<void> {
  const method = detectInstallMethod(process.argv[1]);
  const C = palette(process.stdout);

  if (opts.check) {
    await runCheck();
    return;
  }

  switch (method.kind) {
    case "curl":
      await runSelfUpdate(method.installDir);
      break;
    case "npm":
    case "dev":
      console.log(method.message);
      console.log(
        `${C.dim}The latest release is always at github.com/${GITHUB_REPO}/releases${C.reset}`,
      );
      break;
  }

  async function runCheck(): Promise<void> {
    let latest: string;
    try {
      latest = await withSpinner("Checking for updates", () =>
        fetchLatestVersion(),
      );
    } catch (err) {
      console.error(`Could not check for updates: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }
    recordLastUpdateCheck(latest, Date.now());
    if (compareVersions(latest, VERSION) > 0) {
      console.log(`xrouter ${latest} is available (this is ${VERSION}).`);
      console.log("Run `xrouter update` to install it.");
    } else {
      console.log(`xrouter is up to date (${VERSION}).`);
    }
  }

  async function runSelfUpdate(distParent: string): Promise<void> {
    let latest: string;
    try {
      latest = await withSpinner("Checking for updates", () =>
        fetchLatestVersion(),
      );
    } catch (err) {
      console.error(`Could not check for updates: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }

    if (compareVersions(latest, VERSION) === 0) {
      console.log(`xrouter is up to date (${VERSION}).`);
      recordLastUpdateCheck(latest, Date.now());
      return;
    }

    console.log(`Updating xrouter ${VERSION} → ${latest}`);

    let paths: { tarballPath: string; sha256: string };
    try {
      paths = await withSpinner(
        `Downloading xrouter ${latest}`,
        () => downloadRelease(latest),
      );
    } catch (err) {
      console.error(`Could not download the release: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }

    try {
      applyUpdateFromTarball(paths.tarballPath, paths.sha256, distParent);
      recordLastUpdateCheck(latest, Date.now());
      console.log(`${C.green}xrouter ${latest} installed.${C.reset}`);
      console.log(`Path: ${join(distParent, "dist", "bin.js")}`);
      console.log(
        `${C.dim}Run \`xrouter --version\` to verify; this running process keeps v${VERSION} until the next launch.${C.reset}`,
      );
    } catch (err) {
      console.error(`Update failed: ${(err as Error).message}`);
      console.error(
        `${C.red}The previous version is intact — nothing was changed.${C.reset}`,
      );
      process.exitCode = 1;
    } finally {
      try {
        rmSync(dirname(paths.tarballPath), { recursive: true, force: true });
      } catch {
        // Temp cleanup is best-effort.
      }
    }
  }
}
