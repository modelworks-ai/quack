/**
 * OpenCode agent — injects the ModelWorks catalog as a single
 * OpenAI-compatible provider plus the global ModelWorks x.MCP server.
 *
 * @module
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getConfigDir, refreshToken } from "../auth.js";
import { loadCredentials } from "../auth.js";
import {
  circuitDisplayName,
  modelMetaFields,
  resolveDefaultModel as resolveCatalogDefaultModel,
  usdPerMillion,
} from "../catalog.js";
import { fetchRunFromApi, saveRunRecord } from "../history.js";
import { createInputOptimizer } from "../optimizer.js";
import { startProxy } from "../proxy.js";
import { CatalogRouter } from "../router.js";
import { createContextOptimizer } from "../context/index.js";
import type { ContextOptimizer } from "../context/index.js";
import type {
  Catalog,
  Credentials,
  OpenCodeConfig,
  OpenCodeModel,
  OpenCodeProvider,
  ProxyHandle,
  XrouterConfig,
  RunCircuitInfo,
} from "../types.js";
import { hasBinary, hasBinaryAt } from "./detect.js";
import type { Agent, AgentContext, LaunchOptions, LaunchResult } from "./types.js";

import buildInfo from "../build-info.json" with { type: "json" };
const AGENT_VERSION = buildInfo.version;
const AGENT_BUILD = `${AGENT_VERSION}+${buildInfo.build} (${buildInfo.commit}${buildInfo.dirty ? "-dirty" : ""})`;

/** npm package for OpenAI-compatible providers. */
const OPENAI_COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible";

/** Resolve the opencode binary: prefer V2 (MCP 2.0 support), fall back to V1. */
function resolveOpencodeBinary(): { bin: string; isV2: boolean } | null {
  if (hasBinary("opencode2")) return { bin: "opencode2", isV2: true };
  const v2Path = path.join(os.homedir(), ".opencode", "bin", "opencode2");
  if (hasBinaryAt(v2Path)) return { bin: v2Path, isV2: true };
  if (hasBinary("opencode")) return { bin: "opencode", isV2: false };
  return null;
}

/** Install methods for opencode, in priority order. */
const OPENCODE_INSTALL = [
  { label: "curl", cmd: "curl -fsSL https://opencode.ai/install | bash", check: () => hasBinary("curl") },
  { label: "npm", cmd: "npm i -g @opencode/cli", check: () => hasBinary("npm") },
  { label: "bun", cmd: "bun install -g @opencode/cli", check: () => hasBinary("bun") },
  { label: "brew", cmd: "brew install opencode", check: () => hasBinary("brew") },
];

/** Resolve the model OpenCode should open with. */
export function resolveDefaultModel(
  config: XrouterConfig,
  catalog: Catalog,
): string {
  return resolveCatalogDefaultModel(config, catalog);
}

