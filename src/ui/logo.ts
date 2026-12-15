/**
 * The quack ASCII logo and friends.
 *
 * Kept as a TS constant (not a loose asset file) so it bundles into the
 * single-file `dist/bin.js` — no runtime file reads, no asset copying.
 *
 * @module
 */

/** The three-line block-art logo, verbatim. */
export const LOGO = [
  "▀▄ ▄▀  █▀█ █▀█ █ █ ▀█▀ █▀▀ █▀█",
  "   █    █▀▄ █ █ █ █  █  █▀▀ █▀▄",
  " ▄▀ ▀▄  ▀ ▀ ▀▀▀ ▀▀▀  ▀  ▀▀▀ ▀ ▀",
].join("\n");

/** Print the logo as a header banner (setup wizard, etc.). */
export function printLogo(): void {
  console.log(`\n${LOGO}\n`);
}
