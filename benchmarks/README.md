# benchmarks/ — live regression harness for the context optimizer

`run.mjs` is the A/B/C cost benchmark against the live ModelWorks benchmark
circuit (`deepseek-v4-1-flash-1214`, Inference.net US, zero data retention).
It exists to answer one question after any change to the optimizer
(splice, compartments, historian, store): **does the optimizer still
compact, still save tokens, and still answer as well as raw?**

Run it after every change to `src/context/**` that touches the splice,
tiering, or historian paths.

## Running

```sh
# credentials: .env at the repo root (gitignored) or real env vars —
#   XROUTER_BENCH_API_TOKEN=mw_…        (required)
#   XROUTER_BENCH_OAUTH_TOKEN=…         (optional, overrides credentials.json)
# real env vars and --api-token always win over .env
node benchmarks/run.mjs                    # all profiles (A, B, C)
node benchmarks/run.mjs --only C          # the one compacting profile
node benchmarks/run.mjs --out results.json
# or: npm run bench -- --only C
```

Cost: this hits a paid circuit. A full A/B/C run debits roughly $2–3 of
wallet credits (the verified 2026-12-17 profile-C-only re-run debited
$0.89 across the four query runs plus ~$0.66 for the historian). Use
`--only C` for routine regression checks — C is the only profile that
crosses the 16K compaction trigger, so it is the only one that exercises
compaction.

The SDK the harness exercises is the compiled `dist/` — **rebuild first**
(`npm run build`) after any `src/context/**` edit, or you will benchmark
stale code.

## Regression criteria (profile C, verified 2026-12-17b run)

1. **Compaction integrity** — `compacted profiles: 1/1`: the historian
   completes (finish_reason `stop`, closing `</compartments>` present) and
   the run is accepted. The old `max_tokens: 8000` cap truncated mid-block
   and got the run rejected; the cap is now 16000 (C needed 9190).
2. **Token saving** — optimizer `sentApproxTokens` ≪ raw's (~25.7K vs
   ~81K, ≈ 68% smaller wire body). A and B legitimately serve the raw
   shape (below the 16K trigger) — `raw-shape` note with the reason.
3. **Quality floor** — `scores.optimizer.jaccard` (vs raw) must be ≥
   `scores.baseline.jaccard` (raw vs raw2, the circuit's own
   nondeterminism on identical input). Verified: 0.245 optimizer vs 0.249
   baseline. A drop *below* the baseline means the compacted transcript
   lost something the answer needed.
4. **Honest cost basis** — savings (`llmtrimPct` / `optimizerPct`) are on
   `listCost` (cold-request list price), NOT on `sale_entries` sums.
   `walletDiscountPct` per variant records prompt-cache warmth separately
   — raw-family variants are cache-warm by ordering (~76–81%), the
   optimizer's freshly spliced body is always cache-cold (0) on its
   first request. Do not "fix" a 0% optimizer walletDiscountPct; it is
   expected.
5. **Wallet reconciliation** — the `walletReconciliation` block (needs the
   OAuth token) must hold: sum of per-run debits (`listCost − 0.9 ×
   cached-input cost`) equals the wallet's actual debits for the window.

## Interpreting the variants

| variant   | what it measures                                             |
|-----------|--------------------------------------------------------------|
| raw       | the full transcript, verbatim — the floor                    |
| raw2      | raw repeated: nondeterminism baseline for the quality floor  |
| llmtrim   | the proxy's lossless input trim (no compaction)              |
| optimizer | the real serving path: frozen compartments + verbatim tail   |

Only the optimizer compacts. If `llmtrimPct` is near zero (1.5% verified
on C) that is expected — llmtrim trims input but its longer output eats
the gain; it is not a bug in your change.