/** Build the OpenCode config from the resolved catalog. */
export function buildOpenCodeConfig(
  catalog: Catalog,
  port: number,
  defaultModel?: string | null,
): OpenCodeConfig {
  const proxyBase = `http://localhost:${port}`;
  const provider: OpenCodeProvider = {
    name: "ModelWorks",
    package: OPENAI_COMPATIBLE_PACKAGE,
    settings: {
      baseURL: `${proxyBase}/router/query`,
      // Dummy key — the proxy overrides auth.
      apiKey: "xrouter",
    },
    models: {},
  };

  for (const family of catalog.families) {
    const meta = modelMetaFields(family.meta);

    // Fake family-router model. The proxy recognizes the family id in the
    // request's `model` field and routes to a real circuit.
    const routerModel: OpenCodeModel = {
      name: `[${family.name}] Auto Route`,
      family: family.id,
      ...meta,
    };
    const floor = familyPriceFloorForOpenCode(family);
    if (floor) {
      routerModel.cost = {
        input: usdPerMillion(floor.input),
        output: usdPerMillion(floor.output),
      };
    }
    provider.models[family.id] = routerModel;

    // Pinned circuit entries.
    for (const circuit of family.circuits) {
      if (!circuit.available || !circuit.enabled) continue;
      const model: OpenCodeModel = {
        name: circuitModelName(family.name, circuitDisplayName(circuit)),
        family: family.id,
        ...meta,
      };
      if (circuit.pricing) {
        model.cost = {
          input: usdPerMillion(circuit.pricing.input_per_token),
          output: usdPerMillion(circuit.pricing.output_per_token),
        };
        if (circuit.pricing.cache_read_per_token !== null) {
          model.cost.cache = {
            read: usdPerMillion(circuit.pricing.cache_read_per_token),
          };
        }
      }
      provider.models[circuit.model_id] = model;
    }
  }

  const config: OpenCodeConfig = {
    $schema: "https://opencode.ai/config.json",
    mcp: {
      servers: {
        "ModelWorks x.MCP": {
          type: "remote",
          url: `${proxyBase}/api/x.mcp`,
          oauth: false,
          // x.mcp requires MCP 2.0 (server/discover) and rejects the legacy
          // initialize handshake.
          protocol: "2026-07-28",
          headers: {
            Authorization: "Bearer xrouter",
          },
        },
      },
    },
    providers: {
      modelworks: provider,
    },
  };

  if (defaultModel) {
    config.model = `modelworks/${defaultModel}`;
  }

  return config;
}

/** Display name for a circuit: `[Family] owner/circuit`. */
function circuitModelName(
  familyName: string,
  circuitName: string,
): string {
  return `[${familyName}] ${circuitName}`;
}

function familyPriceFloorForOpenCode(
  family: Catalog["families"][number],
): { input: number; output: number } | null {
  const priced = family.circuits.filter(
    (c) => c.available && c.enabled && c.pricing,
  );
  if (priced.length === 0) return null;
  return {
    input: Math.min(...priced.map((c) => c.pricing!.input_per_token)),
    output: Math.min(...priced.map((c) => c.pricing!.output_per_token)),
  };
}

/** Describe the injection decision for `--print` output. */
export interface InjectionSummary {
  injected: Array<{ circuit_uid: string; name: string; model_id: string }>;
  skipped: Array<{ circuit_uid: string; name: string; reason: string }>;
}

export function summarizeInjection(catalog: Catalog): InjectionSummary {
  const injected: InjectionSummary["injected"] = [];
  const skipped: InjectionSummary["skipped"] = [];

  for (const family of catalog.families) {
    for (const circuit of family.circuits) {
      if (circuit.available && circuit.enabled && circuit.adaptor_uid) {
        injected.push({
          circuit_uid: circuit.circuit_uid,
          name: circuitModelName(family.name, circuitDisplayName(circuit)),
          model_id: circuit.model_id,
        });
      } else {
        skipped.push({
          circuit_uid: circuit.circuit_uid,
          name: circuit.name,
          reason: circuit.error ?? "disabled",
        });
      }
    }
  }

  return { injected, skipped };
}

/** Print install hints when the `opencode` binary is missing. */
function printInstallHint(): void {
  console.error("\n✗ opencode is not installed.\n");
  console.error("Install with one of:");
  for (const method of OPENCODE_INSTALL) {
    const detected = method.check() ? " (detected)" : "";
    console.error(`  ${method.label.padEnd(5)} ${method.cmd}${detected}`);
  }
  console.error("");
}

/** Build a run-history lookup from the catalog. */
function buildRunCircuitLookup(
  catalog: Catalog,
): Record<string, RunCircuitInfo> {
  const lookup: Record<string, RunCircuitInfo> = {};
  for (const family of catalog.families) {
    for (const circuit of family.circuits) {
      lookup[circuit.circuit_uid] = {
        circuit_name: circuit.name,
        owner_username: circuit.owner_username,
      };
    }
  }
  return lookup;
}

