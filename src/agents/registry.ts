/**
 * Agent registry — lists all built-in agents and resolves which one
 * to launch when the user runs bare `xrouter` (no args).
 *
 * Adding a new agent: create `src/agents/<name>.ts` exporting an
 * `Agent`, then add it to the `BUILTIN_AGENTS` array below. It will
 * automatically appear in `xrouter agents list` and become available
 * as `xrouter <name>`.
 *
 * @module
 */

import { hasBinary, hasBinaryAt } from "./detect.js";
import type { Agent } from "./types.js";
import { opencodeAgent } from "./opencode.js";
import { opencodeDesktopAgent } from "./opencode-desktop.js";

export { hasBinary, hasBinaryAt } from "./detect.js";

/** All agents built into this version of xrouter. */
export const BUILTIN_AGENTS: Agent[] = [
  opencodeAgent,
  opencodeDesktopAgent,
];

/** Is this agent's binary installed (on PATH or at a known location)? */
export function isAgentAvailable(agent: Agent): boolean {
  if (agent.isAvailable) return agent.isAvailable();
  // opencode: check both V2 (opencode2) and V1 (opencode)
  if (agent.name === "opencode") {
    if (hasBinary("opencode2")) return true;
    const home = process.env.HOME ?? "";
    if (home && hasBinaryAt(`${home}/.opencode/bin/opencode2`)) return true;
    if (hasBinary("opencode")) return true;
    return false;
  }
  return hasBinary(agent.binary);
}

/** List all built-in agents. */
export function listAgents(): Agent[] {
  return BUILTIN_AGENTS;
}

/** Look up an agent by name. Returns `undefined` if not found. */
export function getAgent(name: string): Agent | undefined {
  return BUILTIN_AGENTS.find((a) => a.name === name);
}

/** List agents whose binary is installed on PATH. */
export function listAvailableAgents(): Agent[] {
  return BUILTIN_AGENTS.filter(isAgentAvailable);
}

/** Whether stdin is an interactive TTY (for the picker prompt). */
export function isInteractive(): boolean {
  return process.stdin.isTTY === true;
}

/**
 * Result of resolving which agent to launch for bare `xrouter`.
 *
 * - `agent` — the resolved agent (binary is installed).
 * - `error` — resolution failed; `message` explains what to do.
 */
export type ResolveResult =
  | { ok: true; agent: Agent }
  | { ok: false; message: string };

/**
 * Resolve which agent to launch for bare `xrouter`.
 *
 * Resolution order:
 *  1. `default_agent` from config.json — validate + availability check
 *  2. `last_agent` from state.json — validate + availability check
 *  3. Interactive picker (if TTY) — shows installed agents to pick from
 *  4. Non-interactive — error with guidance
 *
 * `available`/`last` are caller-provided to keep this function pure
 * (no file I/O). The caller reads config/state and passes the values.
 */
export function resolveAgent(
  defaultAgent: string | undefined,
  lastAgent: string | undefined,
): ResolveResult {
  // 1. config.json default_agent
  if (defaultAgent) {
    const agent = getAgent(defaultAgent);
    if (!agent) {
      return {
        ok: false,
        message: `Default agent "${defaultAgent}" is not a known agent. Supported: ${BUILTIN_AGENTS.map((a) => a.name).join(", ")}. Run 'xrouter config set default_agent <name>' to fix it.`,
      };
    }
    if (!isAgentAvailable(agent)) {
      return {
        ok: false,
        message: `Default agent "${defaultAgent}" is not installed. Install it, or run 'xrouter config set default_agent <name>' to switch to an installed agent.\n\nSupported agents: ${BUILTIN_AGENTS.map((a) => `  ${a.name} (${a.binary})`).join("\n")}`,
      };
    }
    return { ok: true, agent };
  }

  // 2. state.json last_agent
  if (lastAgent) {
    const agent = getAgent(lastAgent);
    if (agent && isAgentAvailable(agent)) {
      return { ok: true, agent };
    }
    // Fall through to picker if last_agent is gone/uninstalled.
  }

  // 3. Interactive picker — only if TTY
  const available = listAvailableAgents();
  if (available.length === 0) {
    return {
      ok: false,
      message: `No supported agent is installed. Install one of:\n${BUILTIN_AGENTS.map((a) => `  ${a.name} (${a.binary})`).join("\n")}`,
    };
  }

  if (!isInteractive()) {
    // Non-interactive: if exactly one agent is available, use it.
    if (available.length === 1) {
      return { ok: true, agent: available[0] };
    }
    return {
      ok: false,
      message: `No default agent set and multiple are installed. Run 'xrouter config set default_agent <name>' to choose one of: ${available.map((a) => a.name).join(", ")}.`,
    };
  }

  // Interactive with one available agent — just use it (no pointless prompt).
  if (available.length === 1) {
    return { ok: true, agent: available[0] };
  }

  // Interactive with multiple — will be handled by the caller's prompt.
  // Signal that a prompt is needed.
  return { ok: false, message: "__PROMPT__" };
}
