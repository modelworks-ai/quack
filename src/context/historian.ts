/**
 * The historian: background compaction passes over the raw transcript.
 *
 * One run = one direct adaptor POST (bypassing the proxy pipeline entirely,
 * #3767 — this module is the only place the optimizer talks to the wire,
 * and it never routes through the proxy it would reenter). The run is
 * fire-and-forget from the request path: compaction is opportunistic and
 * never blocks a wire body (#3765).
 *
 * Compact-once (#3782, #3787): the slice always starts at
 * `compactedUpto + 1` — the oldest un-compacted ordinal — and validation
 * rejects any output range overlapping a live frozen compartment. The
 * only re-optimization path is an explicit manual re-compact from raw,
 * which does not go through this module's trigger.
 *
 * Never re-optimizes already-optimized content — frozen compartments are
 * spliced verbatim, and their tokens never count toward the trigger.
 *
 * @module
 */

import { renderHistorianSlice, renderSessionReferences } from "./render.js";
import { HISTORIAN_SYSTEM_PROMPT } from "./prompt.js";
import type {
  Compartment,
  CompartmentTier,
  HistorianResult,
  HistorianTarget,
  StoredMessage,
} from "./types.js";
import type { SessionStore } from "./store.js";

/** Result of a historian run attempt (also used for skip/abort logging). */
export interface HistorianRunOutcome {
  /** True when compartments were produced (caller persists them). */
  ran: boolean;
  /** Why the run did not happen / failed. */
  reason?:
    | "no-slice"
    | "below-threshold"
    | "busy"
    | "upstream-error"
    | "bad-output";
  /** Human-readable detail for debug logs. */
  detail?: string;
  /** The validated result when `ran` is true. */
  result?: HistorianResult;
}

/** Tuning knobs for trigger math (defaults from spec §11 / #3785). */
export interface HistorianRunOptions {
  recencyTokens: number;
  compactThreshold: number;
  maxBatchTokens: number;
}

/** One store may have at most one historian run in flight. */
const busyStores = new WeakSet<object>();

/** Whether a historian run is currently in flight for this store. */
export function historianBusy(store: SessionStore): boolean {
  return busyStores.has(store);
}

/**
 * Compute the completed-turn boundary: the last ordinal before the
 * final user message. Everything at or after the final user message is
 * the in-flight turn and is never compactable (#3765).
 */
function completedBoundary(messages: readonly StoredMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") return messages[i].seq - 1;
  }
  return 0; // no user message yet — nothing is a completed turn
}

/**
 * The slice selection / trigger math (spec §3 step 5).
 *
 * Eligible material = completed turns only, past the verbatim recency
 * window, past the last frozen compartment boundary, and only if the
 * eligible token mass exceeds `compactThreshold`. The slice is then
 * capped at `maxBatchTokens` (walking forward from the oldest eligible
 * ordinal, so nothing eligible is stranded behind the cap).
 *
 * Returns `null` when there is nothing worth compacting.
 */
export function selectHistorianSlice(
  store: SessionStore,
  opts: HistorianRunOptions,
): { from: number; to: number; tokens: number } | null {
  const messages = store.rawMessages;
  if (messages.length === 0) return null;

  // Verbatim recency window: walk back from the tail accumulating
  // approximate tokens until the budget is reached.
  let acc = 0;
  let windowStartIdx = messages.length - 1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (acc >= opts.recencyTokens) {
      windowStartIdx = i + 1;
      break;
    }
    acc += messages[i].approx_tokens;
    windowStartIdx = i;
  }
  // A zero-token recency budget breaks the scan on its first iteration
  // (0 >= 0), pointing one past the last message — clamp to the tail so
  // the ceiling still lands on the completed-turn boundary.
  const windowFloorSeq =
    messages[Math.min(windowStartIdx, messages.length - 1)].seq;

  // Compactable ceiling: completed turns AND outside the window.
  const ceiling = Math.min(completedBoundary(messages), windowFloorSeq - 1);

  // Compact-once: never re-enter frozen territory.
  const from = store.compactedUpto + 1;
  if (from > ceiling) return null;

  // Token mass of the eligible range.
  let tokens = 0;
  let to = ceiling;
  for (const message of messages) {
    if (message.seq >= from && message.seq <= ceiling) {
      tokens += message.approx_tokens;
    }
  }
  if (tokens <= opts.compactThreshold) return null;

  // Cap the batch: walk forward from `from` until the budget is blown.
  let batchAcc = 0;
  for (const message of messages) {
    if (message.seq < from) continue;
    if (message.seq > ceiling) break;
    if (message.seq > from && batchAcc + message.approx_tokens > opts.maxBatchTokens) {
      to = message.seq - 1;
      break;
    }
    batchAcc += message.approx_tokens;
  }
  // Recompute the batch's true token mass for stats.
  let batchTokens = 0;
  for (const message of messages) {
    if (message.seq >= from && message.seq <= to) {
      batchTokens += message.approx_tokens;
    }
  }
  return { from, to, tokens: batchTokens };
}

