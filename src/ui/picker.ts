/**
 * Interactive CLI pickers: candidate building, fuzzy search, and select
 * prompts.
 *
 * The candidate building and filtering functions are pure (no I/O) so they
 * can be unit-tested without a TTY. `fuzzySelect` renders a live-filtered
 * list using raw-mode keypress events — no external prompt dependency.
 *
 * @module
 */

import readline from "node:readline";

import {
  familyFastestLatency,
  familyFastestSpeed,
  familyPriceFloor,
  formatCreditsPerMillion,
  formatLatency,
  formatSpeed,
} from "../catalog.js";
import type { Catalog, CatalogFamily } from "../types.js";

const CYAN = "\x1b[36m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

// ---------------------------------------------------------------------------
// Model candidates
// ---------------------------------------------------------------------------

/** One selectable row in the model picker. */
export interface ModelCandidate {
  /** `auto-route` rows pin nothing (family router); `circuit` rows pin a circuit. */
  kind: "auto-route" | "circuit";
  /** Family this row belongs to. */
  familyId: string;
  familyName: string;
  vendor: string;
  /** Primary label, e.g. `Auto Route — DeepSeek V4.1 Flash` or `alice/gpt-x`. */
  label: string;
  /** One-line detail (pricing / latency / speed) shown under the label. */
  detail: string;
  /** Circuit UID to pin for `circuit` rows; `null` for `auto-route`. */
  circuitUid: string | null;
  description: string;
  /** Marks the recommended default (the default family's Auto Route). */
  recommended?: boolean;
}

/**
 * Build the flat candidate list for the model picker: the default
 * family's Auto Route row first (recommended), then every available
 * circuit grouped by family in catalog order.
 */
export function buildModelCandidates(catalog: Catalog): ModelCandidate[] {
  const defaultFamily =
    catalog.families.find((f) => f.default) ?? catalog.families[0];

  const out: ModelCandidate[] = [];
  if (defaultFamily) {
    out.push(autoRouteCandidate(defaultFamily));
  }
  for (const family of catalog.families) {
    for (const circuit of family.circuits) {
      if (!circuit.available || !circuit.enabled) continue;
      out.push({
        kind: "circuit",
        familyId: family.id,
        familyName: family.name,
        vendor: family.vendor ?? "",
        label: `${circuit.owner_username}/${circuit.name}`,
        detail: circuitDetail(
          circuit.pricing
            ? `${formatCreditsPerMillion(circuit.pricing.input_per_token)} in / ${formatCreditsPerMillion(circuit.pricing.output_per_token)} out per 1M tokens`
            : null,
          circuit.stats?.avg_response_time_ms ?? null,
          circuit.stats?.avg_tokens_per_sec ?? null,
        ),
        circuitUid: circuit.circuit_uid,
        description: circuit.description,
      });
    }
  }
  return out;
}

function autoRouteCandidate(family: CatalogFamily): ModelCandidate {
  const floor = familyPriceFloor(family);
  const parts = [
    floor
      ? `from ${formatCreditsPerMillion(floor.input)} in / ${formatCreditsPerMillion(floor.output)} out per 1M tokens`
      : null,
    familyFastestLatency(family) !== null
      ? `best ${formatLatency(familyFastestLatency(family))} latency`
      : null,
    familyFastestSpeed(family) !== null
      ? `up to ${formatSpeed(familyFastestSpeed(family))}`
      : null,
    `strategy: ${family.strategy ?? "fastest"}`,
  ].filter((p): p is string => p !== null);
  return {
    kind: "auto-route",
    familyId: family.id,
    familyName: family.name,
    vendor: family.vendor ?? "",
    label: `Auto Route — ${family.name}`,
    detail: parts.join(" · "),
    circuitUid: null,
    description: family.description ?? "",
    recommended: true,
  };
}

function circuitDetail(
  price: string | null,
  latencyMs: number | null,
  tokensPerSec: number | null,
): string {
  const parts = [
    price,
    formatLatency(latencyMs),
    formatSpeed(tokensPerSec),
  ].filter((p) => p !== null && p !== "—");
  return parts.length > 0 ? parts.join(" · ") : "no stats yet";
}

// ---------------------------------------------------------------------------
// Fuzzy filter + ranking
// ---------------------------------------------------------------------------

