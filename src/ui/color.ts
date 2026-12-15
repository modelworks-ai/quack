/**
 * Central ANSI palette and color gating.
 *
 * clig.dev: color is a courtesy for humans on a TTY — never emit ANSI
 * into pipes, always honor `NO_COLOR`, and let `FORCE_COLOR` override
 * detection (for CI logs and tests). Every output surface in xrouter
 * picks its palette from here so piped output stays clean.
 *
 * @module
 */

/** ANSI escape sequences for one palette slot; empty strings when off. */
export interface Palette {
  bold: string;
  dim: string;
  green: string;
  red: string;
  yellow: string;
  cyan: string;
  blue: string;
  gray: string;
  reset: string;
}

const FULL: Palette = {
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  blue: "\x1b[34m",
  gray: "\x1b[90m",
  reset: "\x1b[0m",
};

const PLAIN: Palette = {
  bold: "",
  dim: "",
  green: "",
  red: "",
  yellow: "",
  cyan: "",
  blue: "",
  gray: "",
  reset: "",
};

/**
 * Whether colored output should be used for the given stream: TTY
 * detection, `NO_COLOR` disables, `FORCE_COLOR` (any value but "0")
 * forces on.
 */
export function shouldColor(stream: NodeJS.WriteStream): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0") {
    return true;
  }
  return stream.isTTY === true;
}

/** Palette for the given stream: ANSI escapes when color is on, empty when not. */
export function palette(stream: NodeJS.WriteStream): Palette {
  return shouldColor(stream) ? FULL : PLAIN;
}
