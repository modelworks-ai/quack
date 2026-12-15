/**
 * Optional request-body optimizers.
 *
 * `llmtrim` runs inside xrouter via its WebAssembly build. The wasm binary is
 * copied next to the compiled optimizer by `scripts/copy-optimizer-assets.mjs`.
 *
 * The optimizer is deliberately fail-open: any error leaves the original
 * request untouched. We use llmtrim's `safe` preset because `input_optimizer`
 * is input-only; `auto`/`agent` also rewrite the system prompt to shape model
 * output, which is a separate concern.
 *
 * @module
 */

import fs from "node:fs";

import * as llmtrimGlue from "@llmtrim/js/llmtrim_wasm_bg.js";

import type {
  InputOptimizerName,
  OptimizedRequest,
  RequestOptimizer,
} from "./types.js";

/** llmtrim preset: lossless input transforms only, no output shaping. */
const LLMTRIM_PRESET = "safe";

let wasmReady: Promise<void> | null = null;

/** Locate the copied WASM asset in both tsc and bundled layouts. */
function wasmCandidates(): URL[] {
  return [
    // tsc/tests: dist[-test]/optimizer/llmtrim.js
    new URL("./llmtrim_wasm_bg.wasm", import.meta.url),
    // bundled: dist/bin.js
    new URL("./optimizer/llmtrim_wasm_bg.wasm", import.meta.url),
  ];
}

async function loadLlmtrim(): Promise<void> {
  if (wasmReady) return wasmReady;

  wasmReady = (async () => {
    let bytes: Buffer | null = null;
    let lastError: unknown = null;
    for (const candidate of wasmCandidates()) {
      try {
        bytes = await fs.promises.readFile(candidate);
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!bytes) {
      throw new Error(
        `llmtrim wasm asset not found (optimizer install may be incomplete): ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`,
      );
    }

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const module = await WebAssembly.compile(copy);
    const imports = {
      "./llmtrim_wasm_bg.js":
        llmtrimGlue as unknown as WebAssembly.ModuleImports,
    };
    const instance = await WebAssembly.instantiate(module, imports);
    llmtrimGlue.__wbg_set_wasm(instance.exports);
  })().catch((err) => {
    wasmReady = null;
    throw err;
  });

  return wasmReady;
}

async function optimizeWithLlmtrim(body: Buffer): Promise<OptimizedRequest> {
  await loadLlmtrim();

  const input = body.toString("utf8");
  const result = llmtrimGlue.compress(input, "openai", LLMTRIM_PRESET);
  const appliedStages = result.stages
    .filter((stage) => stage.applied)
    .map((stage) => stage.name);

  // `safe` must not shape output. If that ever changes, preserve the
  // input-only contract by ignoring the transformed body.
  if (
    result.output_shaped ||
    result.input_tokens_after >= result.input_tokens_before
  ) {
    return {
      body,
      inputTokensBefore: result.input_tokens_before,
      inputTokensAfter: result.input_tokens_after,
      frozenInputTokens: result.frozen_input_tokens,
      appliedStages,
      changed: false,
    };
  }

  return {
    body: Buffer.from(result.request_json, "utf8"),
    inputTokensBefore: result.input_tokens_before,
    inputTokensAfter: result.input_tokens_after,
    frozenInputTokens: result.frozen_input_tokens,
    appliedStages,
    changed: true,
  };
}

/**
 * Build the configured optimizer. `undefined` or `"none"` returns `null`.
 *
 * Unknown values throw so a typo in `~/.config/xrouter/config.json` is visible instead of
 * silently disabling optimization.
 */
export function createInputOptimizer(
  name: InputOptimizerName | undefined,
): RequestOptimizer | null {
  switch (name ?? "none") {
    case "none":
      return null;
    case "llmtrim":
      return {
        name: "llmtrim",
        optimize: optimizeWithLlmtrim,
      };
    default:
      throw new Error(
        `Unknown input_optimizer "${String(name)}". Supported: none, llmtrim.`,
      );
  }
}