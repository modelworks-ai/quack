/**
 * Shared types for @modelworks/xrouter.
 *
 * @module
 */

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** Stored OAuth credentials for the authenticated user (`~/.config/xrouter/credentials.json`). */
export interface Credentials {
  access_token: string;
  refresh_token: string;
  /** Unix timestamp (seconds) when the access token expires. */
  expires_at: number;
  token_type: string;
  user_uid: string;
  /** Base URL of the ModelWorks API, e.g. `https://modelworks.ai`. */
  api_base: string;
}

/** Dynamic Client Registration record (`~/.config/xrouter/client.json`). */
export interface ClientRegistration {
  client_id: string;
}

// ---------------------------------------------------------------------------
// Manifest (bundled catalog)
// ---------------------------------------------------------------------------

export type RoutingStrategy =
  | "balanced"
  | "cheapest"
  | "fastest"
  | "reliable"
  | "weighted"
  | "random"
  | "round-robin";

/** Optional request-body optimization before forwarding to a circuit. */
export type InputOptimizerName = "none" | "llmtrim";

/** Router context optimizer modes (`none` keeps `input_optimizer` semantics). */
export type ContextOptimizerName = "none" | "router";

/** Model metadata that belongs to a family rather than a single circuit. */
export interface ModelMeta {
  context?: number;
  input?: number;
  output?: number;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  modalities?: {
    input?: string[];
    output?: string[];
  };
}

/** One circuit entry in the bundled manifest. */
export interface ManifestCircuit {
  circuit_uid: string;
  /** Relative routing weight for `weighted`/`random` strategies. Default 1. */
  weight?: number;
  /** Set false to keep the circuit in the catalog but exclude it from routing. */
  enabled?: boolean;
}

/** A family of circuits that serve the same underlying model. */
export interface ManifestFamily {
  id: string;
  name: string;
  vendor?: string;
  description?: string;
  /** Use this family when no project default circuit is set. */
  default?: boolean;
  strategy?: RoutingStrategy;
  meta?: ModelMeta;
  circuit_versions: ManifestCircuit[];
}

/** The bundled manifest (`src/manifest.json`). */
export interface Manifest {
  version: number;
  families: ManifestFamily[];
}

// ---------------------------------------------------------------------------
// Resolved catalog
// ---------------------------------------------------------------------------

export interface CircuitPricingInfo {
  /** Credits per input token. */
  input_per_token: number;
  /** Credits per output token. */
  output_per_token: number;
  /** Credits per cached input token, when available. */
  cache_read_per_token: number | null;
}

export interface CircuitStatsInfo {
  runs: number;
  errors: number;
  avg_response_time_ms: number | null;
  avg_tokens_per_sec: number | null;
  error_rate: number | null;
  availability_3d: number | null;
  availability_status: string | null;
  avg_spend_per_run: number | null;
}

export interface CatalogCircuit {
  circuit_uid: string;
  version_uid: string;
  /** State of the primary version (e.g. `RUNNING`, `STAGING`). */
  version_state: string;
  adaptor_uid: string | null;
  /** Whether the circuit/provider retains no request data. */
  zero_data_retention: boolean;
  /** Circuit name on ModelWorks (the `repo_name`). */
  name: string;
  /** Owner username on ModelWorks (the `repo_handle`). */
  owner_username: string;
  description: string;
  family_id: string;
  /** `<family-id>/<owner_username>/<name>`. */
  model_id: string;
  weight: number;
  enabled: boolean;
  pricing: CircuitPricingInfo | null;
  stats: CircuitStatsInfo | null;
  available: boolean;
  error?: string;
}

export interface CatalogFamily {
  id: string;
  name: string;
  vendor?: string;
  description?: string;
  default?: boolean;
  strategy?: RoutingStrategy;
  meta?: ModelMeta;
  circuits: CatalogCircuit[];
}

