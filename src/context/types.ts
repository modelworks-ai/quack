/**
 * Types for the router context optimizer.
 *
 * The optimizer keeps a raw shadow transcript of every agent request and
 * serves spliced wire bodies: frozen historian compartments plus verbatim
 * uncompacted messages plus the new tail. Raw transcripts are retained
 * locally forever; `xrouter context purge` is the only deletion path.
 *
 * @module
 */

/** Paraphrase tiers stored per compartment (P1 = full detail, P4 = distilled). */
export type CompartmentTier = "p1" | "p2" | "p3" | "p4";

/** Alignment outcome for one request body against the stored transcript. */
export type AlignMode =
  | "prefix-extend"
  | "host-compacted"
  | "mutated-resync"
  | "new-session";

/** One verbatim message from the agent, as part of the raw shadow transcript. */
export interface StoredMessage {
  /** 1-based ordinal within the session (never reused). */
  seq: number;
  /** Wire role: `system` | `user` | `assistant` | `tool`. */
  role: string;
  /** sha-256 of the canonical JSON of the whole message object. */
  content_hash: string;
  /** The verbatim message object exactly as the agent sent it. */
  content: unknown;
  /** Cheap approximate token count (JSON chars / 4). */
  approx_tokens: number;
}

/** A frozen, immutable compact of one ordinal range. Never re-optimized. */
export interface Compartment {
  uid: string;
  start_seq: number;
  end_seq: number;
  /** Short label for the episode (e.g. "debug router failover"). */
  episode_type: string;
  /** 0–99. Importance is a decay rate, not a category (≥85 pins P1). */
  importance: number;
  /** All four tiers, generated once at creation time. Aging is a lookup. */
  tiers: Record<CompartmentTier, string>;
  created_at: string;
  /** Turn number at creation — tier aging is (currentTurn - created_turn). */
  created_turn: number;
  /** Historian spend accounting. */
  historian_in_tokens: number;
  historian_out_tokens: number;
  /**
   * Sum of approx_tokens over the compartment's [start_seq, end_seq]
   * raw-message range — the "before" side of the compression ratio.
   * Absent on older compartments (records are null-tolerant).
   */
  source_tokens?: number;
  /**
   * approx_tokens of each generated tier — the "after" side of the
   * compression ratio. Absent on older compartments.
   */
  tier_tokens?: Partial<Record<CompartmentTier, number>>;
  /** Turn number the compaction trigger fired on (ops health). */
  triggered_at_turn?: number;
  /** When the compartment landed in the store (ops health). */
  landed_at?: string;
  /** The historian run's circuit-run uid, when the adaptor sent one. */
  historian_run_uid?: string;
}

/** Per-request bookkeeping, appended to the session's `turns.jsonl`. */
export interface TurnRecord {
  turn: number;
  request_id: string;
  mode: AlignMode | "passthrough";
  reason?: string;
  agent_tokens: number;
  wire_tokens: number;
  /** sha-256 of the body the agent sent. */
  agent_body_sha: string;
  /** sha-256 of the body served to the provider. */
  wire_body_sha: string;
  /** Whether the previous served body is a byte prefix of this one. `null` on passthrough. */
  cache_stable: boolean | null;
  /** Which compartments served which ranges at which tier this turn. */
  compartments: Array<{
    uid: string;
    tier: CompartmentTier;
    range: [number, number];
  }>;
  at: string;
}

/** `context/index.json` entry (the session registry). */
export interface SessionRecord {
  session_uid: string;
  /** sha-256 of system + first user message (excludes tool definitions). */
  anchor_hash: string;
  model_id: string | null;
  created_at: string;
  last_activity: string;
  message_count: number;
  /** Highest seq covered by a compartment (raw is kept regardless). */
  compacted_upto: number;
  /** True once magic-context is detected — the session passes through forever. */
  mc_active: boolean;
}

/** `context/stats.json` — global cumulative ledger. Survives purge. */
export interface ContextStats {
  turns: number;
  agent_tokens: number;
  wire_tokens: number;
  tokens_saved: number;
  cache_busts: number;
  cache_stable_turns: number;
  historian_calls: number;
  historian_in_tokens: number;
  historian_out_tokens: number;
  sessions_purged: number;
  updated_at: string;
  /** Ops health: historian runs that failed outright. */
  historian_failures: number;
  /** Ops health: compaction triggers dropped by the busy guard. */
  triggers_dropped: number;
  /** Compaction efficiency: raw tokens frozen into compartments. */
  compacted_source_tokens: number;
  /** Compaction efficiency: tokens across all generated tiers. */
  compacted_tier_tokens: number;
}

/** The circuit the historian's own model calls route to. */
export interface HistorianTarget {
  circuit_uid: string;
  version_uid: string;
  adaptor_uid: string;
  model_id: string;
}

/** Options for {@link createContextOptimizer}. */
export interface ContextOptimizerOptions {
  /** The xrouter config home (the store lives in `context/` inside it). */
  configHome: string;
  /** ModelWorks API base, e.g. `https://modelworks.ai`. */
  apiBase: string;
  /** Returns the current access token (historian calls are authenticated). */
  getAccessToken: () => string;
  /** Circuit the historian's model calls route to. */
  historianTarget: HistorianTarget;
  /** Last-N-tokens always served verbatim. Default 24,000. */
  recencyTokens?: number;
  /** Uncompacted stable tokens beyond the window needed to trigger a run. Default 16,000. */
  compactThreshold?: number;
  /** Approx-token cap per historian slice. Default 80,000. */
  maxBatchTokens?: number;
  onDebug?: (line: string) => void;
}

/** A validated batch of compartments from one historian run. */
export interface HistorianResult {
  compartments: Array<
    Omit<
      Compartment,
      "uid" | "created_at" | "created_turn" | "historian_in_tokens" | "historian_out_tokens"
    >
  >;
  /** First ordinal the historian did NOT cover (undefined = covered to the end). */
  unprocessedFrom?: number;
  inTokens: number;
  outTokens: number;
  /** The historian run's circuit-run uid, when the adaptor sent one. */
  runUid?: string;
}

/**
 * One upstream timing record — the append-only `upstream.jsonl` sidecar,
 * joined to turns.jsonl by request_id. Timing only exists after the
 * response streams, so it cannot ride on the turn record (which is
 * written during optimize()); a sidecar keeps both files append-only.
 */
export interface UpstreamRecord {
  request_id: string;
  at: string;
  /** Wall-clock ms from request start to the first forwarded byte. */
  ttfb_ms: number | null;
  /** Wall-clock ms from request start to the response stream end. */
  total_ms: number;
  /** `x-circuit-run-uid` response header, when the adaptor sent one. */
  circuit_run_uid: string | null;
  /** HTTP status the upstream returned. */
  status: number;
}