/** Resolve the caller's username from the API (for run history records). */
async function resolveCallerUsername(creds: Credentials): Promise<string> {
  try {
    const res = await fetch(`${creds.api_base}/api/users/token`, {
      headers: { Authorization: `Bearer ${creds.access_token}` },
    });
    if (res.ok) {
      const body = (await res.json()) as { payload?: { username?: string } };
      return body.payload?.username ?? creds.user_uid;
    }
  } catch {
    // Fall back to user_uid.
  }
  return creds.user_uid;
}

/** Everything needed to launch an OpenCode-based app through the proxy. */
export interface OpenCodeSessionTarget {
  /** Name used in logs. */
  name: string;
  /** Resolve the app/binary. Return null when it is not installed. */
  resolve(): unknown | null;
  /** Human-readable resolution for `--debug`. */
  describe?(resolved: unknown): string;
  /** Print install instructions when `resolve()` returns null. */
  printInstallHint(): void;
  /** Build the spawn command after the config file is written. */
  spawn(
    resolved: unknown,
    configFile: string,
    opts: LaunchOptions,
  ): OpenCodeSpawnSpec;
  /** Restore any external state (e.g. desktop service env) after exit. */
  cleanup?(): void;
}

export interface OpenCodeSpawnSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * Start the local proxy, write an OpenCode config, launch the target, and
 * keep everything alive until it exits.
 */
