/**
 * Prefixed CLI messages.
 *
 * Messages go to stderr so they stay ordered with Ora's spinner (which
 * also writes to stderr). Continuation lines are indented under the
 * prefix. Colors are used only for TTYs and disabled by `NO_COLOR`.
 *
 * @module
 */

export type LogLevel = "info" | "success" | "warn" | "error" | "prompt";

const PREFIX: Record<LogLevel, string> = {
  info: "[*]",
  success: "[+]",
  warn: "[!]",
  error: "[x]",
  prompt: "[?]",
};

const COLOR: Record<LogLevel, string> = {
  info: "\x1b[36m", // cyan
  success: "\x1b[32m", // green
  warn: "\x1b[33m", // yellow
  error: "\x1b[31m", // red
  prompt: "\x1b[36m", // cyan
};

const RESET = "\x1b[0m";

export interface FormatOptions {
  /** Force color on/off. Defaults to TTY detection + `NO_COLOR`. */
  color?: boolean;
}

/** Whether colored output should be used for stderr. */
export function colorEnabled(): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  return process.stderr.isTTY === true;
}

/**
 * Format a prefixed message. The first line gets the prefix; subsequent
 * lines are indented by four spaces.
 */
export function formatLogMessage(
  level: LogLevel,
  message: string,
  opts: FormatOptions = {},
): string {
  const useColor = opts.color ?? colorEnabled();
  const prefix = useColor
    ? `${COLOR[level]}${PREFIX[level]}${RESET}`
    : PREFIX[level];
  const lines = message.split("\n");
  return lines
    .map((line, i) => (i === 0 ? `${prefix} ${line}` : `    ${line}`))
    .join("\n");
}

function write(level: LogLevel, message: string): void {
  process.stderr.write(formatLogMessage(level, message) + "\n");
}

export const log = {
  info: (message: string) => write("info", message),
  success: (message: string) => write("success", message),
  warn: (message: string) => write("warn", message),
  error: (message: string) => write("error", message),
  prompt: (message: string) => write("prompt", message),
};