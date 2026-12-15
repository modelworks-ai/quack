/**
 * Agent plugin interface.
 *
 * @module
 */

import type { Catalog, QuackConfig } from "../types.js";

/** Options passed to {@link Agent.buildConfig} and {@link Agent.launch}. */
export interface AgentContext {
  /** The local proxy port (requests to the proxy get auth injected). */
  proxyPort: number;
  /** Upstream API base URL, e.g. `https://modelworks.ai`. */
  apiBase: string;
  /** Returns the current (possibly-refreshed) access token. */
  getAccessToken: () => string;
  /** The resolved model catalog (bundled manifest + API metadata). */
  catalog: Catalog;
  /** The project's committable config (default_agent, default_circuit). */
  config: QuackConfig;
}

/** Options for {@link Agent.launch}. */
export interface LaunchOptions {
  /** Args to forward to the agent binary. */
  args: string[];
  /** If true, log proxy requests to stderr. */
  verbose: boolean;
  /** If true, log full proxy request/response details to ~/.config/quack/debug.log. */
  debug: boolean;
  /** If true, print the config and exit without launching. */
  print: boolean;
}

/** Result of a launch. `exitCode` is null if `--print` was used. */
export interface LaunchResult {
  exitCode: number | null;
  proxyPort: number;
}

/** A built-in agent plugin. */
export interface Agent {
  /** Short name used as the `quack <name>` command (e.g. `"opencode"`). */
  name: string;
  /** One-line description shown in `quack agent list`. */
  description: string;
  /** The binary name to look for on PATH (e.g. `"opencode"`). */
  binary: string;
  /** Install hint lines shown when the binary is missing. */
  installHints: string[];
  /**
   * Optional custom availability check for apps that aren't a single
   * binary on PATH (e.g. OpenCode Desktop).
   */
  isAvailable?(): boolean;

  /** Build the tool-specific config/env from the catalog. */
  buildConfig(ctx: AgentContext): Record<string, string>;

  /** Start the proxy, build the config, and spawn the agent. */
  launch(ctx: AgentContext, opts: LaunchOptions): Promise<LaunchResult>;
}