export interface Catalog {
  version: number;
  /** Fingerprint of the manifest this catalog was resolved from. */
  manifest_hash: string;
  api_base: string;
  generated_at: string;
  expires_at: string;
  families: CatalogFamily[];
}

// ---------------------------------------------------------------------------
// Project files
// ---------------------------------------------------------------------------

/** `~/.config/xrouter/config.json` — global config, shared across directories. */
export interface XrouterConfig {
  version: number;
  /** Agent to launch for bare `xrouter`. Defaults to `opencode`. */
  default_agent?: string;
  /** Circuit UID to use as the default model. Tracks its primary version. */
  default_circuit?: string;
  /**
   * Routing strategy for family Auto Route models.
   * Defaults to `fastest`.
   */
  routing_strategy?: RoutingStrategy;
  /**
   * Only route to zero-data-retention circuits. Auto-route families
   * drop their retaining circuits; a pinned non-ZDR circuit yields no
   * targets. Defaults to `false`.
   */
  zdr_only?: boolean;
  /**
   * Optimize request bodies before they are sent to the selected circuit.
   * Defaults to `none` (disabled).
   */
  input_optimizer?: InputOptimizerName;
  /**
   * Router context optimizer: keeps a shadow transcript in the xrouter
   * config home and splices frozen compact segments back verbatim.
   * Defaults to `none` (off). When `router`, applies only to OpenAI-shaped
   * chat bodies; `input_optimizer` is then ignored for those requests.
   */
  context_optimizer?: ContextOptimizerName;
  /**
   * Circuit UID (or ModelWorks model key) the historian's compaction
   * calls route to. Required when `context_optimizer` is `router`.
   */
  historian_model?: string;
  /** Tokens always served verbatim by the context optimizer. Default 24000. */
  context_recency_tokens?: number;
  /** Uncompacted-token threshold that triggers a historian run. Default 16000. */
  context_compact_threshold?: number;
}

/** `~/.config/xrouter/state.json` — per-user state (e.g. last agent used). */
export interface XrouterState {
  /** Last agent successfully launched by bare `xrouter`. */
  last_agent?: string;
  /**
   * True once the user has completed the agent step of onboarding (or
   * `agent set`). Without it a fresh config (default_agent already
   * "opencode") would make the wizard's agent step a silent no-op.
   */
  onboarded_agent?: boolean;
  /**
   * True once the user has completed the model step of onboarding (or
   * `models set`). Distinguishes "picked Auto Route" (no default_circuit)
   * from "never asked", so re-login doesn't re-prompt.
   */
  onboarded_model?: boolean;
  /**
   * Startup update-check cache: the latest release version seen and
   * when it was last checked (at most once per 24h).
   */
  update_check?: {
    last_check_ms: number;
    latest_version: string;
  };
}

// ---------------------------------------------------------------------------
// Run history
// ---------------------------------------------------------------------------

/** A circuit run record stored at `~/.config/xrouter/runs/cr-xxx.json`. */
export interface RunRecord {
  run_uid: string;
  circuit_uid: string;
  circuit_name: string;
  owner_username: string;
  caller_username: string;
  version_uid: string;
  status: string;
  created_at: string;
  completed_at: string;
  duration_ms: number | null;
  cost_credits: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
}

/** Minimal circuit metadata needed to write a run record. */
export interface RunCircuitInfo {
  circuit_name: string;
  owner_username: string;
}

// ---------------------------------------------------------------------------
// Proxy / routing
// ---------------------------------------------------------------------------

export interface ProxyRouteTarget {
  circuit_uid: string;
  version_uid: string;
  adaptor_uid: string;
  model_id: string;
}

export interface ProxyRoutePlan {
  /** The model key requested by OpenCode. */
  model: string;
  /** Ordered candidates. The proxy tries these in order before streaming. */
  targets: ProxyRouteTarget[];
}

