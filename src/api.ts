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