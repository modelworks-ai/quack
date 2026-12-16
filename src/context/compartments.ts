/**
 * Compartment tier aging + the wire-body splice.
 *
 * **Byte stability is this module's contract** (#3789): for identical
 * (compartments, tiers, stored tail, new messages) the splice emits
 * byte-identical wire messages. Every input to the splice is immutable
 * or append-only — compartments are frozen, stored messages are
 * append-only, tiers are a pure lookup — so between the only two
 * prefix-changing events (a new compartment batch, a tier switch) the
 * served prefix is byte-identical and the provider prompt cache holds.
 *
 * Tier aging is a deterministic in-process lookup (#3775): all four
 * paraphrase tiers are generated once at creation; the serving tier is
 * a pure function of importance and age in turns. Zero model calls.
 *
 * The verbatim recency window is honored *by construction*: the
 * historian only ever creates compartments for material beyond the
 * window at creation time, and the transcript tail only grows, so a
 * compartment never slides into the window afterwards. The splice
 * therefore needs no window arithmetic — it serves what it is given.
 *
 * @module
 */

import type { Compartment, CompartmentTier, StoredMessage } from "./types.js";

/**
 * Serving-tier age bands, in turns since compartment creation. Tunable
 * from this one table (#3785-adjacent; first guesses per spec §11).
 */
export const TIER_BANDS = {
  /** Younger than this many turns → P2 (natural density). */
  p2MaxAge: 50,
  /** Younger than this many turns → P3; older → P4 (distilled). */
  p3MaxAge: 150,
} as const;

/** Importance at or above this pins P1 for life (invariants, corrections). */
export const IMPORTANCE_PIN_P1 = 85;

/**
 * The tier a compartment serves at a given turn. Pure function:
 * importance ≥ 85 → P1 forever; otherwise age
 * (`currentTurn − created_turn`) picks the band.
 */
export function servingTier(
  compartment: Pick<Compartment, "importance" | "created_turn">,
  currentTurn: number,
): CompartmentTier {
  if (compartment.importance >= IMPORTANCE_PIN_P1) return "p1";
  const age = currentTurn - compartment.created_turn;
  if (age < TIER_BANDS.p2MaxAge) return "p2";
  if (age < TIER_BANDS.p3MaxAge) return "p3";
  return "p4";
}

/** One compartment's contribution to the wire history block. */
function compartmentSection(compartment: Compartment, tier: CompartmentTier): string {
  return `## [${compartment.start_seq}-${compartment.end_seq}] ${compartment.episode_type}\n${compartment.tiers[tier]}`;
}

/**
 * Assemble the `<session-history>` message: every compartment at its
 * current serving tier, in transcript order, inside one user-role
 * message. This single message is the entire compacted region —
 * deterministic, so identical state produces identical bytes.
 */
export function historyBlockMessage(compartments: Compartment[], currentTurn: number): {
  message: { role: "user"; content: string };
  served: Array<{ uid: string; tier: CompartmentTier; range: [number, number] }>;
} {
  const ordered = [...compartments].sort((a, b) => a.start_seq - b.start_seq);
  const sections: string[] = [];
  const served: Array<{ uid: string; tier: CompartmentTier; range: [number, number] }> = [];
  for (const compartment of ordered) {
    const tier = servingTier(compartment, currentTurn);
    sections.push(compartmentSection(compartment, tier));
    served.push({ uid: compartment.uid, tier, range: [compartment.start_seq, compartment.end_seq] });
  }
  return {
    message: { role: "user", content: `<session-history>\n${sections.join("\n\n")}\n</session-history>` },
    served,
  };
}

/** Result of a splice. */
export interface SpliceResult {
  /** The wire `messages` array. */
  wireMessages: unknown[];
  /** Which compartments served which ranges at which tier this turn. */
  served: Array<{ uid: string; tier: CompartmentTier; range: [number, number] }>;
}

/**
 * Build the wire message list for an aligned request:
 *
 * - stored messages covered by a compartment → replaced by ONE
 *   `<session-history>` user message (emitted at the position of the
 *   first covered message, all compartments in transcript order);
 * - stored messages not covered (gaps, the verbatim tail, the recency
 *   window) → served verbatim from our full-fidelity stored copies
 *   (this is what repairs tool-call pairing broken by host
 *   truncation, #3766);
 * - `newMessages` (the incoming slice past the seam) → appended
 *   verbatim.
 *
 * Overlapping compartments mean a corrupt store — that throws, and the
 * caller's fail-open wrapper turns it into a raw passthrough.
 */
export function spliceWireBody(params: {
  stored: StoredMessage[];
  compartments: Compartment[];
  currentTurn: number;
  newMessages: unknown[];
}): SpliceResult {
  const ordered = [...params.compartments].sort((a, b) => a.start_seq - b.start_seq);

  // Overlap check — validation prevents this at creation; a store that
  // has it anyway is corrupt, and the caller passes the body through.
  for (let i = 1; i < ordered.length; i += 1) {
    if (ordered[i].start_seq <= ordered[i - 1].end_seq) {
      throw new Error(
        `compartment overlap: [${ordered[i - 1].start_seq}-${ordered[i - 1].end_seq}] and [${ordered[i].start_seq}-${ordered[i].end_seq}]`,
      );
    }
  }

  // Coverage index: first compartment whose start_seq is >= a given seq.
  const coveredFrom = (seq: number): Compartment | null => {
    let lo = 0;
    let hi = ordered.length - 1;
    let found: Compartment | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ordered[mid].start_seq <= seq) {
        found = ordered[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found && found.end_seq >= seq ? found : null;
  };

  const wireMessages: unknown[] = [];
  let historyEmitted = false;
  let served: Array<{ uid: string; tier: CompartmentTier; range: [number, number] }> = [];

  for (const message of params.stored) {
    const compartment = coveredFrom(message.seq);
    if (!compartment) {
      wireMessages.push(message.content);
      continue;
    }
    if (!historyEmitted) {
      const block = historyBlockMessage(ordered, params.currentTurn);
      wireMessages.push(block.message);
      served = block.served;
      historyEmitted = true;
    }
    // covered — the block already carries this range
  }

  for (const message of params.newMessages) {
    wireMessages.push(message);
  }

  return { wireMessages, served };
}
