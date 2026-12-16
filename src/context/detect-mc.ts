/**
 * Detect magic-context-managed sessions on the wire (#3756).
 *
 * magic-context is a harness plugin family that manages the session's
 * context itself; when it is active the optimizer must pass bodies
 * through completely untouched — trimming MC's cache-stable layout
 * would bust its cache for no gain (#3771).
 *
 * Two wire markers, both intentionally loose: a false positive only
 * costs a pass-through, while a false negative would corrupt a
 * layout MC depends on.
 *
 *  1. any tool definition whose function name starts with `ctx_`;
 *  2. any message whose text contains `<project-memory>`.
 *
 * @module
 */

import type { ChatBody } from "./align.js";
import { messageText } from "./render.js";

/**
 * The function name of one tool definition. OpenAI nests it under
 * `function.name`; some clients send a flat `name`. Anything else is
 * not a name we can classify.
 */
function toolFunctionName(tool: unknown): string | null {
  if (typeof tool !== "object" || tool === null) return null;
  const nested = (tool as { function?: { name?: unknown } }).function;
  if (nested !== null && typeof nested === "object" && typeof nested.name === "string") {
    return nested.name;
  }
  const flat = (tool as { name?: unknown }).name;
  return typeof flat === "string" ? flat : null;
}

/** The text of one wire message: its `content` (string or parts). */
function wireMessageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  return messageText(content);
}

/**
 * Whether the request body belongs to a magic-context-managed session.
 * Deliberately cheap and permissive — see the module doc.
 */
export function detectMagicContext(body: ChatBody): boolean {
  // Marker 1: ctx_* tool definitions.
  const tools = (body as { tools?: unknown }).tools;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      const name = toolFunctionName(tool);
      if (name !== null && name.startsWith("ctx_")) return true;
    }
  }

  // Marker 2: <project-memory> injection blocks in any message text.
  for (const message of body.messages ?? []) {
    if (wireMessageText(message).includes("<project-memory>")) return true;
  }
  return false;
}