export async function runOpenCodeSession(
  ctx: AgentContext,
  opts: LaunchOptions,
  target: OpenCodeSessionTarget,
): Promise<LaunchResult> {
  const resolved = target.resolve();
  if (opts.debug) {
    const label = resolved
      ? (target.describe?.(resolved) ?? "installed")
      : "null";
    console.error(`[xrouter] resolved ${target.name}: ${label}`);
  }
  if (!opts.print && !resolved) {
    target.printInstallHint();
    return { exitCode: 1, proxyPort: 0 };
  }

  // Debug log file.
  let debugFd: number | undefined;
  let debugPath: string | undefined;
  const writeDebug = (entry: string) => {
    if (debugFd !== undefined) {
      fs.writeSync(debugFd, entry + "\n");
    }
  };
  if (opts.debug && !opts.print) {
    debugPath = path.join(getConfigDir(), "debug.log");
    try {
      fs.writeFileSync(debugPath, "");
      debugFd = fs.openSync(debugPath, "a");
    } catch {
      debugPath = `/tmp/xrouter-debug-${Date.now()}.log`;
      fs.writeFileSync(debugPath, "");
      debugFd = fs.openSync(debugPath, "a");
    }
    process.stderr.write(`[xrouter] debug log: ${debugPath}\n`);
  }

  const zdrOnly = ctx.config.zdr_only === true;
  const router = new CatalogRouter(
    ctx.catalog,
    ctx.config.routing_strategy ?? "fastest",
    zdrOnly,
  );
  if (zdrOnly) {
    // zdr_only guarantees privacy at the cost of availability: warn
    // at launch when a family's entire circuit set retains data, so
    // requests to it will dead-end instead of failing silently.
    for (const family of ctx.catalog.families) {
      const routable = family.circuits.filter(
        (c) => c.available && c.enabled && c.adaptor_uid,
      );
      if (routable.length > 0 && !routable.some((c) => c.zero_data_retention)) {
        process.stderr.write(
          `[xrouter] zdr_only: family '${family.id}' has no zero-data-retention circuits — its requests will fail.\n`,
        );
      }
    }
  }
  const optimizer = createInputOptimizer(ctx.config.input_optimizer);
  const runLookup = buildRunCircuitLookup(ctx.catalog);

  if (opts.debug && optimizer) {
    writeDebug(`input optimizer: ${optimizer.name}`);
  }

  // Router context optimizer (#3763): active only when explicitly
  // configured. While it is active it owns the wire bytes and the llmtrim
  // optimizer is suppressed (#3770/#3781) — the proxy enforces that by
  // giving the contextOptimizer slot precedence.
  let contextOptimizer: ContextOptimizer | null = null;
  if (ctx.config.context_optimizer === "router") {
    const historianModel = ctx.config.historian_model;
    if (!historianModel) {
      process.stderr.write(
        "[xrouter] context_optimizer is 'router' but historian_model is not set; " +
          "the context optimizer is disabled. Set it with: " +
          "xrouter config set historian_model <model>\n",
      );
    } else {
      const plan = await router.resolve(historianModel);
      const target = plan?.targets[0] ?? null;
      if (!target) {
        process.stderr.write(
          `[xrouter] historian_model '${historianModel}' did not resolve to an ` +
            "available circuit; the context optimizer is disabled.\n",
        );
      } else {
        contextOptimizer = createContextOptimizer({
          configHome: getConfigDir(),
          apiBase: ctx.apiBase,
          getAccessToken: ctx.getAccessToken,
          historianTarget: target,
          recencyTokens: ctx.config.context_recency_tokens,
          compactThreshold: ctx.config.context_compact_threshold,
          onDebug: opts.debug ? (entry: string) => writeDebug(entry) : undefined,
        });
        if (opts.debug) {
          writeDebug(`context optimizer: router (historian via ${target.model_id})`);
        }
      }
    }
  }

  const proxy: ProxyHandle = await startProxy({
    apiBase: ctx.apiBase,
    getAccessToken: ctx.getAccessToken,
    refreshToken,
    router,
    optimizer,
    contextOptimizer,
    onUpstreamComplete: contextOptimizer
      ? (info) => contextOptimizer.noteUpstream(info)
      : undefined,
    onLog:
      opts.verbose || opts.debug
        ? (method, path, status) => {
            process.stderr.write(`[xrouter] ${method} ${path} → ${status}\n`);
          }
        : undefined,
    onDebug: opts.debug ? (entry: string) => writeDebug(entry) : undefined,
    onRunComplete: opts.print
      ? undefined
      : (runUid: string) => {
          void (async () => {
            try {
              const creds = loadCredentials();
              if (!creds) return;
              const callerUsername = await resolveCallerUsername(creds);
              const record = await fetchRunFromApi(
                runUid,
                creds,
                runLookup,
                callerUsername,
              );
              if (record) saveRunRecord(record);
            } catch {
              // Silent — don't crash the proxy on history save failures.
            }
          })();
        },
  });

  if (opts.verbose || opts.debug) {
    process.stderr.write(
      `[xrouter] proxy listening on http://localhost:${proxy.port} → ${ctx.apiBase}\n`,
    );
  }

  const defaultModel = resolveDefaultModel(ctx.config, ctx.catalog);
  const openCodeConfig = buildOpenCodeConfig(
    ctx.catalog,
    proxy.port,
    defaultModel,
  );
  const configJson = JSON.stringify(openCodeConfig, null, 2);
  const summary = summarizeInjection(ctx.catalog);

  if (opts.print) {
    console.log(`Proxy: http://localhost:${proxy.port} → ${ctx.apiBase}`);
    console.log("");
    console.log("Injected OpenCode config (OPENCODE_CONFIG):");
    console.log(configJson);
    console.log("");
    console.log(
      `Injected ${summary.injected.length} circuit(s) into the modelworks provider:`,
    );
    for (const c of summary.injected) {
      console.log(`  ✓ ${c.name} → ${c.model_id}`);
    }
    if (summary.skipped.length > 0) {
      console.log(`Skipped ${summary.skipped.length} circuit(s):`);
      for (const c of summary.skipped) {
        console.log(`  ✗ ${c.name} (${c.circuit_uid}) — ${c.reason}`);
      }
    }
    proxy.close();
    contextOptimizer?.close();
    return { exitCode: null, proxyPort: proxy.port };
  }

  const configFile = path.join(
    os.tmpdir(),
    `xrouter-${target.name}-config-v${AGENT_VERSION}-${Date.now()}-${proxy.port}.json`,
  );
  fs.writeFileSync(configFile, configJson);

  const spawnSpec = target.spawn(resolved, configFile, opts);

  if (opts.debug) {
    writeDebug(`=== xrouter startup ${new Date().toISOString()} ===`);
    writeDebug(`xrouter version: ${AGENT_BUILD}`);
    writeDebug(`xrouter PID: ${process.pid}`);
    writeDebug(
      `${target.name} command: ${spawnSpec.command} ${spawnSpec.args.join(" ")}`,
    );
    writeDebug(`config file: ${configFile}`);
    writeDebug(`config:\n${configJson}`);
    writeDebug("");
  }

  if (opts.debug || opts.verbose) {
    console.error(
      `[xrouter] spawning ${target.name}: ${spawnSpec.command} ${spawnSpec.args.join(" ")}`,
    );
    console.error(`[xrouter] OPENCODE_CONFIG: ${configFile}`);
    console.error(`[xrouter] xrouter PID: ${process.pid}`);
  }
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    stdio: "inherit",
    env: {
      ...process.env,
      OPENCODE_CONFIG: configFile,
      OPENCODE_CONFIG_CONTENT: "",
      XROUTER_API_KEY: "xrouter",
      ...spawnSpec.env,
    },
  });

  if (opts.debug || opts.verbose) {
    child.on("spawn", () => {
      console.error(`[xrouter] ${target.name} PID: ${child.pid}`);
    });
  }

  const forwardSignal = (sig: NodeJS.Signals) => {
    if (!child.killed) child.kill(sig);
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  const exitCode: number = await new Promise((resolve) => {
    child.on("exit", (code) => {
      resolve(code ?? 0);
    });
    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        target.printInstallHint();
      } else {
        console.error(`${target.name} failed to start: ${err.message}`);
      }
      resolve(1);
    });
  });

  target.cleanup?.();

  try {
    fs.unlinkSync(configFile);
  } catch {
    // Ignore cleanup errors.
  }

  proxy.close();
  contextOptimizer?.close();

  if (debugFd !== undefined) {
    try {
      fs.closeSync(debugFd);
    } catch {
      // Ignore.
    }
  }

  return { exitCode, proxyPort: proxy.port };
}

