/**
 * Router context optimizer — the orchestrator (spec §3).
 *
 * Per-request pipeline:
 *   1. Parse the wire body; anything not an OpenAI chat-completions shape
 *      passes through untouched (fail-open, v1 scope #3783).
 *   2. Magic-context detection: pass through completely untouched, no
 *      transcript mutation (#3771/#3756).
 *   3. Anchor the session (system + first user message, #3803), resuming or
 *      creating the shadow store.
 *   4. Classify the request against the stored transcript.
 *   5. Update the store (append new material; on mutated-resync roll back
 *      to the surviving prefix, archiving the dropped tail #3772/#3804).
 *   6. Splice: covered seqs collapse into the tier-picked `<history>` block,
 *      the retained region is served from our full-fidelity stored copies
 *      (#3764), and the outgoing body keeps the agent's exact bytes whenever
 *      nothing was spliced (#3770).
 *   7. Fire the historian opportunistically — it never blocks the wire
 *      (#3765) and its result is persisted on resolution.
 *
 * One proxy process serves one session (#3780); the store is opened lazily
 * on the first recognized request and resumed across restarts by anchor.
 */

import type { OptimizedRequest, RequestOptimizer } from "../types.js";
import type {
  Compartment,
  CompartmentTier,
  ContextOptimizerOptions,
  SessionRecord,
} from "./types.js";
import {
  classifyRequest,
  incomingTokenProfile,
  parseChatBody,
  type ChatBody,
} from "./align.js";
import {
  anchorHash,
  messageApproxTokens,
  messageHash,
  newRequestId,
  sessionUid,
  sha256,
} from "./fingerprint.js";
import { detectMagicContext } from "./detect-mc.js";
import { bumpStats, readIndex, SessionStore } from "./store.js";
import { historyBlockMessage, spliceWireBody } from "./compartments.js";
import { runHistorian } from "./historian.js";

/** The request optimizer plus a shutdown hook for the owning proxy. */
export interface ContextOptimizer extends RequestOptimizer {
  close(): void;
}

/**
 * Create the router context optimizer. The returned object plugs into the
 * proxy's `contextOptimizer` slot (which suppresses llmtrim, #3781) and is
 * fail-open by construction: every unexpected shape passes through.
 */
