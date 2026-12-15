/**
 * Minimal ModelWorks API client used by the catalog.
 *
 * @module
 */

/** HTTP error with status code, thrown on non-OK responses. */
export class HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, statusText: string, body: string) {
    super(`HTTP ${status} ${statusText}${body ? ` — ${body}` : ""}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

export interface ApiCircuit {
  uid: string;
  name: string;
  user_uid: string;
  description?: string;
  is_private: boolean;
  is_protected: boolean;
  zero_data_retention?: boolean;
}

export interface ApiCircuitVersion {
  uid: string;
  circuit_uid: string;
  state: string;
  json_blob?: string | null;
  explain_blob?: string | null;
  updated_at: string;
}

export interface ApiAdaptor {
  uid: string;
  circuit_version_uid: string;
  adapter_type: string;
  user_uid: string | null;
  user_token_uid: string | null;
}

export interface ApiPricing {
  min_cost_per_input_token: number;
  min_cost_per_output_token: number;
  max_cost_per_input_token: number;
  max_cost_per_output_token: number;
  pricing_entries?: Array<{
    cost_per_input_cache_token?: number;
    cost_per_input_token?: number;
    cost_per_output_token?: number;
  }>;
}

export interface ApiStats {
  runs: number;
  errors: number;
  avg_response_time: number;
  error_rate: number;
  avg_tokens_per_sec: number;
  avg_spend_per_run: number;
  avg_cache_hit_rate: number;
  availability_3d: number;
  availability_status: string;
}

export interface ApiUser {
  uid?: string;
  username?: string;
  name?: string;
}

/** Unwrap the `{ status, status_code, payload }` API envelope. */
function unwrap<T>(body: unknown): T {
  if (body && typeof body === "object" && "payload" in body) {
    const envelope = body as {
      status: string;
      status_code: number;
      payload: T;
    };
    if (envelope.status === "error") {
      throw new Error(`API error: ${JSON.stringify(envelope)}`);
    }
    return envelope.payload;
  }
  return body as T;
}

/** GET a JSON API endpoint and return its unwrapped payload. */
export async function apiGet<T>(
  apiBase: string,
  path: string,
  token: string,
): Promise<T> {
  const res = await fetch(`${apiBase.replace(/\/$/, "")}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HttpError(res.status, res.statusText, text);
  }
  return unwrap<T>(await res.json());
}

/** The full API envelope, for endpoints where `meta` matters (paging). */
export interface ApiEnvelope<T> {
  status: string;
  status_code: number;
  payload: T;
  meta?: unknown;
}

/** Pagination block returned alongside list payloads. */
export interface ApiPaginationMeta {
  total_count?: number;
  limit?: number;
  page?: number;
}

