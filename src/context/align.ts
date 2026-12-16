/**
 * Align an incoming request body against the stored raw transcript.
 *
 * Hash matching classifies a request into one of four modes:
 *
 *  1. **prefix-extend** — every stored message is a byte-identical prefix
 *     of the incoming list; the rest is new material. The normal turn.
 *  2. **host-compacted** — the host dropped, mutated, or summarized
 *     stored messages, but its retained tail still matches ours. We keep
 *     our frozen compartments and serve our full-fidelity copies of
 *     everything the host replaced (dropping the host's summary), which
 *     also repairs tool-call pairing that host truncation broke
 *     (#3766). Up to {@link MAX_ORPHANED_TAIL} of the newest stored
 *     messages may be absent from the incoming list (host
 *     re-truncation); the retained run then anchors a few messages short
 *     of the newest stored message and the unmatched tail is orphaned.
 *  3. **mutated-resync** — no continuity: the incoming list matches no
 *     stored tail and only a (possibly empty) prefix. The incoming list
 *     is the current truth; the caller serves it raw and resyncs the
 *     transcript (orphan the unmatched stored tail, then append the
 *     incoming messages past the prefix). This also covers stale
 *     replays: a host re-sending an earlier request abandons whatever
 *     followed it, and resync keeps the transcript on the branch the
 *     host actually continued.
 *  4. **new-session** — the anchor (system + first user message) matches
 *     no open session. A *changed* anchor is deliberately treated as a
 *     new session too: the host rewrote its head, and a fresh transcript
 *     keyed by the new anchor is the safe degradation — raw is still
 *     kept and the old record stays untouched.
 *
 * @module
 */

import { messageHash, messageApproxTokens, anchorHash } from "./fingerprint.js";
import type { SessionRecord, StoredMessage } from "./types.js";

/**
 * Up to how many of the newest stored messages may be missing from the
 * incoming list while still classifying as host-compacted (the host
 * re-truncated or dropped them between turns). The unmatched tail is
 * orphaned (moved to `orphaned.jsonl`) instead of failing alignment.
 */
const MAX_ORPHANED_TAIL = 3;

/**
 * Minimum retained-run length when the run anchors short of the newest
 * stored message: a single-message match is not enough evidence to
 * orphan the tail.
 */
const MIN_RUN_WHEN_ORPHANING = 2;

/** A parsed OpenAI chat-completions request body. */
export interface ChatBody {
  messages?: unknown[];
  [key: string]: unknown;
}

/** Result of matching one incoming message list against the stored messages. */
export interface StoredAlignResult {
  mode: "prefix-extend" | "host-compacted" | "mutated-resync";
  /** How many leading stored messages are byte-identical to the incoming list. */
  prefixLen: number;
  /**
   * Stored seq after which incoming messages are new material — the
   * append point for the store and the verbatim-serve boundary for the
   * splice. In host-compacted mode everything in `(compacted_upto,
   * appendFrom]` is served from our full-fidelity stored copies.
   */
  appendFrom: number;
  /**
   * Incoming index range `[start, end)` that matches the stored tail
   * (host-compacted only; `null` otherwise). Everything after it in the
   * incoming list is new material to store; everything between the
   * prefix and it is the host's replacement (summary or mutated
   * messages) which we drop and never store.
   */
  retainedIncoming: [number, number] | null;
}

/** Session-level classification of one request. */
export type AlignOutcome =
  | { mode: "prefix-extend"; anchor: string; prefixLen: number; appendFrom: number }
  | {
      mode: "host-compacted";
      anchor: string;
      prefixLen: number;
      appendFrom: number;
      retainedIncoming: [number, number];
    }
  | { mode: "mutated-resync"; anchor: string; prefixLen: number }
  | { mode: "new-session"; anchor: string };

/** Only OpenAI chat-completions shaped bodies are optimized (v1 scope, #3783). */
export function parseChatBody(body: unknown): ChatBody | null {
  if (typeof body !== "object" || body === null) return null;
  const candidate = body as ChatBody;
  if (!Array.isArray(candidate.messages)) return null;
  if (candidate.messages.length === 0) return null;
  for (const message of candidate.messages) {
    if (typeof message !== "object" || message === null || typeof (message as { role?: unknown }).role !== "string") {
      return null;
    }
  }
  return candidate;
}

/** Content hashes for one incoming message list, position-aligned. */
export function hashIncoming(messages: unknown[]): string[] {
  return messages.map((message) => messageHash(message));
}

/**
 * Match an incoming message list against the stored transcript.
 *
 * The retained-region search anchors at the *stored* tail, not at the
 * end of the incoming list: a host-compacted request normally carries
 * new messages appended after the retained region, so the matched run
 * ending mid-list is the expected shape, not an error.
 */
