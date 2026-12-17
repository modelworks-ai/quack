/**
 * Local HTTP reverse proxy with model routing.
 *
 * Forwards requests to `apiBase`, injecting the user's Bearer token. When a
 * request targets `/router/query`, the `model` field selects a circuit (or a
 * family, which the router resolves to an ordered candidate list) and the
 * request is rewritten to that circuit's adaptor endpoint.
 *
 * @module
 */

import http from "node:http";

import type {
  ProxyHandle,
  ProxyOptions,
  ProxyRouteTarget,
} from "./types.js";

/** Start a local HTTP reverse proxy on a random port (`127.0.0.1`). */
export function startProxy(opts: ProxyOptions): Promise<ProxyHandle> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const startTime = Date.now();
      const debug = (line: string) => {
        if (opts.onDebug) opts.onDebug(line);
      };

      if (opts.onDebug) {
        opts.onDebug(
          `[tcp] ${new Date().toISOString()} ${req.method} ${req.url} from ${req.socket.remoteAddress}:${req.socket.remotePort}`,
        );
      }

      try {
        const incomingUrl = new URL(req.url ?? "/", opts.apiBase);
        const pathName = incomingUrl.pathname;
        const isRouterQuery =
          !!opts.router &&
          req.method === "POST" &&
          /^\/router\/query(?:\/|$)/.test(pathName);
        const isAdaptorQuery =
          req.method === "POST" &&
          (isRouterQuery ||
            /\/api\/circuit-adaptors\/[^/]+\/query/.test(pathName));

        debug(`=== ${new Date().toISOString()} ===`);
        debug(`${req.method} ${req.url}`);
        debug(`content-length: ${req.headers["content-length"] ?? "(none)"}`);
        debug(`transfer-encoding: ${req.headers["transfer-encoding"] ?? "(none)"}`);

        // Read the full body (needed for routing and 401 retries).
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        let body = chunks.length > 0 ? Buffer.concat(chunks) : null;
        debug(`body read: ${body ? body.length + " bytes" : "(empty)"}`);

        // OpenCode sends low output-token defaults that break reasoning models.
        // Strip them so the circuit's own default applies.
        if (isAdaptorQuery && body) {
          try {
            const parsed = JSON.parse(body.toString("utf8"));
            let stripped = false;
            for (const key of [
              "max_tokens",
              "max_completion_tokens",
              "max_output_tokens",
              "maxOutputTokens",
            ]) {
              if (key in parsed) {
                delete parsed[key];
                stripped = true;
              }
            }
            if (stripped) {
              body = Buffer.from(JSON.stringify(parsed), "utf8");
              debug("stripped output token limit from request body");
            }
          } catch {
            // Not JSON — forward as-is.
          }
        }

        // Resolve the route (if this is a router request).
        let routeTargets: ProxyRouteTarget[] = [];
        let targetUrl: URL;
        if (isRouterQuery) {
          const model = extractModel(body);
          if (!model) {
            sendJson(res, 400, {
              error: "invalid_request",
              message: "Missing `model` in request body",
            });
            return;
          }
          const plan = await opts.router!.resolve(model);
          if (!plan) {
            sendJson(res, 400, {
              error: "unknown_model",
              message: `Unknown model '${model}'. Run \`xrouter models list\`.`,
            });
            return;
          }
          if (plan.targets.length === 0) {
            sendJson(res, 503, {
              error: "no_route",
              message: `No available circuit for '${model}'.`,
            });
            return;
          }
          routeTargets = plan.targets;
          targetUrl = buildRouteUrl(opts.apiBase, routeTargets[0], incomingUrl);
          debug(
            `route ${model} → ${routeTargets.map((t) => t.model_id).join(", ")}`,
          );
        } else {
          targetUrl = incomingUrl;
        }

        // Optimize the request body after route selection so the router sees
        // the original model/request shape. Fail open on any optimizer error.
        // The router context optimizer and the llmtrim optimizer are
        // mutually exclusive per body (#3770/#3781): when the context
        // optimizer is active it owns the wire bytes — its shadow store
        // records the exact body it returned, and any further trimming
        // would both bust the provider prompt cache (the body is
        // cache-stable by construction) and desync the store's
        // wire_body_sha from the bytes actually sent.
        let optimizerRequestId: string | null = null;
        // First forwarded response byte (for the upstream timing sidecar).
        let firstByteAt: number | null = null;
        const markTtfb = (): void => {
          if (firstByteAt === null) firstByteAt = Date.now();
        };
        if (isAdaptorQuery && body && opts.contextOptimizer) {
          const optimizeStart = Date.now();
          try {
            const optimized = await opts.contextOptimizer.optimize(body);
            body = Buffer.from(optimized.body);
            optimizerRequestId = optimized.requestId ?? null;
            const elapsed = Date.now() - optimizeStart;
            debug(
              `context optimizer (${opts.contextOptimizer.name}): ` +
                `${optimized.inputTokensBefore} → ${optimized.inputTokensAfter} tokens ` +
                `(frozen ${optimized.frozenInputTokens}), ` +
                `${optimized.changed ? "applied" : "unchanged"} ` +
                `[${optimized.appliedStages.join(", ")}] (${elapsed}ms)`,
            );
          } catch (err) {
            debug(
              `context optimizer (${opts.contextOptimizer.name}) failed, forwarding original: ${
                (err as Error).message
              }`,
            );
          }
        } else if (isAdaptorQuery && body && opts.optimizer) {
          const optimizeStart = Date.now();
          try {
            const optimized = await opts.optimizer.optimize(body);
            body = Buffer.from(optimized.body);
            optimizerRequestId = optimized.requestId ?? null;
            const elapsed = Date.now() - optimizeStart;
            debug(
              `input optimizer (${opts.optimizer.name}): ` +
                `${optimized.inputTokensBefore} → ${optimized.inputTokensAfter} tokens, ` +
                `${optimized.changed ? "applied" : "unchanged"} ` +
                `[${optimized.appliedStages.join(", ")}] (${elapsed}ms)`,
            );
          } catch (err) {
            debug(
              `input optimizer (${opts.optimizer.name}) failed, forwarding original: ${
                (err as Error).message
              }`,
            );
          }
        }

        debug(`→ forwarded to ${targetUrl.href}`);

        // Build forwarded headers — strip client auth + host, inject our own.
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          const lower = key.toLowerCase();
          if (lower === "authorization" || lower === "host") continue;
          headers[key] = Array.isArray(value) ? value.join(", ") : value ?? "";
        }
        headers.authorization = `Bearer ${opts.getAccessToken()}`;
        headers.host = targetUrl.host;
        if (body !== null) headers["content-length"] = String(body.length);

        if (opts.onDebug) {
          debug("--- request headers (incoming) ---");
          for (const [k, v] of Object.entries(req.headers)) {
            const val = Array.isArray(v) ? v.join(", ") : v ?? "";
            const masked =
              k.toLowerCase() === "authorization"
                ? `Bearer ${val.slice(7, 12)}...`
                : val;
            debug(`  ${k}: ${masked}`);
          }
          debug("--- request body ---");
          debug(body ? body.toString("utf8").slice(0, 2000) : "(empty)");
        }

        // Forward. For family routes, try candidates in order on pre-stream
        // failures (connection errors, 429/5xx, or an error SSE payload).
        let upstream: Response | null = null;
        let usedTarget: ProxyRouteTarget | null = null;
        let bodyReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let firstChunk: Uint8Array | null = null;

        const attempts: Array<ProxyRouteTarget | null> =
          routeTargets.length > 0 ? routeTargets : [null];

        for (let i = 0; i < attempts.length; i++) {
          const target = attempts[i];
          if (target) {
            targetUrl = buildRouteUrl(opts.apiBase, target, incomingUrl);
          }
          const isLast = i === attempts.length - 1;

          try {
            let candidate = await fetch(targetUrl, {
              method: req.method,
              headers,
              body: body ?? undefined,
            });

            if (candidate.status === 401) {
              debug("--- 401 received, refreshing token and retrying ---");
              const refreshed = await opts.refreshToken();
              if (refreshed) {
                headers.authorization = `Bearer ${opts.getAccessToken()}`;
                candidate = await fetch(targetUrl, {
                  method: req.method,
                  headers,
                  body: body ?? undefined,
                });
              }
            }

            // Retryable upstream status for family routes.
            if (
              target &&
              !isLast &&
              (candidate.status === 429 || candidate.status >= 500)
            ) {
              debug(
                `--- ${target.model_id} returned ${candidate.status}, trying next ---`,
              );
              await candidate.body?.cancel().catch(() => {});
              opts.router?.report?.(target.circuit_uid, false);
              continue;
            }

            // Peek at the first chunk so an SSE error payload can fail over.
            if (target && !isLast && candidate.body && candidate.status < 400) {
              const reader = candidate.body.getReader();
              const first = await reader.read();
              const text = first.done
                ? ""
                : new TextDecoder().decode(first.value);
              if (!first.done && isUpstreamErrorPayload(text)) {
                debug(
                  `--- ${target.model_id} returned an error payload, trying next ---`,
                );
                await reader.cancel().catch(() => {});
                opts.router?.report?.(target.circuit_uid, false);
                continue;
              }
              bodyReader = reader;
              firstChunk = first.done ? null : first.value;
            }

            upstream = candidate;
            usedTarget = target;
            break;
          } catch (err) {
            if (target) opts.router?.report?.(target.circuit_uid, false);
            if (isLast) throw err;
            debug(
              `--- ${target?.model_id ?? "upstream"} failed: ${(err as Error).message}; trying next ---`,
            );
          }
        }

        if (!upstream) {
          throw new Error("No upstream available");
        }
        if (usedTarget) {
          opts.router?.report?.(usedTarget.circuit_uid, upstream.status < 400);
        }

        // Forward response status + headers.
        res.statusCode = upstream.status;
        for (const [key, value] of upstream.headers) {
          if (
            key.toLowerCase() === "content-type" &&
            isAdaptorQuery &&
            value.includes("application/stream+json")
          ) {
            res.setHeader(key, "text/event-stream; charset=utf-8");
            continue;
          }
          res.setHeader(key, value);
        }

        const runUid = upstream.headers.get("x-circuit-run-uid");
        const onRunComplete = opts.onRunComplete;

        if (opts.onDebug) {
          const elapsed = Date.now() - startTime;
          debug(`--- response ${upstream.status} (${elapsed}ms) ---`);
          debug("--- response headers ---");
          for (const [k, v] of upstream.headers) {
            debug(`  ${k}: ${v}`);
          }
        }

        const finish = () => {
          if (runUid && onRunComplete) onRunComplete(runUid);
          const onUpstreamComplete = opts.onUpstreamComplete;
          if (onUpstreamComplete && isAdaptorQuery) {
            onUpstreamComplete({
              ttfbMs: firstByteAt !== null ? firstByteAt - startTime : null,
              totalMs: Date.now() - startTime,
              runUid,
              requestId: optimizerRequestId,
              status: upstream.status,
            });
          }
        };

        // Stream the response body (SSE, NDJSON, JSON).
        const reader =
          bodyReader ?? (upstream.body ? upstream.body.getReader() : null);
        if (reader) {
          if (opts.onDebug) {
            let bodyBytes = 0;
            let debugBody = "";
            const decoder = new TextDecoder();
            const pump = async () => {
              try {
                if (firstChunk) {
                  bodyBytes += firstChunk.length;
                  debugBody += decoder.decode(firstChunk, { stream: true });
                  markTtfb();
                  res.write(firstChunk);
                }
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  bodyBytes += value.length;
                  if (debugBody.length < 2000) {
                    debugBody += decoder.decode(value, { stream: true });
                  }
                  markTtfb();
                  res.write(value);
                }
                res.end();
              } catch (err) {
                debug(`--- stream error: ${(err as Error).message} ---`);
                if (!res.writableEnded) res.end();
              }
              debug(`--- response body (${bodyBytes} bytes) ---`);
              debug(debugBody.slice(0, 2000) + (bodyBytes > 2000 ? "..." : ""));
              const totalMs = Date.now() - startTime;
              debug(
                `=== END ${req.method} ${req.url} ${upstream!.status} (${totalMs}ms) ===\n`,
              );
              finish();
            };
            void pump();
          } else {
            const pumpPlain = async () => {
              try {
                if (firstChunk) {
                  markTtfb();
                  res.write(firstChunk);
                }
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  markTtfb();
                  res.write(value);
                }
                res.end();
              } catch {
                if (!res.writableEnded) res.end();
              }
              finish();
            };
            void pumpPlain();
          }
        } else {
          markTtfb();
          res.end();
          if (opts.onDebug) {
            debug("--- response body (empty) ---");
            const totalMs = Date.now() - startTime;
            debug(
              `=== END ${req.method} ${req.url} ${upstream.status} (${totalMs}ms) ===\n`,
            );
          }
          finish();
        }

        opts.onLog?.(req.method ?? "?", targetUrl.pathname, upstream.status);
      } catch (err) {
        debug(`--- proxy error: ${(err as Error).message} ---`);
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: "proxy_error",
            message: (err as Error).message,
          });
        }
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || (typeof addr === "object" && !("port" in addr))) {
        reject(new Error("Could not bind proxy port"));
        return;
      }
      const port = (addr as { port: number }).port;
      resolve({ port, close: () => server.close() });
    });

    server.on("error", reject);
  });
}

function extractModel(body: Buffer | null): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown };
    return typeof parsed.model === "string" && parsed.model.length > 0
      ? parsed.model
      : null;
  } catch {
    return null;
  }
}

function buildRouteUrl(
  apiBase: string,
  target: ProxyRouteTarget,
  incoming: URL,
): URL {
  const tail = incoming.pathname.replace(/^\/router\/query/, "");
  const url = new URL(
    `/api/circuit-adaptors/${target.adaptor_uid}/query${tail}`,
    apiBase,
  );
  url.search = incoming.search;
  return url;
}

/** Detect the circuit platform's error payloads inside an SSE stream. */
function isUpstreamErrorPayload(text: string): boolean {
  return (
    text.includes('"type":"circuit_execution_error"') ||
    text.includes('"status":"exception"') ||
    text.includes('data: {"error"')
  );
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}