/** GET a JSON API endpoint and return the full envelope (payload + meta). */
export async function apiGetEnvelope<T>(
  apiBase: string,
  path: string,
  token: string,
): Promise<ApiEnvelope<T>> {
  const res = await fetch(`${apiBase.replace(/\/$/, "")}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HttpError(res.status, res.statusText, text);
  }
  const body = (await res.json()) as ApiEnvelope<T>;
  if (body && body.status === "error") {
    throw new Error(`API error: ${JSON.stringify(body)}`);
  }
  return body;
}

/** POST JSON to an API endpoint and return its unwrapped payload. */
export async function apiPost<T>(
  apiBase: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${apiBase.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HttpError(res.status, res.statusText, text);
  }
  return unwrap<T>(await res.json());
}

export function getCircuit(
  apiBase: string,
  token: string,
  circuitUid: string,
): Promise<ApiCircuit> {
  return apiGet<ApiCircuit>(apiBase, `/api/circuits/${circuitUid}`, token);
}

export function getPrimaryVersion(
  apiBase: string,
  token: string,
  circuitUid: string,
): Promise<ApiCircuitVersion | null> {
  return apiGet<ApiCircuitVersion | null>(
    apiBase,
    `/api/circuits/${circuitUid}/primary`,
    token,
  );
}

export function listAdaptors(
  apiBase: string,
  token: string,
  versionUid: string,
): Promise<ApiAdaptor[]> {
  return apiGet<ApiAdaptor[]>(
    apiBase,
    `/api/circuit-adaptors/by-circuit-version/${versionUid}`,
    token,
  );
}

export function getPricing(
  apiBase: string,
  token: string,
  versionUid: string,
): Promise<ApiPricing> {
  return apiGet<ApiPricing>(
    apiBase,
    `/api/circuit-versions/${versionUid}/circuit-pricing`,
    token,
  );
}

export function getStats(
  apiBase: string,
  token: string,
  versionUid: string,
): Promise<ApiStats> {
  return apiGet<ApiStats>(
    apiBase,
    `/api/circuit-versions/${versionUid}/stats`,
    token,
  );
}

export async function getUsername(
  apiBase: string,
  token: string,
  userUid: string,
): Promise<string> {
  const user = await apiGet<ApiUser>(apiBase, `/api/users/${userUid}`, token);
  return user.username ?? user.name ?? "unknown";
}

/** Find the public (system-created) OpenAI SSE adaptor for a version. */
export function findPublicSseAdaptor(adaptors: ApiAdaptor[]): string | null {
  const found = adaptors.find(
    (a) => a.adapter_type === "OPEN_AI_SSE" && a.user_uid === null,
  );
  return found?.uid ?? null;
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

/**
 * Wallet row from `GET /api/user/wallet`. The server sends Decimal fields
 * as either strings or numbers depending on the serializer, so accept both.
 */
export interface ApiWallet {
  credits: number | string;
  overrage?: number | string;
  earnings?: number | string;
}

/** Enriched wallet-transaction row. */
export interface ApiWalletTransaction {
  uid?: string;
  description?: string | null;
  transaction_type?: string;
  credits: number | string;
  circuit_uid?: string | null;
  circuit_name?: string | null;
  circuit_version_uid?: string | null;
  circuit_run_uid?: string | null;
  run_state?: string | null;
  is_embed?: boolean;
  tags?: string[];
  created_at?: string;
  updated_at?: string;
  user_uid?: string;
  username?: string | null;
  owner_username?: string | null;
}

/** Saved payment method. */
export interface ApiPaymentMethod {
  uid: string;
  payment_type?: string;
  card_brand?: string | null;
  card_last4?: string | null;
  card_exp_month?: number | null;
  card_exp_year?: number | null;
  is_default?: boolean;
  created_at?: string;
}

/** Credit pack for sale. `product_id` is the Stripe product uid (prod_…). */
export interface ApiCreditPack {
  product_id: string;
  price_id?: string;
  amount_cents: number;
  currency?: string;
  credits: number | string;
  base_price_cents?: number;
  surcharge_cents?: number;
}

/** Result of headless `POST /api/wallets/buy-credits`. */
export interface ApiBuyCreditsResult {
  message?: string;
  credits?: number | string;
  credits_granted?: number | string;
  bonus_granted?: number | string;
}

/** Result of `POST /api/wallets/charges/crypto` (Stripe checkout session). */
export interface ApiCryptoCharge {
  stripe_session_uid?: string;
  redirect_url?: string | null;
}

/** Fetch the user's wallet. A 404 means no wallet row yet — 0 credits. */
export async function getWallet(
  apiBase: string,
  token: string,
): Promise<ApiWallet | null> {
  try {
    return await apiGet<ApiWallet>(apiBase, "/api/user/wallet", token);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
}

/** Page through wallet transactions, optionally filtered by type. */
export async function getWalletTransactions(
  apiBase: string,
  token: string,
  opts: { page?: number; limit?: number; transaction_type?: string } = {},
): Promise<{ transactions: ApiWalletTransaction[]; meta: ApiPaginationMeta }> {
  const params = new URLSearchParams();
  if (opts.page !== undefined) params.set("page", String(opts.page));
  if (opts.limit !== undefined) params.set("limit", String(opts.limit));
  if (opts.transaction_type !== undefined) {
    params.set("transaction_type", opts.transaction_type);
  }
  const qs = params.toString();
  const path = qs ? `/api/wallets/transactions?${qs}` : "/api/wallets/transactions";
  const envelope = await apiGetEnvelope<ApiWalletTransaction[]>(
    apiBase,
    path,
    token,
  );
  return {
    transactions: envelope.payload ?? [],
    meta: (envelope.meta as ApiPaginationMeta | undefined) ?? {},
  };
}

/**
 * Fetch one wallet transaction by uid. The endpoint is own-only: a missing
 * uid and another user's transaction are both 404.
 */
export function getWalletTransaction(
  apiBase: string,
  token: string,
  uid: string,
): Promise<ApiWalletTransaction> {
  return apiGet<ApiWalletTransaction>(
    apiBase,
    `/api/wallets/transactions/${encodeURIComponent(uid)}`,
    token,
  );
}

/** List the user's saved payment methods. */
export function getPaymentMethods(
  apiBase: string,
  token: string,
): Promise<ApiPaymentMethod[]> {
  return apiGet<ApiPaymentMethod[]>(apiBase, "/api/wallets/payment-methods", token);
}

/** List the credit packs available for purchase. */
export function getCreditPacks(
  apiBase: string,
  token: string,
): Promise<ApiCreditPack[]> {
  return apiGet<ApiCreditPack[]>(apiBase, "/api/wallets/buy-credits", token);
}

/** Charge the saved default card for a credit pack. */
export function buyCredits(
  apiBase: string,
  token: string,
  product_id: string,
): Promise<ApiBuyCreditsResult> {
  return apiPost<ApiBuyCreditsResult>(apiBase, "/api/wallets/buy-credits", token, {
    product_id,
  });
}

/** Create a Stripe checkout session for a credit pack (browser fallback). */
export function createCryptoCharge(
  apiBase: string,
  token: string,
  stripe_product_uid: string,
): Promise<ApiCryptoCharge> {
  return apiPost<ApiCryptoCharge>(
    apiBase,
    "/api/wallets/charges/crypto",
    token,
    { stripe_product_uid },
  );
}