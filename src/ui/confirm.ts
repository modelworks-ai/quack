/**
 * A yes/no terminal prompt.
 *
 * Extracted from bin.ts so other command modules (e.g. wallet.ts) can
 * ask for confirmation without importing bin.ts (which would be a cycle).
 *
 * @module
 */

import { isYesMode } from "./mode.js";

/**
 * Ask a yes/no question on the terminal. Returns the answer. The global
 * `--yes` flag short-circuits the prompt and assumes yes (no TTY check —
 * piped stdin still answers the prompt by design). EOF on stdin (e.g.
 * `xrouter … < /dev/null` or a closed pipe) answers no rather than
 * hanging on a prompt that can never be answered.
 */
export async function confirm(question: string): Promise<boolean> {
  if (isYesMode()) return true;
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    if (process.stdin.readableEnded) return false;
    let answer: string | null = null;
    await Promise.race([
      rl
        .question(`${question} (y/n): `)
        .then((a: string) => {
          answer = a;
        })
        // If close wins the race the pending question promise is abandoned;
        // swallow the rejection so it doesn't surface as unhandled.
        .catch(() => {}),
      new Promise<void>((resolve) => rl.once("close", resolve)),
    ]);
    const normalized = (answer ?? "").trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}
