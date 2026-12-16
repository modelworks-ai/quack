/**
 * Hashing and token estimation for the context optimizer.
 *
 * Per-message content hashes give byte-identity checks; the session
 * anchor (system + first user message, tool definitions excluded — the
 * host mutates both tool lists and old tool outputs mid-session) gives
 * cross-process session identity.
 *
 * @module
 */

import { createHash, randomUUID } from "node:crypto";

/** sha-256 hex digest of a string. */
export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic JSON serialization: object keys sorted recursively so
 * the same logical value always hashes the same regardless of key order.
 */
export function stableStringify(value: unknown): string {
  return serialize(value);
}

function serialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(serialize).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const body = keys
    .map((k) => `${JSON.stringify(k)}:${serialize((value as Record<string, unknown>)[k])}`)
    .join(",");
  return `{${body}}`;
}

/** Content hash of one wire message (byte-identity check). */
export function messageHash(message: unknown): string {
  return sha256(stableStringify(message));
}

/** Cheap approximate token count: ~4 characters per token. */
export function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Approx tokens of a wire message, from its canonical JSON. */
export function messageApproxTokens(message: unknown): number {
  return approxTokens(stableStringify(message));
}

/**
 * Session anchor: the leading system messages plus the first user
 * message. Tool definitions are excluded (plugins mutate and reorder
 * them mid-session), and so are later messages (hosts re-truncate old
 * tool outputs, so the message head is only stable at the very start).
 */
export function anchorHash(messages: unknown[]): string {
  const system: unknown[] = [];
  let firstUser: unknown = null;
  for (const message of messages) {
    const role = (message as { role?: unknown } | null)?.role;
    if (role === "system" && firstUser === null) {
      system.push(message);
      continue;
    }
    if (role === "user" && firstUser === null) {
      firstUser = message;
      break;
    }
    if (system.length > 0) break; // system block ended by any other role
  }
  return sha256(
    stableStringify({
      kind: "xrouter-context-anchor-v1",
      system,
      first_user: firstUser,
    }),
  );
}

/** Short session uid from an anchor hash. */
export function sessionUid(anchor: string): string {
  return anchor.slice(0, 12);
}

/** Random per-request id for turn records. */
export function newRequestId(): string {
  return randomUUID();
}
