/**
 * Table printing helpers — dynamic column widths based on terminal width.
 *
 * Extracted from bin.ts so other command modules (e.g. wallet.ts) can
 * render tables without importing bin.ts (which would be a cycle).
 *
 * @module
 */

import { palette } from "./color.js";
import { isQuietMode } from "./mode.js";

/**
 * Dim trailing hint under a command's output — the footnote style guide:
 *
 * - one blank line above, never running into the table/rows
 * - always dim — it's metadata, not data
 * - suppressed by `--quiet` (scripts and `--json` consumers don't see it)
 *
 * Multiple lines stay together as one footnote block (single blank line
 * above). Keep footnotes short pointer lines (`Config file: <path>`);
 * prose belongs in `--help`.
 */
export function printFootnote(...lines: string[]): void {
  if (isQuietMode() || lines.length === 0) return;
  const C = palette(process.stdout);
  console.log("");
  for (const line of lines) console.log(`${C.dim}${line}${C.reset}`);
}

/** Strip ANSI escape codes to measure the visible text length. */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export interface TableColumn {
  header: string;
  values: string[];
  truncatable?: boolean;
  minWidth?: number;
}

/** Print a formatted table with dynamic column widths that fit the terminal. */
export function printTable(columns: TableColumn[]): void {
  // Piped stdout has no column count (undefined), so fall back to an
  // infinite width: piped output keeps natural column widths and is
  // never truncated — machines and `less` get the full data.
  const termWidth = process.stdout.columns ?? Number.POSITIVE_INFINITY;
  const gap = 2;
  const numCols = columns.length;
  const totalGap = (numCols - 1) * gap;

  const naturalWidths = columns.map((col) => {
    const valMax =
      col.values.length > 0
        ? Math.max(...col.values.map((v) => stripAnsi(v).length))
        : 0;
    return Math.max(col.header.length, valMax);
  });

  const totalNatural = naturalWidths.reduce((a, b) => a + b, 0) + totalGap;
  const widths = [...naturalWidths];

  if (totalNatural > termWidth) {
    let deficit = totalNatural - termWidth;
    const truncatableIndices = columns
      .map((c, i) => (c.truncatable ? i : -1))
      .filter((i) => i >= 0)
      .reverse();

    for (const idx of truncatableIndices) {
      if (deficit <= 0) break;
      const minW = columns[idx].minWidth ?? 10;
      const available = widths[idx] - minW;
      if (available > 0) {
        const shrink = Math.min(available, deficit);
        widths[idx] -= shrink;
        deficit -= shrink;
      }
    }
  }

  const truncate = (s: string, maxLen: number): string => {
    const plain = stripAnsi(s);
    if (plain.length <= maxLen) return s;
    const cut = maxLen - 1;
    return plain.slice(0, cut) + "…";
  };

  const headerRow = columns
    .map((col, i) => {
      const w = widths[i];
      return stripAnsi(col.header).length > w
        ? truncate(col.header, w).padEnd(w)
        : col.header.padEnd(w);
    })
    .join("  ");

  const separator = widths.map((w) => "─".repeat(w)).join("  ");

  // Trailing whitespace helps nobody: piped output stays clean and diffable.
  const trimTrail = (s: string): string => s.replace(/\s+$/, "");

  console.log(trimTrail(headerRow));
  console.log(separator);

  const numRows = Math.max(...columns.map((c) => c.values.length));
  for (let row = 0; row < numRows; row++) {
    const cells = columns.map((col, i) => {
      const w = widths[i];
      const val = col.values[row] ?? "";
      const plainLen = stripAnsi(val).length;
      if (plainLen > w) {
        return truncate(val, w).padEnd(w);
      }
      return val + " ".repeat(w - plainLen);
    });
    console.log(trimTrail(cells.join("  ")));
  }
}
