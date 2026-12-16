/**
 * Tests for proxy.ts: start a real proxy + mock upstream, verify forwarding,
 * auth injection, streaming, and 401 refresh.
 *
 * @module
 */

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import { createInputOptimizer } from "../src/optimizer.js";
import { startProxy } from "../src/proxy.js";
import type { RequestOptimizer } from "../src/types.js";

/** Start a mock upstream server that records requests. */
function startUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        close: () => server.close(),
      });
    });
    server.on("error", reject);
  });
}

test("proxy: forwards GET request and injects Authorization header", async () => {
  let receivedAuth = "";
  const upstream = await startUpstream((req, res) => {
    receivedAuth = req.headers.authorization ?? "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "test-token-123",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, { ok: true });
      assert.equal(receivedAuth, "Bearer test-token-123");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: strips client Authorization header and uses its own", async () => {
  let receivedAuth = "";
  const upstream = await startUpstream((req, res) => {
    receivedAuth = req.headers.authorization ?? "";
    res.end("ok");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "proxy-token",
      refreshToken: async () => false,
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`, {
        headers: { authorization: "Bearer client-token-should-be-stripped" },
      });
      assert.equal(receivedAuth, "Bearer proxy-token");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: forwards POST body", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`, {
        method: "POST",
        body: JSON.stringify({ message: "hello" }),
        headers: { "content-type": "application/json" },
      });
      assert.equal(receivedBody, '{"message":"hello"}');
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: strips max_tokens from circuit adaptor query requests", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(
        `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "c-test",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      const parsed = JSON.parse(receivedBody);
      assert.equal("max_tokens" in parsed, false, "max_tokens should be stripped");
      assert.equal(parsed.model, "c-test");
      assert.equal(parsed.stream, true);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: does not strip max_tokens from non-adaptor requests", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`, {
        method: "POST",
        body: JSON.stringify({ max_tokens: 100, message: "hi" }),
        headers: { "content-type": "application/json" },
      });
      const parsed = JSON.parse(receivedBody);
      assert.equal(parsed.max_tokens, 100, "max_tokens should NOT be stripped");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: refreshes token on 401 and retries", async () => {
  let requestCount = 0;
  let receivedAuth = "";
  const upstream = await startUpstream((req, res) => {
    requestCount++;
    receivedAuth = req.headers.authorization ?? "";
    if (requestCount === 1) {
      res.statusCode = 401;
      res.end("unauthorized");
    } else {
      res.end("ok");
    }
  });

  let token = "expired-token";
  let refreshCalled = false;

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => token,
      refreshToken: async () => {
        refreshCalled = true;
        token = "fresh-token";
        return true;
      },
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 200);
      assert.equal(requestCount, 2, "should have retried");
      assert.equal(refreshCalled, true, "should have refreshed");
      assert.equal(receivedAuth, "Bearer fresh-token");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: passes 401 through when refresh fails", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "expired-token",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 401);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: streams SSE response chunks", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write("data: chunk1\n\n");
    res.write("data: chunk2\n\n");
    res.end();
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/stream`);
      const text = await res.text();
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      assert.ok(text.includes("chunk1"));
      assert.ok(text.includes("chunk2"));
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: returns 502 when upstream is unreachable", async () => {
  const proxy = await startProxy({
    apiBase: "http://localhost:1", // port 1 should be unreachable
    getAccessToken: () => "tok",
    refreshToken: async () => false,
  });

  try {
    const res = await fetch(`http://localhost:${proxy.port}/api/test`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.ok(body.error, "should have error field");
  } finally {
    proxy.close();
  }
});

test("proxy: forwards response status and headers", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.statusCode = 201;
    res.setHeader("x-custom-header", "custom-value");
    res.end("created");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 201);
      assert.equal(res.headers.get("x-custom-header"), "custom-value");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: onLog callback receives method, path, status", async () => {
  const upstream = await startUpstream((_req, res) => res.end("ok"));
  const logs: Array<{ method: string; path: string; status: number }> = [];

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      onLog: (method, path, status) => logs.push({ method, path, status }),
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].method, "GET");
      assert.equal(logs[0].path, "/api/test");
      assert.equal(logs[0].status, 200);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// Model routing
// ---------------------------------------------------------------------------

