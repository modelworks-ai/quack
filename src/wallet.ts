/**
 * `quack wallet` — wallet balance, transaction history, and reload.
 *
 * ModelWorks routing only works when the account's wallet balance is
 * above zero, so the CLI surfaces the balance everywhere it matters:
 * `quack init` checks it as a setup step, and this namespace lets you
 * inspect (`balance`, `transactions`) and top up (`reload`) directly.
 *
 * @module
 */

import { Command } from "commander";

import { getApiBase, getValidAccessToken, openBrowser, requireToken } from "./auth.js";
import {
  buyCredits,
  createCryptoCharge,
  getCreditPacks,
  getPaymentMethods,
  getWallet,
  getWalletTransactions,
} from "./api.js";
import type { ApiCreditPack, ApiWallet } from "./api.js";
import { withSpinner } from "./spinner.js";
import { printTable } from "./ui/table.js";
import { confirm } from "./ui/confirm.js";
import { printStepDone } from "./ui/banner.js";
import { fuzzySelect, type ModelCandidate } from "./ui/picker.js";

// ANSI colors for status indicators.
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/** Parse a credits value that may arrive as a number or a Decimal string. */
function toNum(value: number | string | undefined | null): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "number") return value;
  const parsed = Number.parseFloat(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Format a credits amount with separators and at most 2 decimals. */
function fmtCredits(value: number): string {
  // Sub-cent amounts (per-run debits like 0.000468) would collapse to a
  // meaningless "0" at 2 decimals — keep their natural precision instead.
  const max = value !== 0 && Math.abs(value) < 0.01 ? 6 : 2;
  return value.toLocaleString("en-US", { maximumFractionDigits: max });
}

/** Format an amount in cents as a dollar string. */
function fmtMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

// ---------------------------------------------------------------------------
// balance
// ---------------------------------------------------------------------------

/** Render the wallet balance, or the "no wallet yet" state. */
function printBalance(wallet: ApiWallet | null): void {
  const credits = wallet ? toNum(wallet.credits) : 0;
  const overrage = wallet ? toNum(wallet.overrage) : 0;
  const earnings = wallet ? toNum(wallet.earnings) : 0;

  if (credits > 0) {
    console.log(`  Credits   ${GREEN}${fmtCredits(credits)}${RESET}`);
  } else {
    console.log(`  Credits   ${RED}${fmtCredits(credits)}${RESET}`);
    console.log(
      `${YELLOW}!${RESET} Your wallet has no credits — routing will fail until you reload.`,
    );
    console.log("  Run `quack wallet reload` to add credits.");
  }
  console.log(`  Overage  ${fmtCredits(overrage)}`);
  console.log(`  Earnings ${fmtCredits(earnings)}`);
}

/** `quack wallet` / `quack wallet balance` — show the current balance. */
async function cmdBalance(): Promise<void> {
  const token = await requireToken();
  const apiBase = getApiBase();
  const wallet = await withSpinner("Fetching wallet…", () =>
    getWallet(apiBase, token),
  );
  printBalance(wallet);
}

// ---------------------------------------------------------------------------
// transactions
// ---------------------------------------------------------------------------

/** Map friendly `--type` shorthands onto the API's enum values. */
function resolveTypeFilter(type: string): string {
  switch (type.trim().toUpperCase()) {
    case "CREDIT":
      return "CREDIT";
    case "DEBIT":
      return "TRANSACTION_CREDIT_DEBIT";
    case "EARNINGS":
    case "RUN":
      return "TRANSACTION_CREDIT_RUN";
    default:
      // Enum strings (WALLET_WITHDRAW_REQUEST, …) pass through verbatim.
      return type.trim().toUpperCase();
  }
}

/** Colorize a transaction's credits value with its natural sign. */
function formatTxCredits(tx: { transaction_type?: string; credits: number | string }): string {
  const value = toNum(tx.credits);
  const text = fmtCredits(Math.abs(value));
  switch (tx.transaction_type) {
    case "CREDIT":
    case "TRANSACTION_CREDIT_RUN":
      return `${GREEN}+${text}${RESET}`;
    case "TRANSACTION_CREDIT_DEBIT":
    case "WALLET_WITHDRAW_REQUEST":
      return `${RED}-${text}${RESET}`;
    default:
      return text;
  }
}

/** `quack wallet transactions` — paged transaction history table. */
async function cmdTransactions(opts: {
  page?: number;
  limit?: number;
  type?: string;
}): Promise<void> {
  const token = await requireToken();
  const apiBase = getApiBase();
  const { transactions, meta } = await withSpinner("Fetching transactions…", () =>
    getWalletTransactions(apiBase, token, {
      page: opts.page,
      limit: opts.limit,
      transaction_type: opts.type ? resolveTypeFilter(opts.type) : undefined,
    }),
  );

  if (transactions.length === 0) {
    console.log("No transactions found.");
    return;
  }

  printTable([
    {
      header: "Date",
      values: transactions.map((t) => (t.created_at ?? "").slice(0, 10) || "—"),
    },
    {
      header: "Type",
      values: transactions.map((t) => t.transaction_type ?? "—"),
    },
    {
      header: "Description",
      truncatable: true,
      minWidth: 20,
      values: transactions.map((t) => t.description ?? "—"),
    },
    {
      header: "Circuit",
      truncatable: true,
      minWidth: 10,
      values: transactions.map((t) => t.circuit_uid ?? "—"),
    },
    {
      header: "Credits",
      values: transactions.map((t) => formatTxCredits(t)),
    },
  ]);

  const total = meta.total_count ?? transactions.length;
  const page = meta.page ?? opts.page ?? 1;
  const limit = meta.limit ?? opts.limit ?? transactions.length;
  const pages = limit > 0 ? Math.ceil(total / limit) : 1;
  console.log(
    `${DIM}${total.toLocaleString("en-US")} transaction${total === 1 ? "" : "s"} — page ${page} of ${pages}${pages > 1 ? " (use --page to see more)" : ""}${RESET}`,
  );
}

// ---------------------------------------------------------------------------
// reload
// ---------------------------------------------------------------------------

/** Shape credit packs as picker rows (fuzzySelect is candidate-shaped). */
function packCandidates(packs: ApiCreditPack[]): ModelCandidate[] {
  return packs.map((p) => ({
    kind: "circuit" as const,
    familyId: "packs",
    familyName: "Credit packs",
    vendor: "ModelWorks",
    label: `${fmtMoney(p.amount_cents)} — ${fmtCredits(toNum(p.credits))} credits`,
    detail: p.product_id,
    description: `Credit pack ${p.product_id}`,
    circuitUid: p.product_id,
  }));
}

/** Resolve the `reload [product]` argument against the pack list. */
function matchPack(
  packs: ApiCreditPack[],
  query: string,
): ApiCreditPack | null {
  const q = query.trim().toLowerCase();
  const byId = packs.find(
    (p) => p.product_id.toLowerCase() === q || (p.price_id ?? "").toLowerCase() === q,
  );
  if (byId) return byId;
  // Also allow matching on the credits amount ("20", "20.5") or price ("$20").
  const byAmount = packs.filter((p) => {
    const credits = String(toNum(p.credits)).toLowerCase();
    const money = fmtMoney(p.amount_cents).toLowerCase().replace("$", "");
    const price = (p.amount_cents / 100).toString();
    return credits === q || money === q || price === q;
  });
  if (byAmount.length === 1) return byAmount[0];
  return null;
}

/** Pretty-print a saved payment method, e.g. `Visa •••• 4242`. */
function describeCard(method: {
  card_brand?: string | null;
  card_last4?: string | null;
}): string {
  const brand = method.card_brand ?? "card";
  const last4 = method.card_last4 ?? "????";
  return `${brand} •••• ${last4}`;
}

/** Headless path: charge the saved default card. */
async function reloadWithCard(
  apiBase: string,
  token: string,
  pack: ApiCreditPack,
  defaultMethod: { card_brand?: string | null; card_last4?: string | null },
): Promise<void> {
  const result = await buyCredits(apiBase, token, pack.product_id);
  const granted = toNum(result.credits_granted);
  const bonus = toNum(result.bonus_granted);
  const wallet = await getWallet(apiBase, token);
  console.log(
    `  ${GREEN}✓${RESET} Charged ${fmtMoney(pack.amount_cents)} to ${describeCard(defaultMethod)}.`,
  );
  const bonusNote = bonus > 0 ? ` (includes ${fmtCredits(bonus)} bonus)` : "";
  console.log(`  +${fmtCredits(granted)} credits added${bonusNote}.`);
  console.log(`  New balance: ${fmtCredits(wallet ? toNum(wallet.credits) : 0)} credits.`);
}

/** Browser fallback: open a Stripe checkout session for the pack. */
async function reloadInBrowser(
  apiBase: string,
  token: string,
  pack: ApiCreditPack,
): Promise<void> {
  const charge = await createCryptoCharge(apiBase, token, pack.product_id);
  const sessionId = charge.stripe_session_uid;
  if (!sessionId) {
    throw new Error("The API did not return a checkout session.");
  }
  const url = `https://checkout.stripe.com/c/pay/${sessionId}`;
  openBrowser(url);
  console.log(`  Opened Stripe checkout for ${fmtMoney(pack.amount_cents)}.`);
  console.log("  Complete the payment in your browser, then check `quack wallet balance`.");
}

/** `quack wallet reload [product]` — buy credits. */
async function cmdReload(product?: string): Promise<void> {
  const token = await requireToken();
  const apiBase = getApiBase();

  const packs = await withSpinner("Fetching credit packs…", () =>
    getCreditPacks(apiBase, token),
  );
  if (packs.length === 0) {
    console.error("No credit packs are available for purchase right now.");
    process.exit(1);
  }

  let pack: ApiCreditPack | null = product ? matchPack(packs, product) : null;
  if (product && !pack) {
    console.error(`No credit pack matches "${product}".`);
    process.exit(1);
  }
  if (!pack) {
    const picked = await fuzzySelect(packCandidates(packs), {
      title: "Pick a credit pack",
    });
    if (!picked) {
      console.log("Aborted.");
      return;
    }
    pack = packs.find((p) => p.product_id === picked.circuitUid) ?? null;
    if (!pack) {
      console.error("Could not resolve the selected pack.");
      process.exit(1);
    }
  }

  const methods = await withSpinner("Checking payment methods…", () =>
    getPaymentMethods(apiBase, token),
  );
  const defaultMethod = methods.find((m) => m.is_default) ?? methods[0];

  if (defaultMethod) {
    const yes = await confirm(
      `Charge ${fmtMoney(pack.amount_cents)} to ${describeCard(defaultMethod)} for ${fmtCredits(toNum(pack.credits))} credits?`,
    );
    if (!yes) {
      console.log("Aborted.");
      return;
    }
    await reloadWithCard(apiBase, token, pack, defaultMethod);
  } else {
    console.log("No saved payment method on your account.");
    const yes = await confirm("Open Stripe checkout in your browser instead?");
    if (!yes) {
      console.log("Aborted. Add a payment method at modelworks.ai, then retry.");
      return;
    }
    await reloadInBrowser(apiBase, token, pack);
  }
}

// ---------------------------------------------------------------------------
// init step
// ---------------------------------------------------------------------------

/**
 * The `quack init` wallet step: verify the account has credits, since
 * routing fails on an empty wallet. Prints ✓ when funded, a warning
 * with a reload hint when not.
 */
export async function walletCheckStep(): Promise<void> {
  const token = await getValidAccessToken();
  if (!token) {
    // Session expired mid-init; the login step handles recovery, so this
    // step just bows out with a visible placeholder line.
    console.log(
      `  ${DIM}• Verify your wallet has credits — log in to check${RESET}`,
    );
    return;
  }
  const wallet = await withSpinner("Checking wallet balance…", () =>
    getWallet(getApiBase(), token),
  );
  const credits = wallet ? toNum(wallet.credits) : 0;
  if (credits > 0) {
    printStepDone("Verify your wallet has credits", `${fmtCredits(credits)} credits`);
  } else {
    console.log(
      `${YELLOW}!${RESET} Your wallet has no credits — routing will fail until you reload.`,
    );
    console.log("  Run `quack wallet reload` to add credits.");
  }
}

// ---------------------------------------------------------------------------
// registration
// ---------------------------------------------------------------------------

/** Register the `wallet` command namespace on the program. */
export function registerWalletCommand(program: Command): void {
  const wallet = new Command("wallet").description(
    "Wallet balance, transactions, and reload",
  );

  // Bare `quack wallet` = balance (same convention as bare `quack agent`).
  wallet
    .description("Show wallet balance (default)")
    .action(() => cmdBalance());

  wallet
    .command("balance")
    .description("Show wallet balance")
    .action(() => cmdBalance());

  const transactions = wallet
    .command("transactions")
    .alias("list")
    .description("List wallet transactions")
    .action((opts: { page?: number; limit?: number; type?: string }) =>
      cmdTransactions(opts),
    );
  transactions
    .option("--page <n>", "Page number", (v) => Number.parseInt(v, 10))
    .option("--limit <n>", "Rows per page", (v) => Number.parseInt(v, 10))
    .option(
      "--type <type>",
      "Filter: CREDIT, DEBIT, EARNINGS, or a raw enum value",
    );

  wallet
    .command("reload")
    .description("Buy credits (saved card, or Stripe checkout in the browser)")
    .argument("[product]", "Credit pack product id, price, or credit amount")
    .action((product: string | undefined) => cmdReload(product));

  program.addCommand(wallet);
}
