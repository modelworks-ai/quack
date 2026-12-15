/**
 * OpenCode Desktop agent — launches the desktop app with the same
 * ModelWorks catalog/proxy as the CLI agent.
 *
 * The desktop app talks to a background `opencode-cli serve --service`.
 * That service is long-lived, so passing OPENCODE_CONFIG to the app is not
 * enough; we also persist the config path in the service's env config
 * (`opencode service set env OPENCODE_CONFIG <file>`) and restore it on exit.
 *
 * @module
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveDefaultModel } from "../catalog.js";
import { hasBinary, hasBinaryAt } from "./detect.js";
import {
  buildOpenCodeConfig,
  runOpenCodeSession,
  type OpenCodeSessionTarget,
  type OpenCodeSpawnSpec,
} from "./opencode.js";
import type {
  Agent,
  AgentContext,
  LaunchOptions,
  LaunchResult,
} from "./types.js";

export interface DesktopApp {
  /** Absolute app/binary path, or a PATH command. */
  path: string;
  platform: NodeJS.Platform;
}

export interface ResolvedDesktop {
  app: DesktopApp;
  /** OpenCode CLI used to configure the background service, if found. */
  cli: string | null;
}

/** Candidate desktop install paths for a platform. Pure for testability. */
export function desktopAppCandidates(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "darwin") {
    return [
      path.join(home, "Applications", "OpenCode.app"),
      "/Applications/OpenCode.app",
    ];
  }

  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 =
      env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    return [
      path.join(localAppData, "Programs", "OpenCode", "OpenCode.exe"),
      path.join(localAppData, "OpenCode", "OpenCode.exe"),
      path.join(programFiles, "OpenCode", "OpenCode.exe"),
      path.join(programFilesX86, "OpenCode", "OpenCode.exe"),
      path.join(home, "Applications", "OpenCode.exe"),
    ];
  }

  return [
    path.join(home, "Applications", "OpenCode.AppImage"),
    path.join(home, "Applications", "opencode-desktop.AppImage"),
    "/opt/OpenCode/OpenCode.AppImage",
    "/opt/OpenCode/opencode-desktop",
    "/usr/bin/opencode-desktop",
    "/usr/local/bin/opencode-desktop",
  ];
}

