/**
 * stderr spinner helper shared by commands and onboarding.
 *
 * @module
 */

import ora from "ora";

/** Run a slow operation with a stderr spinner (TTY only). */
export async function withSpinner<T>(
  text: string,
  fn: () => Promise<T>,
): Promise<T> {
  // Some PTY wrappers report a TTY with zero columns; ora's line-wrapping
  // then degenerates into an unbounded clear-line loop.
  if (!process.stderr.isTTY || !process.stderr.columns) return fn();
  const spinner = ora({ text, stream: process.stderr, discardStdin: false });
  spinner.start();
  try {
    return await fn();
  } finally {
    spinner.stop();
  }
}