/** Unwrap a circuit adaptor response to the model's text output. */
function resolveModelText(payload: unknown): string | null {
  let obj: unknown = payload;
  // The circuit envelope may carry the completion as a JSON string
  // (`chat_completion_output`) — unwrap one level (critical context:
  // it is a JSON string, not an object).
  if (obj !== null && typeof obj === "object" && "chat_completion_output" in obj) {
    const inner = (obj as { chat_completion_output?: unknown }).chat_completion_output;
    if (typeof inner === "string") {
      try {
        obj = JSON.parse(inner);
      } catch {
        return inner; // already plain text
      }
    } else if (inner !== null && typeof inner === "object") {
      obj = inner;
    }
  }
  const choices = (obj as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const content = (choices[0] as { message?: { content?: unknown } } | null)?.message
    ?.content;
  return typeof content === "string" ? content : null;
}

/**
 * Accumulate a streaming adaptor response (NDJSON `application/stream+json`
 * or SSE `text/event-stream`) into a single chat-completion envelope so
 * `resolveModelText` / `resolveUsage` work on it unchanged.
 *
 * Live adaptors stream even for `stream:false` requests: the non-SSE branch
 * forwards upstream chunks as NDJSON lines, the SSE branch wraps them in
 * `data:` frames. There is no single-JSON response shape from a live adaptor.
 */
function accumulateStreamChunks(raw: string): unknown {
  let text = "";
  let message: string | null = null;
  let usage: unknown = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const jsonText = trimmed.startsWith("data:")
      ? trimmed.slice(5).trim()
      : trimmed;
    if (!jsonText || jsonText === "[DONE]") continue;
    let chunk: unknown;
    try {
      chunk = JSON.parse(jsonText);
    } catch {
      continue; // keep-alive comment, partial frame, or stray text
    }
    const choice = (chunk as { choices?: unknown[] } | null)?.choices?.[0] as
      | { delta?: { content?: unknown }; message?: { content?: unknown } }
      | undefined;
    const deltaContent = choice?.delta?.content;
    if (typeof deltaContent === "string") text += deltaContent;
    const messageContent = choice?.message?.content;
    if (typeof messageContent === "string") message = messageContent;
    const chunkUsage = (chunk as { usage?: unknown } | null)?.usage;
    if (chunkUsage !== null && typeof chunkUsage === "object") usage = chunkUsage;
  }
  // Non-delta (message-style) adaptors emit the full text in one frame.
  if (!text && message !== null) text = message;
  return { choices: [{ message: { content: text } }], usage: usage ?? undefined };
}

/** Extract usage numbers from a circuit adaptor response, if present. */
function resolveUsage(payload: unknown): { inTokens: number; outTokens: number } {
  let obj: unknown = payload;
  if (obj !== null && typeof obj === "object" && "chat_completion_output" in obj) {
    const inner = (obj as { chat_completion_output?: unknown }).chat_completion_output;
    if (typeof inner === "string") {
      try {
        obj = JSON.parse(inner);
      } catch {
        obj = null;
      }
    } else if (inner !== null && typeof inner === "object") {
      obj = inner;
    }
  }
  const usage = (obj as { usage?: unknown } | null)?.usage;
  if (usage === null || typeof usage !== "object") return { inTokens: 0, outTokens: 0 };
  const prompt = (usage as { prompt_tokens?: unknown }).prompt_tokens;
  const completion = (usage as { completion_tokens?: unknown }).completion_tokens;
  return {
    inTokens: typeof prompt === "number" ? prompt : 0,
    outTokens: typeof completion === "number" ? completion : 0,
  };
}

