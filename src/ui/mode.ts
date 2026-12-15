/**
 * Global output-mode flags (`--json`, `--quiet`, `--yes`).
 *
 * The flags are program-level, placed before the subcommand
 * (`xrouter --json models list`). They are seeded once from a pre-scan of
 * argv in `main()` before Commander parses anything, and command bodies
 * read them through the accessors below. Tests set them directly.
 *
 * @module
 */

/** Immutable state for the global output flags. */
export interface GlobalFlags {
  json: boolean;
  quiet: boolean;
  yes: boolean;
}

const DEFAULTS: GlobalFlags = { json: false, quiet: false, yes: false };

let flags: GlobalFlags = { ...DEFAULTS };

/** Seed the flags for this process (idempotent — last call wins). */
export function setGlobalFlags(next: Partial<GlobalFlags>): void {
  flags = { ...flags, ...next };
}

/** Restore the default modes. Tests call this in `finally`. */
export function resetGlobalFlags(): void {
  flags = { ...DEFAULTS };
}

/** `--json` — emit raw JSON instead of tables/detail blocks. */
export function isJsonMode(): boolean {
  return flags.json;
}

/** `--quiet` — suppress hint lines and footnotes (data stays). */
export function isQuietMode(): boolean {
  return flags.quiet;
}

/** `--yes` — assume "yes" at confirmation prompts. */
export function isYesMode(): boolean {
  return flags.yes;
}
