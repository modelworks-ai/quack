/**
 * Metadata and validation for the user-facing `config.json` keys.
 *
 * Drives the `xrouter config` group (list/get/set/unset) and the
 * read-path hardening in `project.ts` — every key has one schema here,
 * so the CLI surface and the file format cannot drift apart.
 *
 * Keys that need external state to validate (`default_agent` against
 * the agent registry, `default_circuit` against the catalog) are
 * validated in `bin.ts` where that state is available; everything
 * schema-local lives here.
 *
 * @module
 */

import { suggestCommand } from "./ui/suggest.js";
import type { XrouterConfig } from "./types.js";

/** Valid `routing_strategy` values. */
export const ROUTING_STRATEGIES: readonly string[] = [
  "balanced",
  "cheapest",
  "fastest",
  "reliable",
  "weighted",
  "random",
  "round-robin",
];

/** Valid `input_optimizer` values. */
export const INPUT_OPTIMIZERS: readonly string[] = ["none", "llmtrim"];

/** Valid `context_optimizer` values. */
export const CONTEXT_OPTIMIZERS: readonly string[] = ["none", "router"];

/** Integer config keys: `config set` and normalize both require a number. */
export const INTEGER_CONFIG_KEYS: readonly string[] = [
  "context_recency_tokens",
  "context_compact_threshold",
];

/** Boolean config keys: `config set` accepts only `true`/`false`. */
export const BOOLEAN_CONFIG_KEYS: readonly string[] = ["zdr_only"];

/** Default `context_recency_tokens` (tokens always served verbatim). */
export const DEFAULT_CONTEXT_RECENCY_TOKENS = 24000;

/** Default `context_compact_threshold` (historian trigger point). */
export const DEFAULT_CONTEXT_COMPACT_THRESHOLD = 16000;

/** Validate a positive-integer config value. `null` = ok, else error text. */
export function validatePositiveInteger(
  value: string,
  key: string,
): string | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    return `'${value}' is not a valid ${key} value (positive integer required).`;
  }
  return null;
}

/** Describes one `config.json` key. */
export interface ConfigKeyInfo {
  /** `true` when `config set` refuses the key (schema-managed). */
  readonly?: boolean;
  /** Effective value when the key is absent from the file. */
  default?: string;
  /** One-line description shown by `xrouter config list --help`. */
  description: string;
}

/** Schema for every user-facing key, in display order. */
export const CONFIG_KEYS: Record<string, ConfigKeyInfo> = {
  version: {
    readonly: true,
    description: "Config schema version (managed by xrouter)",
  },
  default_agent: {
    description: "Agent launched by bare `xrouter`",
  },
  default_circuit: {
    description: "Default model circuit UID (unset = Auto Route)",
  },
  routing_strategy: {
    default: "fastest",
    description: "How circuits are picked: " + ROUTING_STRATEGIES.join(", "),
  },
  zdr_only: {
    default: "false",
    description: "Only route to zero-data-retention circuits (true/false)",
  },
  input_optimizer: {
    default: "none",
    description: "Prompt trimming before send: " + INPUT_OPTIMIZERS.join(", "),
  },
  context_optimizer: {
    default: "none",
    description:
      "Shadow-transcript context optimizer (frozen compaction): " +
      CONTEXT_OPTIMIZERS.join(", "),
  },
  historian_model: {
    description:
      "Circuit UID the context optimizer's historian calls route to",
  },
  context_recency_tokens: {
    default: String(DEFAULT_CONTEXT_RECENCY_TOKENS),
    description: "Tokens always served verbatim by the context optimizer",
  },
  context_compact_threshold: {
    default: String(DEFAULT_CONTEXT_COMPACT_THRESHOLD),
    description: "Uncompacted-token threshold that triggers a historian run",
  },
};

/** All key names, in display order (candidate list for did-you-mean). */
export const CONFIG_KEY_NAMES: readonly string[] = Object.keys(CONFIG_KEYS);

/**
 * Error text for an unknown key, with a did-you-mean suggestion when
 * something is close (`routing_stratgy` → `routing_strategy`).
 */
export function unknownKeyError(key: string): string {
  const suggestion = suggestCommand(key, CONFIG_KEY_NAMES);
  const lines = [`Unknown config key '${key}'.`];
  if (suggestion) lines.push(`Did you mean '${suggestion}'?`);
  lines.push("Run `xrouter config list` to see the available keys.");
  return lines.join(" ");
}

/**
 * Parse a boolean config value (`true`/`false`, case-insensitive) to its
 * canonical form. Input is expected to be pre-validated.
 */
export function parseBoolean(value: string): boolean {
  return value.toLowerCase() === "true";
}