/** Pull the `<compartments>` block out of a model response. */
function extractCompartmentsXml(text: string): string | null {
  const match = text.match(/<compartments>[\s\S]*?<\/compartments>/);
  return match ? match[0] : null;
}

/** Read one XML tag's inner text. Returns `null` when absent or empty. */
function tagText(block: string, tag: string): string | null {
  const match = block.match(
    new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`),
  );
  if (!match) return null;
  const text = match[1].trim();
  return text.length > 0 ? text : null;
}

function parseIntStrict(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  return Number(text.trim());
}

/**
 * Parse and validate the historian's XML output against the slice and
 * the existing frozen compartments. Returns `null` on ANY violation —
 * the caller treats a bad output as a no-op run (never a partial
 * write, so the store can never hold a half-done batch, #3765).
 *
 * Validation (spec §5):
 * - exactly one `<compartments>` block, at least one compartment;
 * - first range starts at the slice's first ordinal, ranges are
 *   contiguous (next start === previous end + 1), non-overlapping,
 *   within the slice;
 * - all four tiers present and non-empty; importance 0–99;
 * - no range may overlap a live frozen compartment (double-enforced
 *   compact-once, #3787);
 * - `<unprocessed_from>`, when present, is inside the slice, after the
 *   last covered ordinal; absent means the slice was covered to its end.
 */
export function parseHistorianOutput(
  xml: string,
  slice: { from: number; to: number },
  compactedUpto: number,
): { compartments: HistorianResult["compartments"]; unprocessedFrom?: number } | null {
  const blocks = xml.match(/<compartments>([\s\S]*?)<\/compartments>/);
  if (!blocks) return null;
  const body = blocks[1];

  const rawCompartments: HistorianResult["compartments"] = [];
  const re = /<compartment>([\s\S]*?)<\/compartment>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const block = m[1];

    const rangeText = tagText(block, "range");
    if (!rangeText) return null;
    const rangeMatch = rangeText.match(/^(\d+)-(\d+)$/);
    if (!rangeMatch) return null;
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (end < start) return null;
    if (start < slice.from || end > slice.to) return null;

    // Compact-once: frozen territory is untouchable.
    if (start <= compactedUpto) return null;

    const episodeType = tagText(block, "episode_type");
    if (!episodeType) return null;

    const importanceText = tagText(block, "importance");
    if (!importanceText) return null;
    const importance = parseIntStrict(importanceText);
    if (importance === null || importance > 99) return null;

    const tiers: Partial<Record<CompartmentTier, string>> = {};
    for (const tier of ["p1", "p2", "p3", "p4"] as const) {
      const text = tagText(block, tier);
      if (!text) return null;
      tiers[tier] = text;
    }

    rawCompartments.push({
      start_seq: start,
      end_seq: end,
      episode_type: episodeType,
      importance,
      tiers: tiers as Record<CompartmentTier, string>,
    });
  }
  if (rawCompartments.length === 0) return null;

  // Contiguity: first starts at `from`, each next abuts.
  let expected = slice.from;
  for (const compartment of rawCompartments) {
    if (compartment.start_seq !== expected) return null;
    expected = compartment.end_seq + 1;
  }

  const coveredTo = expected - 1;

  const unprocessedText = tagText(body, "unprocessed_from");
  let unprocessedFrom: number | undefined;
  if (unprocessedText !== null) {
    const value = parseIntStrict(unprocessedText);
    if (value === null) return null;
    if (value <= coveredTo || value > slice.to) return null;
    unprocessedFrom = value;
  } else if (coveredTo < slice.to) {
    // Coverage stopped short of the slice end with no marker — reject.
    return null;
  }

  return { compartments: rawCompartments, unprocessedFrom };
}

/**
 * Run one historian pass for this session's store. Never throws —
 * check `outcome.ran` and `outcome.reason`. At most one run per store
 * is in flight at a time; a concurrent attempt returns `"busy"` without
 * touching the wire.
 *
 * The caller (the request path) persists the result: `addCompartment`
 * for each compartment, plus stats. The historian never mutates the
 * store itself, so a failed validation leaves zero residue.
 */
export async function runHistorian(
  store: SessionStore,
  target: HistorianTarget,
  opts: HistorianRunOptions,
  apiBase: string,
  getAccessToken: () => string,
  log?: (line: string) => void,
): Promise<HistorianRunOutcome> {
  if (busyStores.has(store)) {
    return { ran: false, reason: "busy", detail: "a historian run is already in flight" };
  }

  const slice = selectHistorianSlice(store, opts);
  if (!slice) {
    return { ran: false, reason: "no-slice", detail: "nothing eligible to compact" };
  }
  log?.(
    `historian: slice [${slice.from}-${slice.to}] (~${slice.tokens} tokens), ` +
      `target ${target.model_id}`,
  );

  busyStores.add(store);
  try {
    // Assemble the one-shot input: read-only references + the new slice.
    const sliceMessages = store.rawMessages.filter(
      (message) => message.seq >= slice.from && message.seq <= slice.to,
    );
    const input =
      renderSessionReferences(store.frozenCompartments, store.turnNumber) +
      "\n\n<slice>\n" +
      renderHistorianSlice(sliceMessages) +
      "\n</slice>";

    const url =
      apiBase.replace(/\/+$/, "") +
      `/api/circuit-adaptors/${target.adaptor_uid}/query`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${getAccessToken()}`,
      },
      body: JSON.stringify({
        model: target.model_id,
        stream: false,
        // An explicit output cap guards against a runaway reasoning burn,
        // but it must clear the compartment payload for large slices: 8000
        // truncated a 352-message slice mid-<compartments> (finish_reason
        // "length", cr-fdf4nuo2jy4gocber54i6vjv) and the validation then
        // rejected the whole output, leaving the slice uncompacted. 16000
        // gives ~2x headroom over the ~9K that slice needed; the cap is a
        // ceiling, not a reservation, so it costs nothing when unused.
        max_tokens: 16000,
        messages: [
          { role: "system", content: HISTORIAN_SYSTEM_PROMPT },
          { role: "user", content: input },
        ],
      }),
    });

    if (!response.ok) {
      const detail = `${response.status} ${response.statusText}`;
      log?.(`historian: adaptor query failed: ${detail}`);
      return { ran: false, reason: "upstream-error", detail };
    }

    // Live adaptors stream even for `stream:false` (NDJSON or SSE frames);
    // only mocked/test servers answer with a single JSON envelope.
    const contentType = response.headers.get("content-type") ?? "";
    const isStream =
      contentType.includes("stream+json") || contentType.includes("event-stream");
    const payload: unknown = isStream
      ? accumulateStreamChunks(await response.text())
      : await response.json();
    const text = resolveModelText(payload);
    if (!text) {
      log?.("historian: could not resolve model text from adaptor response");
      return { ran: false, reason: "bad-output", detail: "unresolvable response shape" };
    }

    const xml = extractCompartmentsXml(text);
    if (!xml) {
      log?.("historian: response contained no <compartments> block");
      return { ran: false, reason: "bad-output", detail: "missing <compartments> block" };
    }

    const parsed = parseHistorianOutput(xml, slice, store.compactedUpto);
    if (!parsed) {
      log?.("historian: output failed validation — leaving store untouched");
      return { ran: false, reason: "bad-output", detail: "validation failed" };
    }

    const usage = resolveUsage(payload);
    const runUid = response.headers.get("x-circuit-run-uid");
    log?.(
      `historian: ${parsed.compartments.length} compartment(s) covering ` +
        `[${slice.from}-${parsed.unprocessedFrom !== undefined ? parsed.unprocessedFrom - 1 : slice.to}]` +
        (runUid ? ` (run ${runUid})` : ""),
    );

    const result: HistorianResult = {
      compartments: parsed.compartments,
      unprocessedFrom: parsed.unprocessedFrom,
      inTokens: usage.inTokens,
      outTokens: usage.outTokens,
      runUid: runUid ?? undefined,
    };
    return { ran: true, result };
  } catch (err) {
    const detail = (err as Error).message;
    log?.(`historian: run aborted: ${detail}`);
    return { ran: false, reason: "upstream-error", detail };
  } finally {
    busyStores.delete(store);
  }
}
