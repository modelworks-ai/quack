/**
 * Unknown-command suggestions and the global-flag pre-scan.
 *
 * A bare `xrouter` launch (no subcommand) launches the default agent, so
 * Commander's own unknown-command handling never fires for a typo like
 * `xrouter modles list` — the bare action just sees excess arguments.
 * `main()` therefore pre-scans argv: it collects the program-level flags
 * wherever they appear before the first subcommand, and errors out with a
 * did-you-mean suggestion when the first positional is not a known
 * top-level command.
 *
 * @module
 */

import type { GlobalFlags } from "./mode.js";

/** Result of scanning argv for global flags and the first positional. */
export interface ArgvScan extends GlobalFlags {
  /** First non-flag token (the intended subcommand), null if none. */
  firstPositional: string | null;
}

/** Top-level commands accepted by `xrouter` (see `buildCli()`). */
export const TOP_LEVEL_COMMANDS: readonly string[] = [
  "init",
  "models",
  "agent",
  "auth",
  "config",
  "context",
  "wallet",
  "update",
  "help",
];

/**
 * Scan argv the way the bare program sees it: global flags and their
 * values are consumed anywhere, other flags are skipped, and the first
 * positional token is the intended subcommand.
 */
export function scanGlobalArgv(argv: readonly string[]): ArgvScan {
  const scan: ArgvScan = {
    json: false,
    quiet: false,
    yes: false,
    firstPositional: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") break;
    if (token === "--api-base") {
      i += 1; // consume the URL value
      continue;
    }
    if (token === "--json") {
      scan.json = true;
      continue;
    }
    if (token === "--quiet") {
      scan.quiet = true;
      continue;
    }
    if (token === "--yes") {
      scan.yes = true;
      continue;
    }
    if (token.startsWith("-")) continue; // other flags and their values
    scan.firstPositional = token;
    break;
  }
  return scan;
}

/** Classic Levenshtein edit distance between two strings. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1, // deletion
        curr[j - 1] + 1, // insertion
        prev[j - 1] + cost, // substitution
      );
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

/**
 * Suggest the closest known command for an unknown token, or null when
 * nothing is close enough. A unique prefix always wins; otherwise the
 * best edit distance within 2 is suggested (ties favor the earlier
 * command).
 */
export function suggestCommand(
  token: string,
  candidates: readonly string[],
): string | null {
  const prefixMatches = candidates.filter((c) => c.startsWith(token));
  if (prefixMatches.length === 1) return prefixMatches[0];

  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = levenshtein(token, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  if (best !== null && bestDistance <= 2) return best;
  return null;
}
