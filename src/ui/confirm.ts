/**
 * A yes/no terminal prompt.
 *
 * Extracted from bin.ts so other command modules (e.g. wallet.ts) can
 * ask for confirmation without importing bin.ts (which would be a cycle).
 *
 * @module
 */

/** Ask a yes/no question on the terminal. Returns the answer. */
export async function confirm(question: string): Promise<boolean> {
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (await rl.question(`${question} (y/n): `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}
