/** Types for the JS glue shipped by @llmtrim/js. */
declare module "@llmtrim/js/llmtrim_wasm_bg.js" {
  export interface LlmtrimCompressOutput {
    request_json: string;
    provider: string;
    model: string | undefined;
    tokenizer_label: string;
    tokenizer_exact: boolean;
    input_tokens_before: number;
    input_tokens_after: number;
    frozen_input_tokens: number;
    output_shaped: boolean;
    stages: Array<{
      name: string;
      applied: boolean;
      tokens_before: number;
      tokens_after: number;
      note: string | undefined;
    }>;
  }

  export function compress(
    input: string,
    provider?: string | null,
    preset?: string | null,
  ): LlmtrimCompressOutput;

  /** wasm-bindgen entry point that receives the instantiated exports. */
  export function __wbg_set_wasm(exports: unknown): void;
}