interface ResolvedOpencodeBinary {
  bin: string;
  isV2: boolean;
}

const opencodeTarget: OpenCodeSessionTarget = {
  name: "opencode",
  resolve: () => resolveOpencodeBinary(),
  describe(resolved) {
    const r = resolved as ResolvedOpencodeBinary;
    return `${r.bin} (V${r.isV2 ? "2" : "1"})`;
  },
  printInstallHint,
  spawn(resolved, _configFile, opts) {
    const r = resolved as ResolvedOpencodeBinary;
    return {
      command: r.bin,
      args: r.isV2
        ? ["--standalone", "--log-level", "debug", ...opts.args]
        : ["--log-level", "debug", ...opts.args],
    };
  },
};

/** The OpenCode agent plugin. */
export const opencodeAgent: Agent = {
  name: "opencode",
  description: "Launch OpenCode with ModelWorks circuits as model providers",
  binary: "opencode",
  installHints: OPENCODE_INSTALL.map((m) => `${m.label}: ${m.cmd}`),

  buildConfig(ctx: AgentContext): Record<string, string> {
    const defaultModel = resolveDefaultModel(ctx.config, ctx.catalog);
    const config = buildOpenCodeConfig(ctx.catalog, ctx.proxyPort, defaultModel);
    return {
      OPENCODE_CONFIG: JSON.stringify(config, null, 2),
    };
  },

  async launch(ctx: AgentContext, opts: LaunchOptions): Promise<LaunchResult> {
    return runOpenCodeSession(ctx, opts, opencodeTarget);
  },
};