export function alignAgainstStored(incomingHashes: string[], stored: StoredMessage[]): StoredAlignResult {
  const n = stored.length;
  if (n === 0) {
    return { mode: "prefix-extend", prefixLen: 0, appendFrom: 0, retainedIncoming: null };
  }

  let prefixLen = 0;
  while (prefixLen < n && prefixLen < incomingHashes.length && incomingHashes[prefixLen] === stored[prefixLen].content_hash) {
    prefixLen += 1;
  }
  if (prefixLen === n) {
    return { mode: "prefix-extend", prefixLen, appendFrom: n, retainedIncoming: null };
  }
  if (incomingHashes.length === 0) {
    return { mode: "mutated-resync", prefixLen: 0, appendFrom: 0, retainedIncoming: null };
  }

  // Locate the retained region: the longest run in the incoming list
  // matching a consecutive stored run that ends at (or just short of)
  // the newest stored message. Searching by hash positions makes this
  // linear in practice: only incoming positions equal to one of the
  // last few stored messages can start (backwards from) a candidate.
  const incomingPos = new Map<string, number[]>();
  for (let i = 0; i < incomingHashes.length; i += 1) {
    const list = incomingPos.get(incomingHashes[i]);
    if (list) {
      list.push(i);
    } else {
      incomingPos.set(incomingHashes[i], [i]);
    }
  }

  let best: { runEnd: number; endSeq: number; run: number } | null = null;
  const minSeq = Math.max(prefixLen, n - 1 - MAX_ORPHANED_TAIL);
  for (let endSeq = n - 1; endSeq >= minSeq; endSeq -= 1) {
    const positions = incomingPos.get(stored[endSeq].content_hash);
    if (!positions) continue;
    for (const runEnd of positions) {
      // The run never extends down into the byte-identical prefix
      // region: with duplicate messages in the transcript a longer run
      // could otherwise reach back through it and report an ambiguous
      // retained range. Runs are maximal subject to this bound.
      let run = 1;
      while (
        runEnd - run >= 0 &&
        endSeq - run >= 0 &&
        runEnd - run >= prefixLen &&
        incomingHashes[runEnd - run] === stored[endSeq - run].content_hash
      ) {
        run += 1;
      }
      const orphansTail = endSeq < n - 1;
      if (orphansTail && run < MIN_RUN_WHEN_ORPHANING) continue;
      // Longest run wins; ties prefer the larger end seq (less
      // orphaning) — sha-256 matches are not coincidences, but a longer
      // run is stronger evidence of where the retained region lies.
      if (!best || run > best.run || (run === best.run && endSeq > best.endSeq)) {
        best = { runEnd, endSeq, run };
      }
    }
  }

  if (!best) {
    // The host's current view contains none of our newest material:
    // there is no trustworthy continuity to keep serving ours from.
    // Serve the incoming body raw and resync the transcript to it.
    return { mode: "mutated-resync", prefixLen, appendFrom: prefixLen, retainedIncoming: null };
  }

  return {
    mode: "host-compacted",
    prefixLen,
    appendFrom: best.endSeq + 1,
    retainedIncoming: [best.runEnd - best.run + 1, best.runEnd + 1],
  };
}

/**
 * Classify a request against the session registry and the active store.
 *
 * `activeStore` is the store for the (single) session this proxy process
 * serves (#3780); `registry` maps anchor hashes to known session records
 * (survives proxy restarts).
 */
export function classifyRequest(
  body: ChatBody,
  activeStore: { anchorHash: string; rawMessages: StoredMessage[] } | null,
  registry: Map<string, SessionRecord>,
): AlignOutcome {
  const messages = body.messages ?? [];
  const anchor = anchorHash(messages);
  if (activeStore && activeStore.anchorHash === anchor) {
    const result = alignAgainstStored(hashIncoming(messages), activeStore.rawMessages);
    switch (result.mode) {
      case "prefix-extend":
        return { mode: "prefix-extend", anchor, prefixLen: result.prefixLen, appendFrom: result.appendFrom };
      case "host-compacted":
        return {
          mode: "host-compacted",
          anchor,
          prefixLen: result.prefixLen,
          appendFrom: result.appendFrom,
          retainedIncoming: result.retainedIncoming ?? [0, 0],
        };
      case "mutated-resync":
        return { mode: "mutated-resync", anchor, prefixLen: result.prefixLen };
    }
  }
  // A changed anchor is deliberately a new session (see the module doc):
  // the host rewrote its head, and a fresh transcript keyed by the new
  // anchor is the safe degradation.
  return { mode: "new-session", anchor };
}

/** Rough token profile of an incoming body, for the turn log. */
export function incomingTokenProfile(body: ChatBody): { messageTokens: number } {
  let messageTokens = 0;
  for (const message of body.messages ?? []) {
    messageTokens += messageApproxTokens(message);
  }
  return { messageTokens };
}
