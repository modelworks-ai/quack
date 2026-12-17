#!/usr/bin/env node
/**
 * benchmarks/run.mjs — per-task cost benchmark: raw vs llmtrim vs context-optimizer.
 *
 * For each task profile (A ~8K, B ~30K, C ~80K approximate input tokens) this
 * harness sends the same final question to the ModelWorks benchmark circuit
 * (deepseek-v4-1-flash-1214, Inference.net US datacenter, zero data retention)
 * under three input shapes that mirror what the xrouter proxy actually serves:
 *
 *   raw       — the full transcript, verbatim
 *   llmtrim   — the full transcript passed through the same lossless input
 *               transform the proxy applies (createInputOptimizer("llmtrim")
 *               from the built dist/)
 *   optimizer — the real serving path, not an approximation: a SessionStore
 *               loaded with the transcript, runHistorian() freezing the
 *               compactable head into compartments (persisted exactly the
 *               way src/context/index.ts persists them), then
 *               spliceWireBody() building the wire message list — frozen
 *               compartments as a <session-history> block plus the 24K-token
 *               verbatim recency window.
 *
 * The proxy applies llmtrim OR the context optimizer, never both (they are
 * mutually exclusive per body — see src/proxy.ts), so the variants above are
 * the three shapes a request can actually take.
 *
 * Honesty rules this harness lives by:
 *   - Only task C (~80K) crosses the 16K compaction trigger under the 24K
 *     recency window; for A and B the optimizer degrades to the raw shape and
 *     the results say so (with runHistorian's own reason).
 *   - Cost is measured with ground truth, not estimates: each query response
 *     carries X-Circuit-Run-Uid; the harness then fetches the run detail,
 *     whose billing entries hold the exact billed token counts and cost.
 *   - The historian's own spend (its adaptor query is billed too) cannot be
 *     read from runHistorian's return value; it is captured after the run by
 *     correlating wallet transactions in the run's time window whose
 *     circuit_run_uid is not one of the query runs, then fetching those run
 *     details. This needs the OAuth token (the wallet endpoint 401s the
 *     mw_ API token); without it the historian spend is reported as null.
 *
 * Usage:
 *   node benchmarks/run.mjs [--api-token <mw_…>] [--only A,B] [--out results.json]
 *
 * The API token is accepted from --api-token or $XROUTER_BENCH_API_TOKEN and
 * is never written anywhere. For local convenience a gitignored .env at the
 * repo root is loaded first (see .env.example); real env vars win over it.
 * Rotate the token after the run.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import os from "node:os";
import { buildProfile } from "./tasks.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { only: null, out: null, apiToken: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--api-token") args.apiToken = argv[++i];
    else if (a === "--only") args.only = argv[++i].split(",");
    else if (a === "--out") args.out = argv[++i];
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Constants — mirror the product's serving defaults (see src/context/*.ts).
// ---------------------------------------------------------------------------

const API_BASE = "https://modelworks.ai";
const ADAPTOR_UID = "ca-vx40i9rrtr56kyihawo73s4w";
const ADAPTOR_URL = `${API_BASE}/api/circuit-adaptors/${ADAPTOR_UID}/query`;
const CIRCUIT_UID = "c-m140mjqce4zuseesqaqiopv3";
// Live-verified model id (family/owner/name) — the exact string that
// returned 200 against the adaptor.
const MODEL_ID = "inference-net/modelworks/deepseek-v4-1-flash-1214";
const RUN_DETAIL_URL = (uid) => `${API_BASE}/api/circuit-runs/${uid}`;
const WALLET_URL = `${API_BASE}/api/wallets/transactions`;

// Serving defaults (src/config_keys.ts + the optimizer factory).
const RECENT_TOKENS = 24_000; // verbatim recency window
const COMPACT_THRESHOLD = 16_000; // min compactable tokens for a historian run
const MAX_BATCH_TOKENS = 80_000; // per-slice cap for the historian

// Reasoning headroom: the hosted deepseek emits reasoning_content before
// content, and a tight budget (2000) can be fully consumed by reasoning,
// yielding an empty answer. 8000 leaves room for both.
const MODEL_MAX_TOKENS = 8_000;

// List-price token rates (per token) — see benchmarks/README.md. The account
// currently has a 90% sale; run-detail sale_entries distinguish list vs billed.
// Live-verified list rates (probe run cr-u4mhf3rt9bz8evdpunx4l0av: 18 in →
// base_cost 0.0001584 = 8.8e-6/token; 26 out → 0.0018148 = 6.98e-5/token).
// Note: the billing entry's cost_per_input_token field says 8.8e-8 — 100x
// lower than what is actually charged; the base_cost sums are authoritative.
const LIST_INPUT_PER_TOKEN = 8.8e-6;
const LIST_OUTPUT_PER_TOKEN = 6.98e-5;

// ---------------------------------------------------------------------------
// Built-module imports — the real serving code paths, via require() (dist is
// CommonJS; require keeps the probe-verified import mechanism).
// ---------------------------------------------------------------------------

function loadBuiltModules() {
  const require2 = createRequire(import.meta.url);
  const optimizer = require2(join(ROOT, "dist", "optimizer.js"));
  const fingerprint = require2(join(ROOT, "dist", "context", "fingerprint.js"));
  const compartments = require2(join(ROOT, "dist", "context", "compartments.js"));
  const historian = require2(join(ROOT, "dist", "context", "historian.js"));
  const store = require2(join(ROOT, "dist", "context", "store.js"));
  const missing = [];
  if (typeof optimizer.createInputOptimizer !== "function") missing.push("optimizer.createInputOptimizer");
  if (typeof fingerprint.messageHash !== "function") missing.push("fingerprint.messageHash");
  if (typeof fingerprint.messageApproxTokens !== "function") missing.push("fingerprint.messageApproxTokens");
  if (typeof fingerprint.anchorHash !== "function") missing.push("fingerprint.anchorHash");
  if (typeof fingerprint.newRequestId !== "function") missing.push("fingerprint.newRequestId");
  if (typeof compartments.spliceWireBody !== "function") missing.push("compartments.spliceWireBody");
  if (typeof historian.runHistorian !== "function") missing.push("historian.runHistorian");
  if (typeof store.SessionStore !== "function") missing.push("store.SessionStore");
  if (missing.length) {
    throw new Error(
      `built dist/ is missing expected exports (${missing.join(", ")}); ` +
        `run \`npm run build\` first and update this harness if exports moved`,
    );
  }
  return { optimizer, fingerprint, compartments, historian, store };
}

// ---------------------------------------------------------------------------
// Circuit calls.
// ---------------------------------------------------------------------------

async function postQuery(apiToken, body) {
  const res = await fetch(ADAPTOR_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiToken}`,
    },
    // The adaptor requires the model field (buildQueryBody in src/proxy.ts
    // always composes it from the catalog); stream:false still answers SSE.
    body: JSON.stringify({
      ...body,
      model: MODEL_ID,
      max_tokens: MODEL_MAX_TOKENS,
      stream: false,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`query failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return { runUid: res.headers.get("x-circuit-run-uid"), text };
}

/**
 * The adaptor answers SSE even for non-stream requests, and the hosted
 * deepseek is a reasoning model: it emits reasoning_content deltas before
 * (and sometimes instead of) content. A tight max_tokens lets reasoning
 * consume the whole budget and yield an empty answer, so the reasoning
 * text and finish_reason are captured as diagnostics, never discarded.
 */
