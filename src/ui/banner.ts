/**
 * The init-wizard banner and step markers.
 *
 * Kept as TS constants (not loose asset files) so they bundle into the
 * single-file `dist/bin.js` — no runtime file reads, no asset copying.
 *
 * @module
 */

const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

/** Product display name shown in the wizard header. */
export const PRODUCT_NAME = "xRouter";

/** Repository URL shown under the product name. */
export const GITHUB_URL = "github.com/xrouter_ai/xrouter";

/**
 * Print the wizard header: product name, version, GitHub URL, then a
 * blank line before the step output.
 */
export function printBanner(version: string): void {
  console.log(
    `\n${BOLD}${PRODUCT_NAME}${RESET} ${version}\n${DIM}${GITHUB_URL}${RESET}\n`,
  );
}

/**
 * Print a completed wizard step, e.g. `✓ Log in to ModelWorks`.
 * `note` renders as a dim trailing `(...)`, e.g. `(already connected)`.
 */
export function printStepDone(text: string, note?: string): void {
  const suffix = note ? ` ${DIM}(${note})${RESET}` : "";
  console.log(`${GREEN}✓${RESET} ${text}${suffix}`);
}