/**
 * Score a candidate against the query tokens, or `null` when any token
 * matches nothing. Prefix hits score full field weight; substring hits
 * score 40% of it. Best field per token wins; tokens sum up.
 */
function scoreCandidate(candidate: ModelCandidate, tokens: string[]): number | null {
  const fields: Array<[string, number]> = [
    [candidate.familyId, 100],
    [candidate.familyName, 80],
    [candidate.label, 70],
    [candidate.vendor, 60],
    [candidate.circuitUid ?? "", 55],
    [candidate.description, 15],
  ];
  let total = 0;
  for (const token of tokens) {
    let best = 0;
    for (const [text, weight] of fields) {
      const lower = text.toLowerCase();
      if (!lower) continue;
      if (lower.startsWith(token)) {
        best = Math.max(best, weight);
      } else if (lower.includes(token)) {
        best = Math.max(best, Math.round(weight * 0.4));
      }
    }
    if (best === 0) return null;
    total += best;
  }
  return total;
}

/**
 * Filter candidates by a whitespace-tokenized query, ranked best-match
 * first (stable on ties). An empty query returns the candidates as-is.
 */
export function filterAndRankCandidates(
  candidates: ModelCandidate[],
  query: string,
): ModelCandidate[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return candidates;

  const scored: Array<{ candidate: ModelCandidate; score: number; index: number }> = [];
  for (const [index, candidate] of candidates.entries()) {
    const score = scoreCandidate(candidate, tokens);
    if (score !== null) scored.push({ candidate, score, index });
  }
  scored.sort(
    (a, b) => b.score - a.score || a.index - b.index,
  );
  return scored.map((s) => s.candidate);
}

/** Result of resolving a search query against the candidate list. */
export type ModelQueryResolution =
  | { kind: "unique"; candidate: ModelCandidate }
  | { kind: "ambiguous"; matches: ModelCandidate[] }
  | { kind: "none" };

/**
 * Resolve a `models set <query>` argument: an exact circuit UID wins;
 * otherwise a unique fuzzy match wins; multiple matches are ambiguous.
 */
export function resolveModelQuery(
  candidates: ModelCandidate[],
  query: string,
): ModelQueryResolution {
  const q = query.trim().toLowerCase();
  if (!q) return { kind: "none" };

  const exact = candidates.find((c) => c.circuitUid?.toLowerCase() === q);
  if (exact) return { kind: "unique", candidate: exact };

  const matches = filterAndRankCandidates(candidates, q);
  if (matches.length === 1) return { kind: "unique", candidate: matches[0] };
  if (matches.length === 0) return { kind: "none" };
  return { kind: "ambiguous", matches };
}

// ---------------------------------------------------------------------------
// Interactive fuzzy select (raw-mode keypress UI)
// ---------------------------------------------------------------------------

export interface FuzzySelectOptions {
  /** Title shown above the query line. */
  title?: string;
  /** Pre-fill the search query (e.g. an ambiguous `models set` query). */
  initialQuery?: string;
  /** Maximum visible rows (default 10). */
  maxVisible?: number;
}

/**
 * Live-filtered arrow-key select over model candidates. Requires a TTY;
 * returns `null` when stdin/stdout isn't interactive or the user cancels
 * (Esc). Ctrl+C restores the terminal and exits with code 130.
 */