/**
 * Validate an enum-style value. Returns `null` when valid, else an
 * actionable multi-line error (valid values + did-you-mean).
 */
export function validateEnum(
  value: string,
  allowed: readonly string[],
  kind: string,
): string | null {
  if (allowed.includes(value)) return null;
  const suggestion = suggestCommand(value, allowed);
  const lines = [`'${value}' is not a valid ${kind}.`];
  if (suggestion) lines.push(`Did you mean '${suggestion}'?`);
  lines.push(`Valid values: ${allowed.join(", ")}.`);
  return lines.join(" ");
}

/**
 * Validate a key/value pair for `config set`, covering the keys whose
 * valid values are schema-local. `default_agent` and `default_circuit`
 * are validated in `bin.ts` against live agent/catalog state; here they
 * are accepted as structurally valid keys. Returns `null` when the
 * write may proceed, else the error text.
 */
export function validateConfigValue(key: string, value: string): string | null {
  if (!(key in CONFIG_KEYS)) return unknownKeyError(key);
  if (CONFIG_KEYS[key].readonly) {
    return `'${key}' is read-only (managed by xrouter).`;
  }
  if (key === "routing_strategy") {
    return validateEnum(value, ROUTING_STRATEGIES, "routing strategy");
  }
  if (key === "input_optimizer") {
    return validateEnum(value, INPUT_OPTIMIZERS, "input optimizer");
  }
  if (key === "context_optimizer") {
    return validateEnum(value, CONTEXT_OPTIMIZERS, "context optimizer");
  }
  if (INTEGER_CONFIG_KEYS.includes(key)) {
    return validatePositiveInteger(value, key);
  }
  if (BOOLEAN_CONFIG_KEYS.includes(key)) {
    if (!["true", "false"].includes(value.toLowerCase())) {
      return `'${value}' is not a valid ${key} value (true or false).`;
    }
  }
  return null;
}

/** Result of read-path normalization. */
export interface NormalizedConfig {
  /** The config with unknown keys dropped and known keys type-checked. */
  config: XrouterConfig;
  /** One warning line per dropped unknown key. */
  warnings: string[];
}

/**
 * Normalize a freshly parsed `config.json`: validate the schema-local
 * keys and drop anything unknown. Throws an `Error` with an actionable
 * message (valid values, did-you-mean) when a known key holds an
 * invalid value; unknown keys are only warned about, never fatal —
 * a newer CLI writing an extra key must not lock an older CLI out.
 */
export function normalizeConfig(raw: XrouterConfig): NormalizedConfig {
  const warnings: string[] = [];
  const config = { version: raw.version ?? 1 } as XrouterConfig;

  for (const [key, value] of Object.entries(raw)) {
    if (!CONFIG_KEY_NAMES.includes(key)) {
      warnings.push(unknownKeyError(key));
      continue;
    }
    (config as unknown as Record<string, unknown>)[key] = value;
  }

  const strategy = config.routing_strategy as string | undefined;
  if (strategy !== undefined) {
    const err = validateEnum(strategy, ROUTING_STRATEGIES, "routing strategy");
    if (err) throw new Error(`${err} (in config.json)`);
  }
  const optimizer = config.input_optimizer as string | undefined;
  if (optimizer !== undefined) {
    const err = validateEnum(optimizer, INPUT_OPTIMIZERS, "input optimizer");
    if (err) throw new Error(`${err} (in config.json)`);
  }
  const contextOptimizer = config.context_optimizer as string | undefined;
  if (contextOptimizer !== undefined) {
    const err = validateEnum(
      contextOptimizer,
      CONTEXT_OPTIMIZERS,
      "context optimizer",
    );
    if (err) throw new Error(`${err} (in config.json)`);
  }
  for (const key of INTEGER_CONFIG_KEYS) {
    const raw = (config as unknown as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    const err =
      typeof raw === "number"
        ? validatePositiveInteger(String(raw), key)
        : `'${String(raw)}' is not a valid ${key} value (positive integer required).`;
    if (err) throw new Error(`${err} (in config.json)`);
  }
  for (const key of BOOLEAN_CONFIG_KEYS) {
    const raw = (config as unknown as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    // Hand-edited files may hold "true"/"false" strings — canonicalize
    // them to booleans rather than rejecting the file.
    if (raw === "true" || raw === "false") {
      (config as unknown as Record<string, unknown>)[key] = parseBoolean(raw);
      continue;
    }
    if (typeof raw !== "boolean") {
      throw new Error(
        `'${String(raw)}' is not a valid ${key} value (true or false). (in config.json)`,
      );
    }
  }

  return { config, warnings };
}