/** Find an AppImage in a directory (Linux users may rename downloads). */
function findAppImage(dir: string): string | null {
  try {
    const match = fs
      .readdirSync(dir)
      .find(
        (entry) =>
          /^OpenCode.*\.AppImage$/i.test(entry) ||
          /^opencode-desktop.*\.AppImage$/i.test(entry),
      );
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

/** Locate the installed OpenCode Desktop app. */
export function findDesktopApp(
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): DesktopApp | null {
  for (const candidate of desktopAppCandidates(platform, home, env)) {
    if (hasBinaryAt(candidate)) return { path: candidate, platform };
  }

  if (platform === "linux") {
    const appImage = findAppImage(path.join(home, "Applications"));
    if (appImage) return { path: appImage, platform };
  }

  if (hasBinary("opencode-desktop")) {
    return { path: "opencode-desktop", platform };
  }

  return null;
}

/** Newest file in a directory matching `pattern` (for staged CLI versions). */
function newestMatch(dir: string, pattern: RegExp): string | null {
  try {
    const matches = fs
      .readdirSync(dir)
      .filter((entry) => pattern.test(entry))
      .map((entry) => {
        const full = path.join(dir, entry);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return matches[0]?.full ?? null;
  } catch {
    return null;
  }
}

/**
 * Find the OpenCode CLI that can configure the desktop background service.
 *
 * Prefer the app's own CLI, then the staged per-user CLI, then a CLI on PATH.
 */
export function findDesktopCli(
  app: DesktopApp,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const candidates: string[] = [];
  const cliName = app.platform === "win32" ? "opencode-cli.exe" : "opencode-cli";

  if (app.platform === "darwin") {
    candidates.push(
      path.join(app.path, "Contents", "Resources", "opencode-cli"),
    );
    candidates.push(
      path.join(
        home,
        "Library",
        "Application Support",
        "ai.opencode.desktop",
        "cli",
      ),
    );
  } else {
    const dir = path.dirname(app.path);
    candidates.push(path.join(dir, "resources", cliName));
    candidates.push(path.join(dir, cliName));
    const userData =
      app.platform === "win32"
        ? path.join(
            env.APPDATA ?? path.join(home, "AppData", "Roaming"),
            "ai.opencode.desktop",
            "cli",
          )
        : path.join(
            env.XDG_CONFIG_HOME ?? path.join(home, ".config"),
            "ai.opencode.desktop",
            "cli",
          );
    candidates.push(userData);
  }

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) {
        const staged = newestMatch(candidate, /^opencode-cli(?:\.exe)?$/i);
        if (staged) return staged;
        continue;
      }
    } catch {
      // Not a directory; check as an executable below.
    }
    if (hasBinaryAt(candidate)) return candidate;
  }

  const userCli = path.join(
    home,
    ".opencode",
    "bin",
    app.platform === "win32" ? "opencode.exe" : "opencode",
  );
  if (hasBinaryAt(userCli)) return userCli;
  if (hasBinary("opencode-cli")) return "opencode-cli";
  if (hasBinary("opencode")) return "opencode";
  return null;
}

// ── Service env injection ──────────────────────────────────────────────────

interface ServiceEnvChange {
  key: string;
  previous: string | undefined;
}

interface ServiceEnvRestore {
  cli: string;
  changes: ServiceEnvChange[];
}

function readServiceEnv(cli: string): Record<string, string> | null {
  const result = spawnSync(cli, ["service", "get", "env"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") env[key] = value;
    }
    return env;
  } catch {
    return null;
  }
}

function setServiceEnv(cli: string, key: string, value: string): boolean {
  const result = spawnSync(cli, ["service", "set", "env", key, value], {
    encoding: "utf8",
    timeout: 30000,
  });
  return result.status === 0;
}

function unsetServiceEnv(cli: string, key: string): boolean {
  const result = spawnSync(cli, ["service", "unset", "env", key], {
    encoding: "utf8",
    timeout: 30000,
  });
  return result.status === 0;
}

/**
 * Point the desktop background service at our generated config.
 *
 * Returns a restore handle, or null if the service could not be configured.
 * Already-correct values are left alone so we don't restart the service
 * unnecessarily.
 */
function injectDesktopConfig(
  cli: string | null,
  configFile: string,
): ServiceEnvRestore | null {
  if (!cli) return null;
  const previous = readServiceEnv(cli);
  if (previous === null) return null;

  const desired: Record<string, string> = {
    OPENCODE_CONFIG: configFile,
    OPENCODE_CONFIG_CONTENT: "",
  };
  const changes: ServiceEnvChange[] = [];

  for (const [key, value] of Object.entries(desired)) {
    if (previous[key] === value) continue;
    if (!setServiceEnv(cli, key, value)) {
      // Roll back what we already changed.
      for (const change of changes.reverse()) {
        if (change.previous === undefined) unsetServiceEnv(cli, change.key);
        else setServiceEnv(cli, change.key, change.previous);
      }
      return null;
    }
    changes.push({ key, previous: previous[key] });
  }

  return { cli, changes };
}

function restoreDesktopConfig(state: ServiceEnvRestore | null): void {
  if (!state) return;
  for (const change of state.changes.reverse()) {
    if (change.previous === undefined) unsetServiceEnv(state.cli, change.key);
    else setServiceEnv(state.cli, change.key, change.previous);
  }
}

// ── Agent ──────────────────────────────────────────────────────────────────

let activeRestore: ServiceEnvRestore | null = null;

function printDesktopInstallHint(): void {
  console.error("\n✗ OpenCode Desktop is not installed.\n");
  console.error("Install it from https://opencode.ai/desktop");
  console.error("  macOS:   brew install --cask opencode-desktop");
  console.error("  Windows: run the installer from the desktop page");
  console.error("  Linux:   put the AppImage in ~/Applications");
  console.error("");
}

const desktopTarget: OpenCodeSessionTarget = {
  name: "opencode-desktop",
  resolve() {
    const app = findDesktopApp();
    if (!app) return null;
    return { app, cli: findDesktopCli(app) } satisfies ResolvedDesktop;
  },
  describe(resolved) {
    const r = resolved as ResolvedDesktop;
    return `${r.app.path}${r.cli ? ` (cli: ${r.cli})` : " (cli: not found)"}`;
  },
  printInstallHint: printDesktopInstallHint,
  spawn(resolved, configFile): OpenCodeSpawnSpec {
    const r = resolved as ResolvedDesktop;

    if (r.cli) {
      activeRestore = injectDesktopConfig(r.cli, configFile);
      if (!activeRestore) {
        console.error(
          "[xrouter] warning: could not configure OpenCode Desktop's background service; models may not appear until it restarts.",
        );
      }
    } else {
      console.error(
        "[xrouter] warning: could not find OpenCode's CLI; relying on the app launch environment.",
      );
    }

    const env = {
      OPENCODE_CONFIG: configFile,
      OPENCODE_CONFIG_CONTENT: "",
      XROUTER_API_KEY: "xrouter",
    };

    if (r.app.platform === "darwin") {
      const args = ["-W"];
      for (const [key, value] of Object.entries(env)) {
        args.push("--env", `${key}=${value}`);
      }
      args.push(r.app.path);
      return { command: "open", args, env };
    }

    return { command: r.app.path, args: [], env };
  },
  cleanup() {
    restoreDesktopConfig(activeRestore);
    activeRestore = null;
  },
};

/** The OpenCode Desktop agent plugin. */
export const opencodeDesktopAgent: Agent = {
  name: "opencode-desktop",
  description: "Launch the OpenCode desktop app with ModelWorks circuits",
  binary: "opencode-desktop",
  installHints: [
    "macOS: brew install --cask opencode-desktop",
    "Windows/Linux: https://opencode.ai/desktop",
  ],
  isAvailable() {
    return findDesktopApp() !== null;
  },

  buildConfig(ctx: AgentContext): Record<string, string> {
    const defaultModel = resolveDefaultModel(ctx.config, ctx.catalog);
    const config = buildOpenCodeConfig(
      ctx.catalog,
      ctx.proxyPort,
      defaultModel,
    );
    return {
      OPENCODE_CONFIG: JSON.stringify(config, null, 2),
    };
  },

  async launch(ctx: AgentContext, opts: LaunchOptions): Promise<LaunchResult> {
    return runOpenCodeSession(ctx, opts, desktopTarget);
  },
};