export function fuzzySelect(
  candidates: ModelCandidate[],
  opts: FuzzySelectOptions = {},
): Promise<ModelCandidate | null> {
  if (candidates.length === 0) return Promise.resolve(null);
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    return Promise.resolve(null);
  }

  const maxVisible = Math.max(1, opts.maxVisible ?? 10);
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw ?? false;
  readline.emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  // A prior readline interface (e.g. numberedSelect) leaves stdin paused
  // on close; without an explicit resume no keypress events ever fire.
  stdin.resume();

  let query = opts.initialQuery ?? "";
  let index = 0;
  let windowStart = 0;
  let filtered = filterAndRankCandidates(candidates, query);
  let renderedLines = 0;

  const erase = (): void => {
    for (let i = 0; i < renderedLines; i++) {
      process.stdout.write("\x1b[1A\x1b[2K");
    }
    renderedLines = 0;
  };

  const render = (): void => {
    const lines: string[] = [
      `${CYAN}?${RESET} ${opts.title ?? "Select"} ${DIM}(type to filter, ↑↓ to move, Enter to select, Esc to cancel)${RESET}`,
      `  ${query}█`,
    ];
    const visible = filtered.slice(windowStart, windowStart + maxVisible);
    for (const [i, candidate] of visible.entries()) {
      const selected = windowStart + i === index;
      const pointer = selected ? `${CYAN}❯${RESET}` : " ";
      const label = selected
        ? `${CYAN}${candidate.label}${RESET}`
        : candidate.label;
      const recommended = candidate.recommended
        ? ` ${DIM}(recommended)${RESET}`
        : "";
      lines.push(` ${pointer} ${label}${recommended}`);
      if (selected) {
        lines.push(`     ${DIM}${candidate.detail}${RESET}`);
      }
    }
    if (filtered.length === 0) {
      lines.push(`  ${DIM}no matches${RESET}`);
    } else if (filtered.length > windowStart + maxVisible) {
      lines.push(
        `  ${DIM}… ${filtered.length - windowStart - maxVisible} more${RESET}`,
      );
    }
    process.stdout.write(lines.join("\n") + "\n");
    renderedLines = lines.length;
  };

  const clampIndex = (): void => {
    if (filtered.length === 0) {
      index = 0;
      return;
    }
    index = Math.min(Math.max(0, index), filtered.length - 1);
    if (index < windowStart) windowStart = index;
    if (index > windowStart + maxVisible - 1) {
      windowStart = index - maxVisible + 1;
    }
  };

  const refilter = (): void => {
    filtered = filterAndRankCandidates(candidates, query);
    windowStart = 0;
    clampIndex();
  };

  return new Promise<ModelCandidate | null>((resolve) => {
    const finish = (value: ModelCandidate | null): void => {
      stdin.removeListener("keypress", onKey);
      stdin.setRawMode(wasRaw);
      erase();
      resolve(value);
    };

    const onKey = (_str: string, key: readline.Key): void => {
      if (key.ctrl && key.name === "c") {
        stdin.setRawMode(wasRaw);
        stdin.removeListener("keypress", onKey);
        erase();
        process.exit(130);
      }
      if (key.name === "escape") {
        finish(null);
      } else if (key.name === "return" || key.name === "enter") {
        const candidate = filtered[index];
        if (candidate) finish(candidate);
      } else if (key.name === "up") {
        index -= 1;
        clampIndex();
        erase();
        render();
      } else if (key.name === "down") {
        index += 1;
        clampIndex();
        erase();
        render();
      } else if (key.name === "backspace" || key.sequence === "\x7f") {
        query = query.slice(0, -1);
        refilter();
        erase();
        render();
      } else if (key.sequence && !key.ctrl && key.meta !== true) {
        query += key.sequence;
        index = 0;
        refilter();
        erase();
        render();
      }
    };

    stdin.on("keypress", onKey);
    render();
  });
}

// ---------------------------------------------------------------------------
// Numbered select (simple list, no filtering)
// ---------------------------------------------------------------------------

export interface NumberedSelectOptions {
  /** Title printed above the list. */
  title?: string;
  /** Question prompt (defaults to `Pick [1-n]: `). */
  prompt?: string;
}

/**
 * Numbered list pick: prints `1) label — detail` rows and reads a number.
 * Returns the chosen index, or `null` on an invalid/empty answer.
 * Returns `null` immediately when stdin isn't interactive.
 */
export async function numberedSelect(
  items: Array<{ label: string; detail?: string }>,
  opts: NumberedSelectOptions = {},
): Promise<number | null> {
  if (items.length === 0) return null;
  if (process.stdin.isTTY !== true) return null;

  const readlinePromises = await import("node:readline/promises");
  const rl = readlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  console.log(`\n${opts.title ?? "Pick one:"}\n`);
  items.forEach((item, i) => {
    const detail = item.detail ? ` — ${item.detail}` : "";
    console.log(`  ${i + 1}) ${item.label}${detail}`);
  });
  console.log("");

  try {
    const prompt = opts.prompt ?? `Pick [1-${items.length}]: `;
    const answer = await rl.question(prompt);
    const idx = parseInt(answer.trim(), 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= items.length) {
      console.error("Invalid selection.");
      return null;
    }
    return idx;
  } finally {
    rl.close();
  }
}
