import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import {
  __resetProviderConnectionsForTest,
  createConnection,
} from "~/lib/provider-connections"
import { statsStore } from "~/lib/stats-store"
import { server } from "~/server"

/**
 * A stream the upstream cut short must not look like a finished answer.
 *
 * OpenKodo (and other flaky upstreams) sometimes close the connection
 * mid-answer: the response is 200, some content arrived, and then the stream
 * ends without a finish reason and without the upstream's `[DONE]`. Sending
 * our own `[DONE]` in that case tells the client the answer is complete, and
 * the client keeps the truncated answer as if it were whole.
 */
const originalFetch = globalThis.fetch

beforeEach(async () => {
  statsStore.clearUsageStatsForTest()
  resetProtectedRouteGuardForTest()
  __resetProviderConnectionsForTest()
  await createConnection({
    id: "openkodo-conn",
    name: "openkodo",
    protocol: "openai-compatible",
    baseUrl: "https://api.openkodo.test/v1",
    credentials: [{ id: "cred-1", value: "ok_live_test", authMode: "bearer" }],
    models: [
      {
        publicId: "deepseek-v4.1-flash",
        upstreamId: "deepseek-v4.1-flash",
        endpoints: ["chat"],
        enabled: true,
      },
    ],
  })
})

afterEach(() => {
  statsStore.clearUsageStatsForTest()
  globalThis.fetch = originalFetch
  __resetProviderConnectionsForTest()
})

function sse(lines: Array<string>): Response {
  return new Response(lines.join("\n"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

test("a stream cut short ends with an error frame instead of [DONE]", async () => {
  globalThis.fetch = mock(() =>
    sse([
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"}}]}',
      "",
      "",
    ]),
  ) as unknown as typeof fetch

  const res = await server.request("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  const text = await res.text()

  // The content that did arrive is forwarded.
  expect(text).toContain("partial")
  // The turn is not declared complete.
  expect(text).not.toContain("data: [DONE]")
  expect(text).toContain("upstream_stream_incomplete")
})

test("a stream the upstream finished ends with [DONE]", async () => {
  globalThis.fetch = mock(() =>
    sse([
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"whole"}}]}',
      "",
      "",
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "",
      "",
      "data: [DONE]",
      "",
      "",
    ]),
  ) as unknown as typeof fetch

  const res = await server.request("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  const text = await res.text()

  expect(text).toContain("whole")
  expect(text).toContain("data: [DONE]")
  expect(text).not.toContain("upstream_stream_incomplete")
})

test("a stream that ends after a finish reason is complete even without [DONE]", async () => {
  // Some upstreams close the connection instead of sending the terminator.
  globalThis.fetch = mock(() =>
    sse([
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"whole"}}]}',
      "",
      "",
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "",
      "",
    ]),
  ) as unknown as typeof fetch

  const res = await server.request("/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  const text = await res.text()

  expect(text).toContain("data: [DONE]")
  expect(text).not.toContain("upstream_stream_incomplete")
})