/** Resolves an OpenCode model key into upstream circuit adaptor targets. */
export interface ProxyRouter {
  resolve(model: string): Promise<ProxyRoutePlan | null>;
  /** Report an upstream outcome so the router can bench failing circuits. */
  report?(circuitUid: string, ok: boolean): void;
}

export interface ProxyHandle {
  port: number;
  close: () => void;
}

/** Result of running an optimizer over one request body. */
export interface OptimizedRequest {
  /** Body to forward upstream (the original when nothing changed). */
  body: Buffer;
  inputTokensBefore: number;
  inputTokensAfter: number;
  frozenInputTokens: number;
  /** Names of llmtrim stages that actually changed the request. */
  appliedStages: string[];
  /** Whether the body differs from the input. */
  changed: boolean;
  /**
   * The optimizer's request id, when it assigned one — the join key
   * between the turn log and the upstream timing sidecar.
   */
  requestId?: string;
}

/** A pluggable request-body optimizer. */
export interface RequestOptimizer {
  name: string;
  optimize(body: Buffer): Promise<OptimizedRequest>;
}

export interface ProxyOptions {
  /** Upstream API base URL, e.g. `https://modelworks.ai`. */
  apiBase: string;
  /** Returns the current access token. */
  getAccessToken: () => string;
  /** Refreshes the access token. Returns `true` on success. */
  refreshToken: () => Promise<boolean>;
  /** Optional model router for `/router/query` requests. */
  router?: ProxyRouter;
  /** Optional request-body optimizer for circuit/adaptor queries. */
  optimizer?: RequestOptimizer | null;
  /**
   * Optional router context optimizer. Takes precedence over `optimizer`
   * for chat bodies: when it applies (changed body or reported stage), the
   * llmtrim optimizer is skipped for that request entirely.
   */
  contextOptimizer?: RequestOptimizer | null;
  onLog?: (method: string, path: string, status: number) => void;
  onDebug?: (entry: string) => void;
  onRunComplete?: (runUid: string) => void;
  /**
   * Upstream accounting for one adaptor query, fired when the response
   * stream ends (or immediately for a bodyless response): latency to
   * first byte, total duration, the run uid, and the optimizer's
   * request id when a context optimizer ran. Not fired for
   * non-adaptor requests.
   */
  onUpstreamComplete?: (info: UpstreamInfo) => void;
}

/** Per-request upstream wire metrics delivered by the proxy. */
export interface UpstreamInfo {
  /** Wall-clock ms from request start to the first forwarded byte. */
  ttfbMs: number | null;
  /** Wall-clock ms from request start to the response stream end. */
  totalMs: number;
  /** `x-circuit-run-uid` response header, when the adaptor sent one. */
  runUid: string | null;
  /** The optimizer's request id, when a context optimizer ran on this body. */
  requestId: string | null;
  /** The HTTP status the upstream returned. */
  status: number;
}

// ---------------------------------------------------------------------------
// OpenCode config
// ---------------------------------------------------------------------------

export interface OpenCodeConfig {
  $schema?: string;
  model?: string;
  mcp?: {
    servers: Record<string, OpenCodeMcpServer>;
  };
  providers?: Record<string, OpenCodeProvider>;
}

export interface OpenCodeMcpServer {
  type: "remote";
  url: string;
  oauth: false;
  protocol: "auto" | "2026-07-28" | "legacy";
  headers?: Record<string, string>;
}

export interface OpenCodeModel {
  name: string;
  family?: string;
  capabilities?: {
    tools?: boolean;
    temperature?: boolean;
    reasoning?: { supported: boolean };
    input?: string[];
    output?: string[];
  };
  cost?: {
    input: number;
    output: number;
    cache?: { read?: number; write?: number };
  };
  limit?: {
    context?: number;
    input?: number;
    output?: number;
  };
}

export interface OpenCodeProvider {
  name: string;
  package: string;
  env?: string[];
  settings: {
    baseURL: string;
    apiKey?: string;
  };
  models: Record<string, OpenCodeModel>;
}