test("proxy: routes a family model to the first healthy target", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream((req, res) => {
    seen.push(req.url ?? "");
    if (req.url?.includes("ca-bad")) {
      res.statusCode = 500;
      res.end("nope");
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-bad",
              version_uid: "cv-bad",
              adaptor_uid: "ca-bad",
              model_id: "family/alice/bad",
            },
            {
              circuit_uid: "c-good",
              version_uid: "cv-good",
              adaptor_uid: "ca-good",
              model_id: "family/alice/good",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "data: ok\n\n");
      assert.deepEqual(seen, [
        "/api/circuit-adaptors/ca-bad/query/chat/completions",
        "/api/circuit-adaptors/ca-good/query/chat/completions",
      ]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: fails over when the first target streams an error payload", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream((req, res) => {
    seen.push(req.url ?? "");
    res.setHeader("content-type", "text/event-stream");
    if (req.url?.includes("ca-bad")) {
      res.end('data: {"type":"circuit_execution_error"}\n\n');
      return;
    }
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-bad",
              version_uid: "cv-bad",
              adaptor_uid: "ca-bad",
              model_id: "family/alice/bad",
            },
            {
              circuit_uid: "c-good",
              version_uid: "cv-good",
              adaptor_uid: "ca-good",
              model_id: "family/alice/good",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "data: ok\n\n");
      assert.equal(seen.length, 2);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: returns 400 for an unknown model", async () => {
  const upstream = await startUpstream((_req, res) => res.end("ok"));
  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: { resolve: async () => null },
    });
    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "nope", messages: [] }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error, "unknown_model");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: applies the input optimizer to adaptor query bodies", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      optimizer: {
        name: "test-optimizer",
        optimize: async (body) => {
          const parsed = JSON.parse(body.toString("utf8")) as {
            max_tokens?: number;
          };
          assert.equal(
            parsed.max_tokens,
            undefined,
            "optimizer should see the token-limit-stripped body",
          );
          return {
            body: Buffer.from('{"optimized":true}', "utf8"),
            inputTokensBefore: 100,
            inputTokensAfter: 40,
            frozenInputTokens: 0,
            appliedStages: ["test"],
            changed: true,
          };
        },
      },
    });

    try {
      await fetch(
        `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(receivedBody, '{"optimized":true}');
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: forwards the original body if the optimizer throws", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      optimizer: {
        name: "broken",
        optimize: async () => {
          throw new Error("boom");
        },
      },
    });

    try {
      await fetch(
        `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      const parsed = JSON.parse(receivedBody) as {
        max_tokens?: number;
        messages?: unknown[];
      };
      assert.equal(parsed.max_tokens, undefined);
      assert.equal(parsed.messages?.length, 1);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: sends an adaptor query through llmtrim before the mocked endpoint", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: i,
    name: `user_${i}`,
    email: `user${i}@example.com`,
    status: "ok",
  }));
  const originalBody = JSON.stringify({
    model: "m",
    messages: [
      { role: "user", content: "Analyze these users." },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: JSON.stringify(rows),
      },
    ],
  });

  try {
    const optimizer = createInputOptimizer("llmtrim");
    assert.ok(optimizer);

    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      optimizer,
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
        {
          method: "POST",
          body: originalBody,
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);

      assert.notEqual(receivedBody, "");
      assert.ok(
        Buffer.byteLength(receivedBody, "utf8") <
          Buffer.byteLength(originalBody, "utf8"),
        "mocked endpoint should receive a smaller body after llmtrim",
      );
      assert.ok(
        receivedBody.includes("TOON"),
        "mocked endpoint should see llmtrim's TOON-compressed payload",
      );
      assert.equal(
        receivedBody.includes("Be concise: no preamble"),
        false,
        "input optimizer must not inject output shaping",
      );
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// context optimizer vs llmtrim precedence (#3781)
// ---------------------------------------------------------------------------

test("proxy: contextOptimizer owns the wire bytes — llmtrim never invoked, even on changed:false", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      seen.push(data);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });

  // A live llmtrim would rewrite the body; the spy fails the test if run.
  const llmtrimSpy: RequestOptimizer = {
    name: "llmtrim-spy",
    optimize: async () => {
      throw new Error("llmtrim must not run when contextOptimizer is active");
    },
  };

  const contextOptimizer: RequestOptimizer = {
    name: "mock-context",
    optimize: async (body: Buffer) => {
      const parsed = JSON.parse(body.toString("utf8")) as {
        messages: { content: string }[];
      };
      const marker = parsed.messages[parsed.messages.length - 1]?.content;
      if (marker === "throw") {
        throw new Error("context optimizer exploded");
      }
      if (marker === "rewrite") {
        return {
          body: Buffer.from(body.toString("utf8").replace("rewrite", "REWRITTEN")),
          inputTokensBefore: 100,
          inputTokensAfter: 90,
          frozenInputTokens: 50,
          appliedStages: ["historian"],
          changed: true,
        };
      }
      // Passthrough with changed:false — the proxy must still not fall
      // through to llmtrim (structural else-if, not a value check).
      return {
        body,
        inputTokensBefore: 100,
        inputTokensAfter: 100,
        frozenInputTokens: 100,
        appliedStages: [],
        changed: false,
      };
    },
  };

  const originalFor = (content: string) =>
    JSON.stringify({
      model: "m",
      messages: [
        { role: "system", content: "You are a test." },
        { role: "user", content },
      ],
    });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      optimizer: llmtrimSpy,
      contextOptimizer,
    });

    try {
      const post = (content: string) =>
        fetch(
          `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
          {
            method: "POST",
            body: originalFor(content),
            headers: { "content-type": "application/json" },
          },
        );

      // 1. changed:false → original bytes forwarded verbatim, no llmtrim.
      assert.equal((await post("unchanged")).status, 200);
      assert.equal(seen[0], originalFor("unchanged"));

      // 2. changed:true → the context optimizer's bytes reach upstream.
      assert.equal((await post("rewrite")).status, 200);
      assert.equal(seen[1].includes("REWRITTEN"), true);
      assert.equal(seen[1].includes("rewrite"), false);

      // 3. context optimizer throws → fail-open: original forwarded,
      //    and still no llmtrim fallback.
      assert.equal((await post("throw")).status, 200);
      assert.equal(seen[2], originalFor("throw"));
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});