export function createContextOptimizer(
  options: ContextOptimizerOptions,
): ContextOptimizer {
  const { configHome, apiBase, getAccessToken, historianTarget } = options;
  const debug = (line: string) => options.onDebug?.(line);

  const recencyTokens = options.recencyTokens ?? 24_000;
  const compactThreshold = options.compactThreshold ?? 16_000;
  const maxBatchTokens = options.maxBatchTokens ?? 80_000;

  /** Session registry by anchor hash (lazily loaded, mirrors `index.json`). */
  let registry: Map<string, SessionRecord> | null = null;
  /** The one live store for this proxy process (#3780). */
  let store: SessionStore | null = null;
  let storeAnchor: string | null = null;
  /** Sticky magic-context flag — the session passes through forever. */
  let mcDetected = false;
  /**
   * Canonical per-message serialization of the last served wire list.
   * The provider prompt cache keys on the message sequence, not the
   * JSON envelope — a body whose `messages` array grew is never a
   * byte-prefix of the next full body — so cache stability is checked
   * per message (#3789).
   */
  let lastServedMessages: string[] | null = null;
  let closed = false;

  const loadRegistry = (): Map<string, SessionRecord> => {
    if (!registry) {
      registry = new Map(readIndex(configHome).map((r) => [r.anchor_hash, r]));
    }
    return registry;
  };

  /**
   * Open (or resume) the store for this anchor. A changed anchor mid-session
   * means the host rewrote its head: the previous store is dropped and a
   * fresh transcript keyed by the new anchor is the safe degradation (the
   * old session's files stay on disk; raw is never destroyed, #3772).
   */
  const ensureStore = (body: ChatBody, anchor: string): void => {
    if (store && storeAnchor === anchor) return;
    store = null;
    storeAnchor = null;

    const existing = loadRegistry().get(anchor);
    if (existing?.mc_active) {
      // Detected as magic-context on an earlier proxy run — pass forever.
      mcDetected = true;
      return;
    }
    if (existing) {
      debug(`context: resuming session ${existing.session_uid} by anchor`);
      store = new SessionStore(configHome, existing, true);
    } else {
      const now = new Date().toISOString();
      store = SessionStore.create(configHome, {
        session_uid: sessionUid(anchor),
        anchor_hash: anchor,
        model_id: typeof body.model === "string" ? body.model : null,
        created_at: now,
        last_activity: now,
      });
      loadRegistry().set(anchor, store.sessionRecord);
      debug(`context: new session ${store.uid}`);
    }
    storeAnchor = anchor;
  };

  /** Serve the body untouched and (when a store exists) log the turn. */
  const passthrough = (
    body: Buffer,
    requestId: string,
    reason: string,
  ): OptimizedRequest => {
    const agentTokens = 0;
    if (store) {
      const bodyStr = body.toString("utf8");
      store.logTurn(store.turnNumber + 1, {
        request_id: requestId,
        mode: "passthrough",
        reason,
        agent_tokens: agentTokens,
        wire_tokens: agentTokens,
        agent_body_sha: sha256(bodyStr),
        wire_body_sha: sha256(bodyStr),
        cache_stable: null,
        compartments: [],
      });
    }
    return {
      body,
      inputTokensBefore: agentTokens,
      inputTokensAfter: agentTokens,
      frozenInputTokens: 0,
      appliedStages: [],
      changed: false,
    };
  };

  const optimizer: ContextOptimizer = {
    name: "router-context",

    async optimize(body: Buffer): Promise<OptimizedRequest> {
      const requestId = newRequestId();

      // (1) Parse — fail-open on anything unparseable or non-OpenAI-shaped.
      let json: unknown;
      try {
        json = JSON.parse(body.toString("utf8"));
      } catch {
        return passthrough(body, requestId, "unparseable");
      }
      const chat = parseChatBody(json);
      if (!chat || !chat.messages) {
        return passthrough(body, requestId, "unparseable");
      }
      const messages: unknown[] = chat.messages;

      // (2) Magic-context: pass through completely untouched (#3771).
      // The transcript is not appended and no turn is logged; the only
      // write is the sticky mc_active flag so the pass-through survives
      // proxy restarts.
      if (mcDetected || detectMagicContext(chat)) {
        if (!mcDetected && store) {
          store.markMcActive();
          debug("context: magic-context detected — session passes through forever");
        }
        mcDetected = true;
        return passthrough(body, requestId, "mc-detected");
      }

      if (closed) {
        return passthrough(body, requestId, "closed");
      }

      // Fail-open wrapper (spec §3 step 4): the shadow store is the
      // router's private concern — a corrupted or failing store must
      // never block the wire. The store may itself be the broken part,
      // so the recovery log is best-effort.
      try {
        // (3) Anchor + store (resume by anchor or create fresh).
        const anchor = anchorHash(messages);
        ensureStore(chat, anchor);
        if (!store) {
          return passthrough(body, requestId, "mc-detected");
        }

        // (4) Classify. Resume-by-anchor was handled above, so a
        // new-session outcome here only fires on an anchor change that
        // ensureStore already opened a fresh store for — the modes that
        // reach the store update are always one of the three align modes.
        const outcome = classifyRequest(
          chat,
          { anchorHash: anchor, rawMessages: [...store.rawMessages] },
          loadRegistry(),
        );

        // (5) Store update — new material is appended verbatim; on
        // mutated-resync the incoming list is the new truth, so the store
        // rolls back to the surviving prefix first (dropped raw and
        // compartments are archived, never deleted #3772/#3804).
        switch (outcome.mode) {
          case "prefix-extend":
          case "new-session": {
            const from = outcome.mode === "prefix-extend" ? outcome.appendFrom : 0;
            for (const message of messages.slice(from)) {
              store.pushMessage(message, messageHash(message), messageApproxTokens(message));
            }
            break;
          }
          case "host-compacted": {
            for (const message of messages.slice(outcome.retainedIncoming[1])) {
              store.pushMessage(message, messageHash(message), messageApproxTokens(message));
            }
            break;
          }
          case "mutated-resync": {
            store.truncateTo(outcome.prefixLen);
            store.truncateCompartmentsTo(outcome.prefixLen);
            for (const message of messages.slice(outcome.prefixLen)) {
              store.pushMessage(message, messageHash(message), messageApproxTokens(message));
            }
            break;
          }
        }

        // (6) Splice — everything served comes from our stored copies; new
        // material was already appended, so newMessages is empty.
        const turn = store.turnNumber + 1;
        const orderedCompartments = [...store.frozenCompartments].sort(
          (a, b) => a.start_seq - b.start_seq,
        );
        const { wireMessages, served } = spliceWireBody({
          stored: [...store.rawMessages],
          compartments: orderedCompartments,
          currentTurn: turn,
          newMessages: [],
        });

        // Byte-stability (#3770/#3764): when nothing is spliced and the host
        // did not compact, the agent's exact bytes are the most stable wire
        // body. Re-serialization happens only when the wire content
        // genuinely changes (a compartment is served, or the host's summary
        // must be dropped).
        const rebuild =
          served.length > 0 || outcome.mode === "host-compacted";

        const agentTokens = incomingTokenProfile(chat).messageTokens;
        const agentBodyStr = body.toString("utf8");
        let wireBodyStr = agentBodyStr;
        let wireTokens = agentTokens;
        let frozenTokens = 0;
        if (rebuild) {
          wireBodyStr = JSON.stringify({ ...chat, messages: wireMessages });
          wireTokens = 0;
          for (const message of wireMessages) {
            wireTokens += messageApproxTokens(message);
          }
          if (served.length > 0) {
            frozenTokens = messageApproxTokens(
              historyBlockMessage(orderedCompartments, turn).message,
            );
          }
        }
        const wireBody = rebuild
          ? Buffer.from(wireBodyStr, "utf8")
          : body;

        // Cache stability is checked per message (see lastServedMessages):
        // the provider prompt cache keys on the message sequence, not the
        // JSON envelope, so an appended turn — which keeps every earlier
        // served message byte-identical — is stable. Only a new
        // compartment batch or a tier switch changes an already-served
        // message and busts (#3789).
        const servedCanonical = wireMessages.map((m) => JSON.stringify(m));
        const cacheStable =
          lastServedMessages === null ||
          (lastServedMessages.length <= servedCanonical.length &&
            lastServedMessages.every((s, i) => s === servedCanonical[i]));
        const cacheBusted = lastServedMessages !== null && !cacheStable;

        // Turn log + ledger.
        store.logTurn(turn, {
          request_id: requestId,
          mode: outcome.mode,
          agent_tokens: agentTokens,
          wire_tokens: wireTokens,
          agent_body_sha: sha256(agentBodyStr),
          wire_body_sha: sha256(wireBodyStr),
          cache_stable: cacheStable,
          compartments: served,
        });
        bumpStats(configHome, {
          turns: 1,
          agent_tokens: agentTokens,
          wire_tokens: wireTokens,
          tokens_saved: Math.max(0, agentTokens - wireTokens),
          ...(cacheBusted ? { cache_busts: 1 } : {}),
          ...(cacheStable ? { cache_stable_turns: 1 } : {}),
        });
        lastServedMessages = servedCanonical;

        // (7) Fire the historian — opportunistic, never blocking (#3765).
        // runHistorian self-guards (busy / no-slice / below-threshold) and
        // never throws; the caller persists its validated result.
        const activeStore = store;
        void runHistorian(
          activeStore,
          historianTarget,
          { recencyTokens, compactThreshold, maxBatchTokens },
          apiBase,
          getAccessToken,
          debug,
        )
          .then((runOutcome) => {
            if (closed) return;
            if (!runOutcome.ran || !runOutcome.result) {
              if (
                runOutcome.reason &&
                runOutcome.reason !== "no-slice" &&
                runOutcome.reason !== "below-threshold" &&
                runOutcome.reason !== "busy"
              ) {
                debug(`context: historian ended early: ${runOutcome.reason}`);
              }
              return;
            }
            const { compartments, inTokens, outTokens } = runOutcome.result;
            const n = compartments.length;
            const inShare = Math.floor(inTokens / Math.max(1, n));
            const outShare = Math.floor(outTokens / Math.max(1, n));
            for (let i = 0; i < n; i += 1) {
              const base = compartments[i];
              const created: Compartment = {
                ...base,
                uid: newRequestId(),
                created_at: new Date().toISOString(),
                created_turn: activeStore.turnNumber,
                // Split the run's spend across its compartments; the
                // remainder rides on the last so the totals add up.
                historian_in_tokens: i < n - 1 ? inShare : inTokens - inShare * (n - 1),
                historian_out_tokens: i < n - 1 ? outShare : outTokens - outShare * (n - 1),
              };
              activeStore.addCompartment(created);
            }
            bumpStats(configHome, {
              historian_calls: 1,
              historian_in_tokens: inTokens,
              historian_out_tokens: outTokens,
            });
            debug(
              `context: historian froze ${n} compartment(s) ` +
                `[${compartments[0].start_seq}-${
                  compartments[n - 1].end_seq
                }]`,
            );
          })
          .catch((err) => {
            debug(`context: historian persist failed: ${(err as Error).message}`);
          });

        return {
          body: wireBody,
          inputTokensBefore: agentTokens,
          inputTokensAfter: wireTokens,
          frozenInputTokens: frozenTokens,
          appliedStages: rebuild ? ["router-context"] : [],
          changed: rebuild,
        };
      } catch (err) {
        debug(
          `context: store/splice error — passing through: ${(err as Error).message}`,
        );
        try {
          return passthrough(body, requestId, "store-error");
        } catch {
          return {
            body,
            inputTokensBefore: 0,
            inputTokensAfter: 0,
            frozenInputTokens: 0,
            appliedStages: [],
            changed: false,
          };
        }
      }
    },

    close() {
      closed = true;
      store = null;
      storeAnchor = null;
      lastServedMessages = null;
      debug("context: optimizer closed");
    },
  };

  return optimizer;
}

/** Convenience re-exports for the CLI (`xrouter context ...`, #3786). */
export { SessionStore } from "./store.js";
export {
  contextRoot,
  findSession,
  purgeSession,
  readIndex,
  readStats,
} from "./store.js";
export type { PurgeResult } from "./store.js";
export type {
  Compartment,
  CompartmentTier,
  ContextOptimizerOptions,
  ContextStats,
  HistorianTarget,
  SessionRecord,
  TurnRecord,
} from "./types.js";
