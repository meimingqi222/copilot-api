import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import { clearModelCooldownsForConnection } from "~/lib/model-cooldown"
import {
  __resetProviderConnectionsForTest,
  createConnection,
  upsertProviderConnection,
  managedConnectionFromInput,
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
  clearModelCooldownsForConnection("openkodo-primary")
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

test.each([
  "eof",
  "done",
  "empty-stop",
  "inline-error",
  "partial",
  "tool-only",
  "content-filter",
])("OpenKodo chat stream: %s only fails over before output", async (ending) => {
  const model = "deepseek-v4.1-flash"
  const primary = managedConnectionFromInput({
    id: "openkodo-primary",
    name: "OpenKodo primary",
    provider: "openkodo",
    credentials: { apiKey: "ok_live_primary_test" },
  })
  upsertProviderConnection({
    ...primary,
    baseUrl: "https://primary.example.test/v1",
    priority: -1,
    models: [
      {
        publicId: model,
        upstreamId: "primary-sku",
        endpoints: ["chat"],
        enabled: true,
      },
    ],
  })
  const requests: Array<string> = []
  const chunk = (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: "reply", choices: [{ index: 0, delta, finish_reason }] })}`
  globalThis.fetch = mock((url: string) => {
    const host = new URL(url).hostname
    requests.push(host)
    if (host !== "primary.example.test")
      return sse([
        chunk({ content: "backup answer" }, "stop"),
        "",
        "data: [DONE]",
        "",
        "",
      ])
    const frames = [chunk({ role: "assistant", content: "" })]
    if (ending === "partial") frames.push(chunk({ content: "partial answer" }))
    if (ending === "tool-only")
      frames.push(
        chunk(
          {
            tool_calls: [
              {
                index: 0,
                id: "call_x",
                type: "function",
                function: { name: "lookup", arguments: "{}" },
              },
            ],
          },
          "tool_calls",
        ),
      )
    if (ending === "content-filter") frames.push(chunk({}, "content_filter"))
    if (ending === "empty-stop") frames.push(chunk({}, "stop"))
    if (ending === "done") frames.push("data: [DONE]")
    if (ending === "inline-error")
      frames.push(
        'data: {"error":{"code":503,"message":"temporarily unavailable"}}',
      )
    return sse([...frames.flatMap((frame) => [frame, ""]), ""])
  }) as unknown as typeof fetch

  const request = () =>
    server.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
  const response = await request()
  const text = await response.text()
  expect(response.status).toBe(200)
  if (ending === "partial") {
    expect(requests).toEqual(["primary.example.test"])
    expect(text).toContain("partial answer")
    expect(text).toContain("upstream_stream_incomplete")
    expect(text).not.toContain("data: [DONE]")
    const retry = await request()
    expect(await retry.text()).toContain("backup answer")
    expect(requests).toEqual(["primary.example.test", "api.openkodo.test"])
  } else if (ending === "tool-only" || ending === "content-filter") {
    expect(requests).toEqual(["primary.example.test"])
    expect(text).toContain(ending === "tool-only" ? "call_x" : "content_filter")
    expect(text).toContain("data: [DONE]")
  } else {
    expect(requests).toEqual(["primary.example.test", "api.openkodo.test"])
    expect(text).toContain("backup answer")
    expect(text).not.toContain('"role":"assistant","content":""')
    expect(text).toContain("data: [DONE]")
  }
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
