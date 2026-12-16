/**
 * Render raw transcript slices and prior compartments into historian
 * input text.
 *
 * Tool traffic is collapsed to one-liners (`TC:` notation, MC-style):
 * tool call arguments are previewed, tool results are reduced to a
 * line/char count — terminal output is dropped at render time and the
 * full bytes stay in the raw transcript, which the historian never needs
 * verbatim. User and assistant text passes through verbatim so the
 * KEEP/DROP filter (a prompt rule, see {@link ./prompt.ts}) can quote
 * user lines exactly.
 *
 * `<session_references>` assembly gives the historian its whole-arc view
 * without re-feeding raw history (#3776): prior compartments at their
 * current serving tier, read-only.
 *
 * @module
 */

import { servingTier } from "./compartments.js";
import type { Compartment, StoredMessage } from "./types.js";

/** Preview length for tool-call argument one-liners. */
const ARGS_PREVIEW_CHARS = 80;

/** Extract the text of an OpenAI message content (string or parts array). */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        parts.push((part as { text: string }).text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/** One-line preview of a string (whitespace-normalized, truncated). */
function preview(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…`;
}

interface ToolCallShape {
  id?: unknown;
  function?: { name?: unknown; arguments?: unknown };
  type?: unknown;
}

/** Tool calls of an assistant message, if any. */
function toolCallsOf(message: unknown): ToolCallShape[] {
  const calls = (message as { tool_calls?: unknown } | null)?.tool_calls;
  if (!Array.isArray(calls)) return [];
  return calls.filter(
    (call): call is ToolCallShape => typeof call === "object" && call !== null,
  );
}

/**
 * Render one raw slice for the historian. Every message gets exactly
 * one `[seq]` line (never two, never zero) so ordinal ranges in the
 * historian's output map 1:1 onto the transcript.
 *
 * - system / user / assistant text — verbatim (user text is what the
 *   KEEP/DROP filter quotes; it must not be paraphrased at render time);
 * - assistant tool calls — `TC: name(args…)`;
 * - tool results — `TC: name(args…) → N lines` when the matching call is
 *   in the same slice (matched by call id), else `TC: result → N lines`.
 */
export function renderHistorianSlice(messages: readonly StoredMessage[]): string {
  // tool_call_id → `name(args)` preview, from earlier assistant messages
  const callsById = new Map<string, string>();
  for (const message of messages) {
    for (const call of toolCallsOf(message.content)) {
      if (typeof call.id === "string") {
        const fn = call.function ?? {};
        const name = typeof fn.name === "string" ? fn.name : "tool";
        const args = typeof fn.arguments === "string" ? fn.arguments : "";
        callsById.set(call.id, `${name}(${preview(args, ARGS_PREVIEW_CHARS)})`);
      }
    }
  }

  const lines: string[] = [];
  for (const message of messages) {
    const role = message.role;
    const calls = toolCallsOf(message.content);
    if (role === "tool") {
      const text = messageText((message.content as { content?: unknown } | null)?.content);
      const callId = (message.content as { tool_call_id?: unknown } | null)?.tool_call_id;
      const label =
        typeof callId === "string" ? callsById.get(callId) ?? "result" : "result";
      lines.push(`[${message.seq}] TC: ${label} → ${text ? text.split("\n").length : 0} lines`);
      continue;
    }
    if (calls.length > 0) {
      for (const call of calls) {
        const fn = call.function ?? {};
        const name = typeof fn.name === "string" ? fn.name : "tool";
        const args = typeof fn.arguments === "string" ? fn.arguments : "";
        lines.push(`[${message.seq}] TC: ${name}(${preview(args, ARGS_PREVIEW_CHARS)})`);
      }
      const text = messageText((message.content as { content?: unknown } | null)?.content);
      if (text.trim().length > 0) {
        lines.push(`[${message.seq}] ${role}: ${text}`);
      }
      continue;
    }
    const text = messageText((message.content as { content?: unknown } | null)?.content);
    if (text.trim().length === 0) {
      lines.push(`[${message.seq}] ${role}: (empty)`);
      continue;
    }
    lines.push(`[${message.seq}] ${role}: ${text}`);
  }
  return lines.join("\n");
}

/**
 * Assemble `<session_references>`: the session's prior compartments in
 * transcript order, each at its current serving tier. Read-only
 * context for the historian (#3776) — the prompt forbids rewriting,
 * extending, or re-summarizing anything in this block.
 */
export function renderSessionReferences(
  compartments: readonly Compartment[],
  currentTurn: number,
): string {
  const ordered = [...compartments].sort((a, b) => a.start_seq - b.start_seq);
  if (ordered.length === 0) return "<session_references>\n(none yet — this is the first pass)\n</session_references>";
  const blocks: string[] = [];
  for (const compartment of ordered) {
    const tier = servingTier(compartment, currentTurn);
    blocks.push(
      `[${compartment.start_seq}-${compartment.end_seq}] ${compartment.episode_type} ` +
        `(importance ${compartment.importance}, compacted turn ${compartment.created_turn}):\n` +
        compartment.tiers[tier],
    );
  }
  return `<session_references>\n${blocks.join("\n\n")}\n</session_references>`;
}