function extractAnswer(raw) {
  let answer = "";
  let reasoning = "";
  let finishReason = null;
  const sawFrame = (j) => {
    const c = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.delta?.content;
    if (typeof c === "string") answer += c;
    const r =
      j?.choices?.[0]?.message?.reasoning_content ??
      j?.choices?.[0]?.delta?.reasoning_content;
    if (typeof r === "string") reasoning += r;
    const f = j?.choices?.[0]?.finish_reason;
    if (f) finishReason = f;
  };
  // Plain JSON answer (defensive): a normal chat completion object.
  try {
    sawFrame(JSON.parse(raw));
  } catch {
    /* fall through to SSE */
  }
  if (!answer && !reasoning && !finishReason) {
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        sawFrame(JSON.parse(payload));
      } catch {
        /* partial frame; skip */
      }
    }
  }
  return { answer, reasoning, finishReason };
}

async function fetchRunDetail(apiToken, runUid) {
  const res = await fetch(RUN_DETAIL_URL(runUid), {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`run detail failed: HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  // The API wraps every document in a {status, status_code, payload} envelope.
  const doc = JSON.parse(text);
  return doc?.payload ?? doc;
}

/**
 * A run starts in state PROVISIONED with result_blob null; billing entries
 * only populate once it reaches COMPLETED. Poll until the state settles
 * (terminal state or billing present), then return the detail document.
 */
async function fetchRunDetailSettled(apiToken, runUid, { tries = 20, delayMs = 1_500 } = {}) {
  let detail = null;
  let lastState = null;
  for (let i = 0; i < tries; i += 1) {
    detail = await fetchRunDetail(apiToken, runUid);
    lastState = detail?.state ?? null;
    const hasBilling =
      detail?.result_blob?.billing?.billing_entries?.length > 0 ||
      detail?.result_blob?.sale_entries?.length > 0;
    // PROVISIONED means the run has not finished; COMPLETED/FAILED are final.
    if (lastState && lastState !== "PROVISIONED") break;
    if (hasBilling) break;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return detail;
}

/** Pull billed input/output tokens + list vs billed cost from a run detail. */
export function billingFromRunDetail(detail) {
  // Defensive unwrap: callers may pass either the raw envelope or payload.
  const doc = detail?.payload ?? detail ?? {};
  const billing = doc?.result_blob?.billing ?? doc?.result?.billing ?? {};
  const entries = billing.billing_entries ?? [];
  let input = 0;
  let output = 0;
  for (const e of entries) {
    input += e.total_input_tokens ?? e.input_tokens ?? 0;
    output += e.total_output_tokens ?? e.output_tokens ?? 0;
  }
  // sale_entries sit INSIDE billing (sibling of billing_entries), one per
  // component (input/output), base_cost at list price vs final_cost billed.
  const sales = billing.sale_entries ?? [];
  let base = 0;
  let final = 0;
  for (const s of sales) {
    base += s.base_cost ?? 0;
    final += s.final_cost ?? 0;
  }
  return { inputTokens: input, outputTokens: output, baseCost: base, finalCost: final };
}

// ---------------------------------------------------------------------------
// Optimizer variant — the real serving path: store → historian → persist →
// splice. Mirrors src/context/index.ts exactly.
// ---------------------------------------------------------------------------

/**
 * Load the transcript into a fresh SessionStore the same way the serving
 * path does (one pushMessage per stored message — system included; serving
 * classifies a brand-new session as "new-session" and pushes every incoming
 * message from index 0), in a throwaway configHome.
 */
function buildStore(mods, messages) {
  const configHome = mkdtempSync(join(os.tmpdir(), "xrouter-bench-"));
  const now = new Date().toISOString();
  const store = mods.store.SessionStore.create(configHome, {
    session_uid: mods.fingerprint.newRequestId(),
    anchor_hash: mods.fingerprint.anchorHash(messages),
    model_id: MODEL_ID,
    created_at: now,
    last_activity: now,
  });
  for (const m of messages) {
    store.pushMessage(m, mods.fingerprint.messageHash(m), mods.fingerprint.messageApproxTokens(m));
  }
  return { store, configHome };
}

/**
 * Run the real historian over the store and persist its compartments exactly
 * as src/context/index.ts does (the async runHistorian().then(...) block:
 * new uid, created_at/created_turn, the run's token spend split across
 * compartments with the remainder on the last), then splice the wire body
 * exactly as the serving call site does (store.frozenCompartments /
 * store.rawMessages / turnNumber + 1 / no new messages — the whole
 * transcript is already stored).
 *
 * Ordering note, reported honestly: in serving, the FIRST request of a
 * session splices with zero compartments (raw bytes) and the historian
 * fires afterward, asynchronously — the compacted shape appears from the
 * NEXT request on. This harness runs the historian first, then splices,
 * so it measures the steady-state (request 2+) wire shape; a session's
 * very first request would be served raw.
 *
 * Returns either the wire messages plus compaction bookkeeping, or a
 * degraded outcome mirroring the proxy's fail-open behavior.
 */
async function optimizerWireShape(mods, apiToken, messages) {
  const { store, configHome } = buildStore(mods, messages);
  try {
    // Only adaptor_uid + model_id reach the historian's request body; the
    // other HistorianTarget fields are routing metadata, so version_uid is
    // left empty rather than guessed.
    const target = {
      circuit_uid: CIRCUIT_UID,
      version_uid: "",
      adaptor_uid: ADAPTOR_UID,
      model_id: MODEL_ID,
    };
    const opts = {
      recencyTokens: RECENT_TOKENS,
      compactThreshold: COMPACT_THRESHOLD,
      maxBatchTokens: MAX_BATCH_TOKENS,
    };
    const outcome = await mods.historian.runHistorian(
      store,
      target,
      opts,
      API_BASE,
      () => apiToken,
    );

    if (!outcome.ran) {
      return {
        kind: "degraded",
        reason: outcome.reason,
        detail: outcome.detail,
        approxTokensBefore: store.rawMessages.reduce(
          (acc, m) => acc + m.approx_tokens,
          0,
        ),
      };
    }

    const { compartments, inTokens, outTokens } = outcome.result;
    const n = compartments.length;
    if (n === 0) {
      return {
        kind: "degraded",
        reason: "empty-result",
        detail: "historian ran but produced no compartments",
        approxTokensBefore: store.rawMessages.reduce((acc, m) => acc + m.approx_tokens, 0),
      };
    }
    // Persist exactly like index.ts:355-365 — new uid, created_at/turn from
    // the store, the run's token spend split across compartments.
    const inShare = Math.floor(inTokens / n);
    const outShare = Math.floor(outTokens / n);
    for (let i = 0; i < n; i += 1) {
      const base = compartments[i];
      store.addCompartment({
        ...base,
        uid: mods.fingerprint.newRequestId(),
        created_at: new Date().toISOString(),
        created_turn: store.turnNumber,
        historian_in_tokens: i < n - 1 ? inShare : inTokens - inShare * (n - 1),
        historian_out_tokens: i < n - 1 ? outShare : outTokens - outShare * (n - 1),
      });
    }

    const splice = mods.compartments.spliceWireBody({
      stored: [...store.rawMessages],
      // Serving sorts [...store.frozenCompartments] by start_seq before
      // splicing; spliceWireBody itself also orders internally, but match
      // the call site exactly anyway.
      compartments: [...store.frozenCompartments].sort((a, b) => a.start_seq - b.start_seq),
      currentTurn: store.turnNumber + 1,
      newMessages: [],
    });

    return {
      kind: "compacted",
      wireMessages: splice.wireMessages,
      served: splice.served,
      compartmentCount: n,
      historianInTokens: inTokens,
      historianOutTokens: outTokens,
      compartmentTitles: compartments.map((c) => c.title ?? c.episode_type ?? null),
      approxTokensBefore: store.rawMessages.reduce((acc, m) => acc + m.approx_tokens, 0),
    };
  } finally {
    try {
      rmSync(configHome, { recursive: true, force: true });
    } catch {
      /* temp dir cleanup is best-effort */
    }
  }
}

// ---------------------------------------------------------------------------
// Wallet scan (needs the OAuth token the wallet endpoint requires — the mw_
// API token 401s there). One scan serves two purposes:
//   1. reconcile the billed credits of the query runs
//   2. find the historian's own runs: transactions in the run's time window
//      whose circuit_run_uid is not one of the query runs
// ---------------------------------------------------------------------------

function loadOauthToken() {
  if (process.env.XROUTER_BENCH_OAUTH_TOKEN) return process.env.XROUTER_BENCH_OAUTH_TOKEN;
  const path = join(os.homedir(), ".config", "xrouter", "credentials.json");
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return raw?.auth?.access_token ?? raw?.access_token ?? null;
  } catch {
    return null;
  }
}

async function fetchWalletPage(oauthToken, page) {
  const url = new URL(WALLET_URL);
  url.searchParams.set("page", String(page));
  url.searchParams.set("limit", "100");
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${oauthToken}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`wallet failed: HTTP ${res.status}`);
  // Envelope: {status, status_code, payload: [...rows], meta: {total_count,
  // limit, page}}. Rows are newest-first; credits arrives as a STRING.
  const doc = JSON.parse(text);
  return { rows: doc?.payload ?? [], meta: doc?.meta ?? {} };
}

async function scanWallet(oauthToken, sinceIso, queryRunUids) {
  if (!oauthToken) return null;
  try {
    const seen = new Set();
    let matchedCredits = 0;
    const matchedUids = new Set();
    const historianTx = [];
    const LIMIT = 100;
    const MAX_PAGES = 10;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { rows } = await fetchWalletPage(oauthToken, page);
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const tx of rows) {
        const key = tx.uid ?? JSON.stringify(tx);
        if (seen.has(key)) continue;
        seen.add(key);
        const uid = tx.circuit_run_uid;
        const createdAt = tx.created_at ?? null;
        // Only transactions from this benchmark run's window.
        if (sinceIso && createdAt && createdAt < sinceIso) continue;
        const credits = Number(tx.credits ?? 0);
        if (uid && queryRunUids.has(uid)) {
          matchedCredits += credits;
          matchedUids.add(uid);
        } else if (uid) {
          historianTx.push({ uid, credits, createdAt });
        }
      }
      // Newest-first ordering: if this page's newest row already predates
      // the run window, every later page is older still — stop scanning.
      const newest = rows[0]?.created_at ?? null;
      if (sinceIso && newest && newest < sinceIso) break;
      if (rows.length < LIMIT) break; // last page
    }
    return { matchedCredits, matchedUids, historianTx };
  } catch (err) {
    return { ok: false, note: `wallet scan skipped: ${err.message}` };
  }
}

/** Fetch each historian run's billing from the run-detail endpoint. */
async function historianSpend(oauthToken, scan) {
  if (!oauthToken) return null;
  if (!scan || scan.ok === false) return { ok: false, note: scan?.note ?? "wallet scan unavailable" };
  if (scan.historianTx.length === 0) {
    return { ok: true, runs: [], credits: 0, inputTokens: 0, outputTokens: 0, finalCost: 0 };
  }
  const runs = [];
  let credits = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let finalCost = 0;
  for (const tx of scan.historianTx) {
    try {
      const detail = await fetchRunDetailSettled(oauthToken, tx.uid);
      const billed = billingFromRunDetail(detail);
      credits += tx.credits;
      inputTokens += billed.inputTokens;
      outputTokens += billed.outputTokens;
      finalCost += billed.finalCost;
      runs.push({
        runUid: tx.uid,
        credits: tx.credits,
        billedInputTokens: billed.inputTokens,
        billedOutputTokens: billed.outputTokens,
        billedFinalCost: billed.finalCost,
      });
    } catch (err) {
      runs.push({ runUid: tx.uid, credits: tx.credits, error: err.message });
    }
  }
  return { ok: true, runs, credits, inputTokens, outputTokens, finalCost };
}

// ---------------------------------------------------------------------------
// Main run.
// ---------------------------------------------------------------------------

function fmt$(n) {
  return `$${n.toFixed(4)}`;
}

// --- Eval: answer equivalence across variants --------------------------------
//
// The circuit samples freely (temperature is server-side), so identical
// input sent twice answers with different wording — string equality is
// meaningless. The harness therefore sends `raw` a second time per task:
// similarity(raw, raw2) measures the circuit's own nondeterminism and is
// the ceiling any variant can be expected to reach against raw. Each
// variant is scored as normalized token-set overlap against raw: Jaccard
// (intersection/union) and containment (intersection/min set size —
// friendlier when answer lengths differ).
const EVAL_STOPWORDS = new Set(
  ("the a an and or but if then else for to of in on at by with from as is are was were " +
    "be been being it its this that these those you your we our they their i my me not " +
    "no yes do does did so such than too very can will just about into over under " +
    "again more most some any each other which who what when where how all also has " +
    "have had").split(" "),
);

function answerTokens(s) {
  const words = s.toLowerCase().replace(/[^a-z0-9_./-]+/g, " ").split(/\s+/);
  const set = new Set();
  for (const w of words) {
    if (w.length >= 3 && !EVAL_STOPWORDS.has(w)) set.add(w);
  }
  return set;
}

function answerSimilarity(a, b) {
  const A = answerTokens(a);
  const B = answerTokens(b);
  if (A.size === 0 || B.size === 0) return { jaccard: null, containment: null };
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  const union = A.size + B.size - inter;
  return {
    jaccard: Math.round((inter / union) * 1000) / 1000,
    containment: Math.round((inter / Math.min(A.size, B.size)) * 1000) / 1000,
  };
}

async function runVariant(mods, name, apiToken, messages, note) {
  const sentTokens = messages.reduce(
    (acc, m) => acc + mods.fingerprint.messageApproxTokens(m),
    0,
  );
  process.stdout.write(
    `  ${name.padEnd(10)} sending ~${String(sentTokens).padStart(6)} tok... `,
  );
  const { runUid, text } = await postQuery(apiToken, { messages });
  if (!runUid) throw new Error(`no X-Circuit-Run-Uid header on response`);
  const { answer, reasoning, finishReason } = extractAnswer(text);
  const detail = await fetchRunDetailSettled(apiToken, runUid);
  const billed = billingFromRunDetail(detail);
  const listCost = billed.inputTokens * LIST_INPUT_PER_TOKEN +
    billed.outputTokens * LIST_OUTPUT_PER_TOKEN;
  const result = {
    variant: name,
    note,
    sentApproxTokens: sentTokens,
    runState: detail?.state ?? null,
    billedInputTokens: billed.inputTokens,
    billedOutputTokens: billed.outputTokens,
    listCost,
    billedBaseCost: billed.baseCost,
    billedFinalCost: billed.finalCost,
    // Informational: how much of this run's list cost the wallet actually
    // discounted, i.e. 0.9 x (cache-hit input mass at list) / listCost.
    // This measures prompt-cache warmth (a property of harness run ordering —
    // whichever variant's body ran before gets the hits), NOT variant value.
    walletDiscountPct: billed.baseCost > 0 && listCost > 0
      ? Math.round(((billed.baseCost - billed.finalCost) / listCost) * 1000) / 10
      : 0,
    runUid,
    answerChars: answer.length,
    answer,
    // Diagnostics: reasoning budget burn and truncation cause. The model is
    // a reasoner, so reasoning is expected; finishReason length (or the lack
    // of an answer) tells whether the max_tokens budget was hit mid-answer.
    reasoningChars: reasoning.length,
    finishReason,
  };
  console.log(
    `in ${result.billedInputTokens}, out ${result.billedOutputTokens}, ` +
      `billed ${fmt$(billed.finalCost)} (list ${fmt$(result.listCost)})` +
      (answer
        ? ""
        : `  ⚠ empty answer (finish: ${finishReason ?? "?"}, reasoning: ${reasoning.length} chars)`) +
      (finishReason === "length"
        ? `  ⚠ finish_reason=length — max_tokens budget hit (${MODEL_MAX_TOKENS})`
        : ""),
  );
  return result;
}

function pct(from, to) {
  if (!from) return null;
  return Math.round(((from - to) / from) * 1000) / 10;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function pickResult(r) {
  const {
    variant, note, sentApproxTokens, billedInputTokens, billedOutputTokens,
    listCost, billedBaseCost, billedFinalCost, walletDiscountPct, runUid,
  } = r;
  return {
    variant, note, sentApproxTokens, billedInputTokens, billedOutputTokens,
    listCost, billedBaseCost, billedFinalCost, walletDiscountPct, runUid,
  };
}

// ---------------------------------------------------------------------------
// .env — secrets never live in code or in the repo. The harness reads
// $XROUTER_BENCH_API_TOKEN (and optionally $XROUTER_BENCH_OAUTH_TOKEN to
// override the credentials-file lookup) from the environment; a .env file
// at the repo root is a convenience fallback for local runs. Real env vars
// always win over .env, and .env itself is gitignored (see .env.example).
// ---------------------------------------------------------------------------

function loadDotEnv() {
  const path = join(ROOT, ".env");
  if (!existsSync(path)) return;
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return; // unreadable .env: ignore, env vars still work
  }
  for (const line of raw.split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    const key = m[1];
    let value = m[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

async function main() {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const apiToken = args.apiToken ?? process.env.XROUTER_BENCH_API_TOKEN;
  if (!apiToken) {
    console.error("error: pass --api-token <mw_…> or set $XROUTER_BENCH_API_TOKEN");
    process.exit(2);
  }

  const mods = loadBuiltModules();
  const llmtrim = mods.optimizer.createInputOptimizer("llmtrim");
  if (!llmtrim) throw new Error(`createInputOptimizer("llmtrim") returned null`);
  const oauthToken = loadOauthToken();
  const runStartIso = new Date().toISOString();

  const profiles = args.only ?? ["A", "B", "C"];
  const results = {
    circuit: CIRCUIT_UID,
    adaptor: ADAPTOR_URL,
    model: MODEL_ID,
    servingDefaults: {
      recencyTokens: RECENT_TOKENS,
      compactThreshold: COMPACT_THRESHOLD,
      maxBatchTokens: MAX_BATCH_TOKENS,
    },
    startedAt: runStartIso,
    tasks: [],
  };
  const allRunUids = new Set();
  let compactedCount = 0;

  for (const key of profiles) {
    const profile = buildProfile(key);
    console.log(
      `task ${key}: ${profile.approxTokens} approx input tokens ` +
        `(${profile.meta.episodes} episodes, target ~${profile.meta.targetApprox})`,
    );

    const full = profile.messages;

    // raw — full transcript, verbatim.
    const raw = await runVariant(mods, "raw", apiToken, full, "full transcript, verbatim");
    allRunUids.add(raw.runUid);

    // raw again — the nondeterminism baseline. Same input, sent twice; the
    // similarity of raw vs raw2 is the ceiling any variant can reach
    // against raw, so variants are judged relative to it, not to 1.0.
    const raw2 = await runVariant(
      mods, "raw2", apiToken, full, "repeat of raw — nondeterminism baseline",
    );
    allRunUids.add(raw2.runUid);

    // llmtrim — the same lossless transform the proxy applies before sending.
    const optimized = await llmtrim.optimize(Buffer.from(JSON.stringify({ messages: full })));
    const trimmed = JSON.parse(optimized.body.toString("utf8")).messages;
    const llmtrimResult = await runVariant(
      mods,
      "llmtrim",
      apiToken,
      trimmed,
      `llmtrim lossless transform (${optimized.inputTokensBefore} → ${optimized.inputTokensAfter} tokens, ` +
        `stages: ${(optimized.appliedStages ?? []).join(", ") || "none"})`,
    );
    allRunUids.add(llmtrimResult.runUid);

    // optimizer — the real historian + context-optimizer serving shape.
    const taskRec = { key, approxInput: profile.approxTokens, historian: null };
    const shape = await optimizerWireShape(mods, apiToken, full);
    let optimizerResult;
    if (shape.kind === "degraded") {
      // Mirrors the proxy's fail-open: below threshold (or on historian
      // error) the request goes out in its raw shape. Report that honestly.
      optimizerResult = await runVariant(
        mods,
        "optimizer",
        apiToken,
        full,
        `optimizer degraded to raw shape (runHistorian: ${shape.reason} — ${shape.detail})`,
      );
      taskRec.historian = { ran: false, reason: shape.reason, detail: shape.detail };
    } else {
      compactedCount += 1;
      optimizerResult = await runVariant(
        mods,
        "optimizer",
        apiToken,
        shape.wireMessages,
        `historian froze ~${shape.approxTokensBefore} tok into ${shape.compartmentCount} compartments ` +
          `(historian spend: in ${shape.historianInTokens} / out ${shape.historianOutTokens} tok) + verbatim recency window`,
      );
      taskRec.historian = {
        ran: true,
        compartmentCount: shape.compartmentCount,
        compartmentTitles: shape.compartmentTitles,
        served: shape.served,
        historianInTokens: shape.historianInTokens,
        historianOutTokens: shape.historianOutTokens,
      };
    }
    allRunUids.add(optimizerResult.runUid);

    // Eval — answer overlap vs raw, judged against the raw-vs-raw2 ceiling.
    const evalScores = {
      baseline: answerSimilarity(raw.answer, raw2.answer),
      llmtrim: answerSimilarity(raw.answer, llmtrimResult.answer),
      optimizer: answerSimilarity(raw.answer, optimizerResult.answer),
    };
    console.log(
      `  eval (jaccard vs raw): baseline(raw,raw2) ${evalScores.baseline.jaccard}, ` +
        `llmtrim ${evalScores.llmtrim.jaccard}, optimizer ${evalScores.optimizer.jaccard}`,
    );
    taskRec.eval = {
      method:
        "token-set overlap (jaccard + containment) of each variant's answer vs raw's; " +
        "baseline = raw vs raw2, the circuit's own nondeterminism on identical input",
      scores: evalScores,
    };
    // Full answers for manual reading — the final ask is a changelog-style
    // summary, so the interesting check is whether the compacted variants
    // still name the same files/behaviors from the compacted region.
    taskRec.answers = {
      raw: raw.answer,
      raw2: raw2.answer,
      llmtrim: llmtrimResult.answer,
      optimizer: optimizerResult.answer,
    };

    taskRec.variants = {
      raw: pickResult(raw),
      raw2: pickResult(raw2),
      llmtrim: pickResult(llmtrimResult),
      optimizer: pickResult(optimizerResult),
    };
    // Savings on a LIST-COST basis, not sale-entry (billedFinalCost) basis:
    // sale_entries are the prompt-cache discount record, so billedFinalCost
    // measures cache warmth (raw's body is always warmed by the other
    // variants' runs in the same task; a freshly-spliced optimizer body is
    // novel and cache-cold), not compaction value. listCost answers the
    // question this benchmark exists to ask: what did each strategy cost for
    // one cold request. Per-variant cache warmth stays visible as
    // walletDiscountPct above.
    taskRec.savings = {
      basis: "listCost (cold-request cost); walletDiscountPct carries the cache-warmth discount separately",
      llmtrimPct: pct(raw.listCost, llmtrimResult.listCost),
      optimizerPct: pct(raw.listCost, optimizerResult.listCost),
    };
    results.tasks.push(taskRec);
  }

  // Wallet scan: reconcile query-run credits and find the historian's own
  // runs (transactions in the window that are not query runs).
  const scan = await scanWallet(oauthToken, runStartIso, allRunUids);
  if (scan && scan.ok === false) {
    results.walletReconciliation = { ok: false, note: scan.note };
  } else if (scan) {
    const matchedAll = scan.matchedUids.size === allRunUids.size;
    results.walletReconciliation = {
      ok: matchedAll,
      matchedRuns: scan.matchedUids.size,
      totalRuns: allRunUids.size,
      credits: scan.matchedCredits,
      ...(matchedAll ? {} : { note: "recent transactions may lag; credits counted for matched runs only" }),
    };
  } else {
    results.walletReconciliation = {
      ok: false,
      note: "skipped (no OAuth token at ~/.config/xrouter/credentials.json)",
    };
  }

  // Historian spend — ground truth via the unmatched runs' billing details.
  const hist = await historianSpend(oauthToken, scan);
  if (hist) {
    results.historianSpend = hist;
  }

  const outPath = args.out ?? join(__dirname, "results", `run-${stamp()}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(results, null, 2) + "\n");
  console.log(`\ncompacted profiles: ${compactedCount}/${profiles.length} (only profiles above the 16K trigger compact)`);
  console.log(`results written to ${outPath}`);
  if (hist && hist.ok) {
    console.log(
      `historian spend: ${hist.runs.length} run(s), in ${hist.inputTokens} / out ${hist.outputTokens} tok, ` +
        `billed ${fmt$(hist.finalCost)} (wallet credits ${fmt$(hist.credits)})`,
    );
  } else if (hist) {
    console.log(`historian spend: unavailable — ${hist.note}`);
  } else {
    console.log("historian spend: skipped (no OAuth token — wallet endpoint required)");
  }
  if (results.walletReconciliation.ok) {
    console.log(`wallet reconciliation: matched ${fmt$(results.walletReconciliation.credits)} of billed credits`);
  } else {
    console.log(`wallet reconciliation: ${results.walletReconciliation.note}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
