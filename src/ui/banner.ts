/**
 * The init-wizard banner and step markers.
 *
 * Kept as TS constants (not loose asset files) so they bundle into the
 * single-file `dist/bin.js` — no runtime file reads, no asset copying.
 *
 * @module
 */

import { palette } from "./color.js";

/** Product display name shown in the wizard header. */
export const PRODUCT_NAME = "xrouter";

/**
 * Print the wizard header: product name, version, then a blank line
 * before the step output.
 */
export function printBanner(version: string): void {
  const C = palette(process.stdout);
  console.log(`\n${C.bold}${PRODUCT_NAME}${C.reset} ${version}\n`);
}

/**
 * Print a completed wizard step, e.g. `✓ Log in to ModelWorks`.
 * `note` renders as a dim trailing `(...)`, e.g. `(already connected)`.
 */
export function printStepDone(text: string, note?: string): void {
  const C = palette(process.stdout);
  const suffix = note ? ` ${C.dim}(${note})${C.reset}` : "";
  console.log(`${C.green}✓${C.reset} ${text}${suffix}`);
}
