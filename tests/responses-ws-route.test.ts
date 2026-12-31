import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import { bunWebsocket } from "~/lib/bun-websocket"
import { listTestAccounts as listAccounts } from "./helpers/set-accounts"
import { logStore } from "~/lib/log-store"
import {
  removeProviderConnection,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import { initializeSystemConfig } from "~/lib/system-config"
import {
  clearTraceBusForTest,
  recentTraces,
  subscribeTrace,
} from "~/lib/trace-bus"
import { performanceContext } from "~/lib/upstream-performance"

import { sendText } from "~/routes/responses/ws-pump"
import { server } from "~/server"
import { clearStatelessTranscriptsForTest } from "~/services/protocols/openai-responses-transcript"

import { setTestAccounts } from "./helpers/set-accounts"
import { loopbackTest } from "./helpers/loopback-test"

const originalFetch = globalThis.fetch
const originalAccounts = listAccounts()
const originalModels = state.models
const originalApiKey = state.legacyApiKey
const originalVsCodeVersion = state.vsCodeVersion
const originalAccountType = state.accountType
const originalUsers = state.users
const originalRedaction = process.env.UPSTREAM_REDACTION

beforeEach(() => {
  resetProtectedRouteGuardForTest()
  resetAdaptiveRateLimiterForTest()
  logStore.clearForTest()
  clearTraceBusForTest()
  statsStore.clearUsageStatsForTest()
  setTestAccounts([
    {
      id: "test-account-id",
      label: "test",
      provider: "copilot",
      credentials: { githubToken: "gh-test-token" },
      runtimeState: { copilotToken: "test-token" },
      enabled: true,
      priority: 0,
      isExhausted: false,
      createdAt: Date.now(),
    },
  ])
  state.vsCodeVersion = "1.0.0"
  state.accountType = "individual"
  state.legacyApiKey = undefined
  state.users = []
  state.models = {
    object: "list",
    data: [
      {
        id: "gpt-responses",
        object: "model",
        name: "GPT Responses",
        preview: false,
        vendor: "OpenAI",
        version: "1",
        model_picker_enabled: true,
        supported_endpoints: ["/responses"],
        capabilities: {
          family: "gpt-5",
          object: "capabilities",
          supports: {},
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
    ],
  }
})

afterEach(() => {
  clearTraceBusForTest()
  globalThis.fetch = originalFetch
  setTestAccounts(originalAccounts)
  state.models = originalModels
  state.legacyApiKey = originalApiKey
  state.vsCodeVersion = originalVsCodeVersion
  state.accountType = originalAccountType
  state.users = originalUsers
  if (originalRedaction === undefined) delete process.env.UPSTREAM_REDACTION
  else process.env.UPSTREAM_REDACTION = originalRedaction
  initializeSystemConfig({ save: () => {}, onChange: () => {} })
})

loopbackTest.each([false, true])(
  "WS /responses supports sequential response.create requests (redaction=%s)",
  async (redaction) => {
    process.env.UPSTREAM_REDACTION = JSON.stringify({ enabled: redaction })
    initializeSystemConfig({ save: () => {}, onChange: () => {} })
    const firstInput = "/home/ws-user/first DB_PASSWORD=privateValue123"
    const secondInput = "/home/ws-user/second DB_PASSWORD=privateValue123"
    state.legacyApiKey = "secret"
    const finalTraceIds: string[] = []
    const unsubscribe = subscribeTrace(({ entry, phase }) => {
      if (phase === "final") finalTraceIds.push(entry.requestId)
    })

    const fetchMock = mock((_url: string, opts: { body?: string }) => {
      expect(performanceContext()).toBeDefined()
      const payload = JSON.parse(opts.body ?? "{}") as {
        model?: string
        input?: string
      }
      if (redaction) {
        expect(opts.body).not.toContain("ws-user")
        expect(opts.body).not.toContain("privateValue123")
        expect(opts.body).toContain("/home/user0_")
        expect(opts.body).toContain("{{SECRET_")
      }

      return {
        ok: true,
        json: () => ({
          id: crypto.randomUUID(),
          object: "response",
          model: payload.model ?? "gpt-responses",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: payload.input ?? "ok" }],
            },
          ],
          output_text: payload.input ?? "ok",
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
            context_window: { used_tokens: 55000, max_tokens: 200000 },
          },
        }),
        text: () => Promise.resolve(""),
        status: 200,
      }
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })

    const { ws, queue } = await openSocket(
      `ws://localhost:${appServer.port}/responses`,
      { Authorization: "Bearer secret" },
    )

    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: firstInput,
          // The mock answers with a whole JSON response.
          stream: false,
        },
      }),
    )
    const firstEvent = JSON.parse(await queue.next()) as {
      type: string
      response: { object: string; output_text: string; usage: unknown }
    }
    expect(firstEvent.type).toBe("response.completed")
    const first = firstEvent.response
    expect(first.object).toBe("response")
    expect(first.output_text).toBe(firstInput)
    expect(first.usage).toEqual({
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
    })

    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: secondInput,
          // The mock answers with a whole JSON response.
          stream: false,
        },
      }),
    )
    const second = (
      JSON.parse(await queue.next()) as {
        response: { object: string; output_text: string }
      }
    ).response
    expect(second.object).toBe("response")
    expect(second.output_text).toBe(secondInput)

    await waitFor(
      () =>
        logStore
          .query({ endpoint: "responses", limit: 10 })
          .entries.filter((entry) => entry.method === "WS").length === 2,
    )
    const turns = logStore
      .query({ endpoint: "responses", limit: 10 })
      .entries.filter((entry) => entry.method === "WS")
    expect(new Set(turns.map((entry) => entry.requestId)).size).toBe(2)
    expect(turns[0]?.parentRequestId).toBeDefined()
    expect(turns[0]?.parentRequestId).toBe(turns[1]?.parentRequestId)
    for (const turn of turns) {
      expect(turn.model).toBe("gpt-responses")
      expect(turn.outcome).toBe("success")
      expect(turn.attempts?.length).toBeGreaterThan(0)
      expect(turn.totalTokens).toBe(2)
      const trace = recentTraces().find(
        (entry) => entry.requestId === turn.requestId,
      )
      expect(trace).toBeDefined()
      expect(trace?.inFlight).toBe(false)
      expect(trace?.outcome).toBe("success")
      expect(trace?.statusCode).toBe(200)
      expect(finalTraceIds.filter((id) => id === turn.requestId)).toHaveLength(
        1,
      )
    }

    unsubscribe()
    ws.close()
  },
)

test("WS /v1/responses handshake requires API key middleware", async () => {
  state.legacyApiKey = "secret"

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    }),
  )

  expect(response.status).toBe(401)
})

loopbackTest(
  "WS /v1/responses queues concurrent response.create requests in order",
  async () => {
    const receivedInputs: Array<string> = []
    let inFlightUpstream = 0
    let maxConcurrentUpstream = 0
    const fetchMock = mock(async (_url: string, opts: { body?: string }) => {
      const payload = JSON.parse(opts.body ?? "{}") as { input?: string }
      const input = typeof payload.input === "string" ? payload.input : ""
      receivedInputs.push(input)
      inFlightUpstream += 1
      maxConcurrentUpstream = Math.max(maxConcurrentUpstream, inFlightUpstream)
      await Bun.sleep(80)
      inFlightUpstream -= 1
      return new Response(
        [
          'data: {"type":"response.created","response":{"id":"resp_123","model":"gpt-responses","status":"in_progress"}}',
          "",
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_123",
              object: "response",
              model: "gpt-responses",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: input }],
                },
              ],
              output_text: input,
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      )
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })

    const { ws, queue } = await openSocket(
      `ws://localhost:${appServer.port}/v1/responses`,
    )

    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: "first",
          stream: true,
        },
      }),
    )

    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: "second",
        },
      }),
    )

    const completedTexts: Array<string> = []
    const errors: Array<unknown> = []

    for (let i = 0; i < 12 && completedTexts.length < 2; i += 1) {
      const message = JSON.parse(await queue.next(4_000)) as {
        type?: string
        error?: {
          code?: string
        }
        response?: {
          output_text?: string
        }
      }

      if (message.type === "error") errors.push(message.error)

      if (message.type === "response.completed") {
        completedTexts.push(message.response?.output_text ?? "")
      }
    }

    expect(errors).toEqual([])
    expect(completedTexts).toEqual(["first", "second"])
    expect(receivedInputs).toEqual(["first", "second"])
    expect(maxConcurrentUpstream).toBe(1)

    await waitFor(
      () =>
        recentTraces().filter(
          (entry) => entry.method === "WS" && entry.inFlight === false,
        ).length >= 2,
    )
    const wsTraces = recentTraces().filter((entry) => entry.method === "WS")
    expect(wsTraces).toHaveLength(2)
    expect(wsTraces.map((entry) => entry.outcome)).toEqual([
      "success",
      "success",
    ])

    ws.close()
  },
)

loopbackTest.each([422, 500, 503])(
  "WS /v1/responses forwards upstream errors as error events (status=%i)",
  async (status) => {
    const fetchMock = mock(
      () =>
        new Response("upstream failed", {
          status,
          ...(status >= 500 ? { headers: { "Retry-After": "17" } } : {}),
        }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })

    const { ws, queue } = await openSocket(
      `ws://localhost:${appServer.port}/v1/responses`,
    )

    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: "hi",
        },
      }),
    )

    const message = JSON.parse(await queue.next()) as {
      type: string
      status: number
      headers?: Record<string, string>
      error: {
        code: string
        message: string
        type: string
      }
    }

    expect(message.type).toBe("error")
    expect(message.status).toBe(status)
    expect(message.error.code).toBe(String(status))
    expect(message.error.type).toBe(status >= 500 ? "server_error" : "error")
    expect(message.error.message).toContain("upstream failed")
    expect(message.headers?.["Retry-After"]).toBe(
      status >= 500 ? "17" : undefined,
    )

    await waitFor(() =>
      recentTraces().some((entry) => entry.inFlight === false),
    )
    expect(recentTraces()[0]?.outcome).toBe("failed")
    expect(recentTraces()[0]?.statusCode).toBe(status)

    if (status >= 500) {
      ws.send(
        JSON.stringify({
          type: "response.create",
          response: {
            model: "gpt-responses",
            input: "retry while cooling down",
          },
        }),
      )
      const retry = JSON.parse(await queue.next()) as typeof message
      expect(retry.status).toBe(429)
      expect(retry.error.code).toBe("rate_limit_exceeded")
      const seconds = Number(retry.headers?.["Retry-After"])
      expect(seconds).toBeGreaterThan(0)
      expect(seconds).toBeLessThanOrEqual(17)
    }

    if (status === 422) {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            id: "resp_after_error",
            object: "response",
            model: "gpt-responses",
            status: "completed",
            output: [],
            output_text: "ok",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
          { headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch
      ws.send(
        JSON.stringify({
          type: "response.create",
          response: {
            model: "gpt-responses",
            input: "try again",
            stream: false,
          },
        }),
      )
      const next = JSON.parse(await queue.next()) as {
        type: string
        response: { status: string; id: string }
      }
      expect(next.type).toBe("response.completed")
      expect(next.response.status).toBe("completed")
      expect(next.response.id).toBe("resp_after_error")
    }

    ws.close()
  },
)

loopbackTest(
  "WS /v1/responses logs an active turn as cancelled on client close",
  async () => {
    let releaseUpstream: (() => void) | undefined
    let upstreamSignal: AbortSignal | undefined
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve
    })
    const fetchMock = mock(async (_url: unknown, options?: RequestInit) => {
      upstreamSignal = options?.signal ?? undefined
      await upstreamGate
      return new Response(
        JSON.stringify({ id: "late", model: "gpt-responses", output: [] }),
        { headers: { "content-type": "application/json" } },
      )
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const { ws } = await openSocket(
      `ws://localhost:${appServer.port}/v1/responses`,
    )
    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: "cancel me",
          stream: false,
        },
      }),
    )
    ws.send(
      JSON.stringify({
        type: "response.create",
        response: {
          model: "gpt-responses",
          input: "queued behind the cancelled turn",
          stream: false,
        },
      }),
    )
    await waitFor(() => fetchMock.mock.calls.length > 0)
    ws.close()

    await waitFor(() =>
      logStore
        .query({ endpoint: "responses", outcome: "cancelled", limit: 10 })
        .entries.some(
          (entry) => entry.method === "WS" && entry.statusCode === 499,
        ),
    )
    const cancelledTrace = recentTraces().find((entry) => entry.method === "WS")
    expect(cancelledTrace?.inFlight).toBe(false)
    expect(cancelledTrace?.outcome).toBe("cancelled")
    expect(cancelledTrace?.statusCode).toBe(499)
    expect(upstreamSignal?.aborted).toBe(true)
    const lateUpdates: unknown[] = []
    const unsubscribe = subscribeTrace(({ entry, phase }) => {
      if (entry.requestId === cancelledTrace?.requestId && phase !== "final")
        lateUpdates.push(entry)
    })
    try {
      releaseUpstream?.()
      await Bun.sleep(50)
      expect(lateUpdates).toHaveLength(0)
      expect(
        recentTraces().find(
          (entry) => entry.requestId === cancelledTrace?.requestId,
        ),
      ).toEqual(cancelledTrace)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      // The queued turn is dropped on close, never started or traced.
      expect(
        recentTraces().filter((entry) => entry.method === "WS"),
      ).toHaveLength(1)
    } finally {
      releaseUpstream?.()
      unsubscribe()
    }
  },
)

loopbackTest(
  "WS /v1/responses retries a truncated pre-output stream over HTTP",
  async () => {
    const fetchMock = mock(
      () =>
        new Response(
          [
            'data: {"type":"response.created","response":{"id":"resp_truncated","status":"in_progress"}}',
            "",
            'data: {"type":"response.output_item.added","item":{"type":"reasoning","summary":[]}}',
            "",
            'data: {"type":"response.reasoning_summary_part.added","part":{"type":"summary_text","text":""}}',
            "",
            "data: [DONE]",
            "",
          ].join("\n"),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const { ws, queue } = await openSocket(
      `ws://localhost:${appServer.port}/v1/responses`,
    )

    ws.send(
      JSON.stringify({
        type: "response.create",
        response: { model: "gpt-responses", input: "hi", stream: true },
      }),
    )

    const message = JSON.parse(await queue.next()) as {
      type?: string
      error?: { message?: string }
    }
    expect(message.type).toBe("error")
    expect(message.error?.message).toContain(
      "without a terminal response event",
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
    ws.close()
  },
)

function setupChatEndpoint() {
  // Only an endpoint (non-account) connection carries this model.
  setTestAccounts([])
  upsertProviderConnection({
    id: "endpoint-ws",
    name: "endpoint-ws",
    baseUrl: "https://endpoint.invalid/v1",
    protocol: "openai-compatible",
    enabled: true,
    priority: 10,
    weight: 1,
    createdAt: 1,
    credentials: [
      {
        id: "endpoint-ws-key",
        authMode: "bearer",
        value: "fake",
        enabled: true,
        status: "ready",
        createdAt: 1,
      },
    ],
    models: [
      {
        publicId: "endpoint-model",
        upstreamId: "vendor/endpoint-model-v2",
        enabled: true,
        // Declared, but openai-compatible has no Responses method: the turn
        // must be translated to Chat rather than sent to a missing method.
        endpoints: ["chat", "responses"],
      },
    ],
  })
}
// A Chat completion id can be a constant, whitespace or an upstream session id.
// Each terminal Responses id must still identify exactly one replayable turn.
loopbackTest(
  "WS translated tool turns keep distinct replayable histories",
  async () => {
    setupChatEndpoint()
    const sent: string[] = []
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      sent.push(String(init?.body))
      const tool = {
        index: 0,
        id: "call_" + sent.length,
        type: "function",
        function: { name: "inspect", arguments: "{}" },
      }
      const chunk = {
        id: "shared",
        model: "endpoint-model",
        object: "chat.completion.chunk",
        created: 1,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", tool_calls: [tool] },
            finish_reason: "tool_calls",
          },
        ],
      }
      return new Response(
        "data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    }) as unknown as typeof fetch
    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const { ws, queue } = await openSocket(
      `ws://localhost:${appServer.port}/v1/responses`,
    )
    const turn = async (input: unknown, previous_response_id?: string) => {
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "endpoint-model",
          store: false,
          input,
          previous_response_id,
          tools: [
            {
              type: "function",
              name: "inspect",
              parameters: { type: "object", properties: {} },
            },
          ],
        }),
      )
      let created = ""
      for (;;) {
        const frame = JSON.parse(await queue.next()) as {
          type: string
          response?: { id: string }
          error?: { message: string }
        }
        if (frame.type === "error") throw new Error(frame.error?.message)
        if (frame.type === "response.created") created = frame.response!.id
        if (frame.type === "response.completed") {
          expect(frame.response!.id).toBe(created)
          return created
        }
      }
    }
    const output = (n: number, text: string) => [
      { type: "function_call_output", call_id: "call_" + n, output: text },
    ]
    try {
      const first = await turn("initial question")
      const second = await turn(output(1, "result one"), first)
      const third = await turn(output(2, "result two"), second)
      expect(sent[2]).toContain("initial question")
      expect(sent[2]).toContain("result one")
      expect(sent[2]).toContain("result two")
      expect(sent[2].match(/"role":"tool"/g)).toHaveLength(2)
      expect(new Set([first, second, third]).size).toBe(3)
      const branch = await turn(output(1, "branch"), first)
      expect(sent[3]).not.toContain("result two")
      expect(sent[3]).toContain("initial question")
      // Simulate eviction while the client is running a command. Only an id
      // acknowledged on this socket is evidence of lost server state.
      clearStatelessTranscriptsForTest()
      for (const [id, status] of [
        [branch, 503],
        ["resp_foreign", 400],
      ] as const) {
        ws.send(
          JSON.stringify({
            type: "response.create",
            model: "endpoint-model",
            store: false,
            previous_response_id: id,
            input: output(4, "result four"),
          }),
        )
        const frame = JSON.parse(await queue.next())
        expect(frame).toMatchObject({
          type: "error",
          status,
          error: {
            code: "previous_response_not_found",
            param: "previous_response_id",
          },
        })
        expect(frame.error.retryable === true).toBe(status === 503)
      }
      expect(sent).toHaveLength(4)
      await turn([
        { role: "user", content: "initial question" },
        {
          type: "function_call",
          call_id: "call_4",
          name: "inspect",
          arguments: "{}",
        },
        ...output(4, "result four"),
      ])
      expect(sent[4]).toContain("result four")
      expect(sent[4]).toContain("initial question")
    } finally {
      ws.close()
      removeProviderConnection("endpoint-ws")
    }
  },
)

loopbackTest(
  "WS /v1/responses serves a model routed to an endpoint connection",
  async () => {
    setupChatEndpoint()
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "endpoint-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const fetchMock = mock(
      (_url: string, _init?: RequestInit) =>
        new Response(
          chunk({ role: "assistant", content: "hello" }, null)
            + chunk({}, "stop")
            + "data: [DONE]\\n\\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      using appServer = Bun.serve({
        port: 0,
        fetch: server.fetch,
        websocket: bunWebsocket,
      })
      const { ws, queue } = await openSocket(
        `ws://localhost:${appServer.port}/v1/responses`,
      )
      ws.send(
        JSON.stringify({
          type: "response.create",
          // Like Codex, no `stream`: the socket implies it.
          response: { model: "endpoint-model", input: "hi" },
        }),
      )
      const types: Array<string> = []
      const frames: Array<Record<string, unknown>> = []
      for (;;) {
        const message = JSON.parse(await queue.next()) as {
          type: string
          error?: { message?: string }
        } & Record<string, unknown>
        types.push(message.type)
        frames.push(message)
        if (message.type === "error") throw new Error(message.error?.message)
        if (message.type === "response.completed") break
      }
      expect(types).toContain("response.output_text.delta")
      // The translated Chat stream still names the item its deltas belong to.
      const added = frames.find(
        (frame) => frame.type === "response.output_item.added",
      )
      const delta = frames.find(
        (frame) => frame.type === "response.output_text.delta",
      )
      expect((added?.item as { id?: string } | undefined)?.id).toBeDefined()
      expect(delta?.item_id).toBe(
        (added?.item as { id?: string } | undefined)?.id,
      )
      expect(delta?.content_index).toBe(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      // The connection's own mapping names the upstream model.
      const sent = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as {
        model: string
        stream?: boolean
      }
      expect(sent.model).toBe("vendor/endpoint-model-v2")
      expect(sent.stream).toBe(true)
      // The usage row names its connection, so the performance table groups
      // it under that connection rather than a bare protocol bucket.
      const { byProvider } = await statsStore.getPerformanceInRange({
        startMs: 0,
        endMs: Date.now() + 1_000,
      })
      expect(byProvider.map((row) => row.provider)).toEqual([
        "connection:endpoint-ws",
      ])
      ws.close()
    } finally {
      removeProviderConnection("endpoint-ws")
    }
  },
)

loopbackTest(
  "WS /v1/responses turns an untyped bare error frame into a typed error event",
  async () => {
    setTestAccounts([])
    upsertProviderConnection({
      id: "openkodo-bare-error",
      name: "openkodo-bare-error",
      baseUrl: "https://openkodo.invalid/v1",
      protocol: "openai-responses-compatible",
      enabled: true,
      priority: 0,
      weight: 1,
      createdAt: 1,
      credentials: [
        {
          id: "openkodo-bare-error-key",
          authMode: "bearer",
          value: "fake",
          enabled: true,
          status: "ready",
          createdAt: 1,
        },
      ],
      models: [
        {
          publicId: "bare-error-model",
          upstreamId: "bare-error-model-1214",
          enabled: true,
          endpoints: ["responses"],
        },
      ],
    })
    const bareFrame = `data: ${JSON.stringify({
      error: {
        message: "provider overloaded",
        type: "server_error",
        code: 503,
      },
    })}\n\n`
    const fetchMock = mock(
      () =>
        new Response(bareFrame, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      using appServer = Bun.serve({
        port: 0,
        fetch: server.fetch,
        websocket: bunWebsocket,
      })
      const { ws, queue } = await openSocket(
        `ws://localhost:${appServer.port}/v1/responses`,
      )
      ws.send(
        JSON.stringify({
          type: "response.create",
          response: { model: "bare-error-model", input: "hi" },
        }),
      )
      const message = JSON.parse(await queue.next()) as {
        type?: string
        status?: number
        error?: { message?: string; code?: string | number }
      }
      expect(message.type).toBe("error")
      expect(message.status).toBe(503)
      expect(message.error?.message).toBe("provider overloaded")
      expect(message.error?.code).toBe("503")
      ws.close()
    } finally {
      removeProviderConnection("openkodo-bare-error")
    }
  },
)

loopbackTest(
  "WS /v1/responses fills missing item_id on a Responses-compatible stream",
  async () => {
    setTestAccounts([])
    upsertProviderConnection({
      id: "endpoint-ws-responses",
      name: "endpoint-ws-responses",
      baseUrl: "https://endpoint-ws-responses.invalid/v1",
      protocol: "openai-responses-compatible",
      enabled: true,
      priority: 10,
      weight: 1,
      createdAt: 1,
      credentials: [
        {
          id: "endpoint-ws-responses-key",
          authMode: "bearer",
          value: "fake",
          enabled: true,
          status: "ready",
          createdAt: 1,
        },
      ],
      models: [
        {
          publicId: "relay-model",
          upstreamId: "relay-model",
          enabled: true,
          endpoints: ["responses"],
        },
      ],
    })
    const fetchMock = mock(
      () =>
        new Response(
          [
            'data: {"type":"response.created","response":{"id":"resp_1","model":"relay-model","status":"in_progress"}}',
            "",
            'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}',
            "",
            'data: {"type":"response.output_text.delta","output_index":0,"delta":"hi"}',
            "",
            'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"relay-model","status":"completed","output":[]}}',
            "",
            "data: [DONE]",
            "",
          ].join("\n"),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      using appServer = Bun.serve({
        port: 0,
        fetch: server.fetch,
        websocket: bunWebsocket,
      })
      const { ws, queue } = await openSocket(
        `ws://localhost:${appServer.port}/v1/responses`,
      )
      ws.send(
        JSON.stringify({
          type: "response.create",
          response: { model: "relay-model", input: "hi" },
        }),
      )
      const frames: Array<Record<string, unknown>> = []
      for (;;) {
        const message = JSON.parse(await queue.next()) as Record<
          string,
          unknown
        >
        frames.push(message)
        if (message.type === "error")
          throw new Error(
            String((message.error as { message?: string })?.message),
          )
        if (message.type === "response.completed") break
      }
      const delta = frames.find(
        (frame) => frame.type === "response.output_text.delta",
      )
      expect(delta).toMatchObject({
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "hi",
      })
      ws.close()
    } finally {
      removeProviderConnection("endpoint-ws-responses")
    }
  },
)

loopbackTest(
  "WS /v1/responses sends the mapped upstream model id for account connections",
  async () => {
    setTestAccounts([
      {
        id: "mapped-account",
        label: "mapped",
        provider: "openkodo",
        credentials: { apiKey: "ok_live_test" },
        enabled: true,
        priority: 0,
        isExhausted: false,
        createdAt: Date.now(),
        availableModels: [
          {
            id: "deepseek-v4.1-flash",
            upstreamId: "deepseek-v4.1-flash-1214",
            name: "DeepSeek V4.1 Flash",
            vendor: "openkodo",
            pickerEnabled: true,
            supportedEndpoints: ["/responses"],
          },
        ],
      },
    ])
    let sentModel: string | undefined
    const fetchMock = mock(async (_url: string, opts: { body?: string }) => {
      const body = JSON.parse(opts.body ?? "{}") as { model?: string }
      sentModel = body.model
      const response = {
        id: "resp_mapped",
        object: "response",
        model: body.model,
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok" }],
          },
        ],
        output_text: "ok",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }
      return new Response(
        [
          `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_mapped", model: body.model, status: "in_progress" } })}`,
          "",
          `data: ${JSON.stringify({ type: "response.completed", response })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const { ws, queue } = await openSocket(
      `ws://localhost:${appServer.port}/v1/responses`,
    )
    ws.send(
      JSON.stringify({
        type: "response.create",
        response: { model: "deepseek-v4.1-flash", input: "hi" },
      }),
    )
    for (;;) {
      const message = JSON.parse(await queue.next(4_000)) as {
        type?: string
        error?: { message?: string }
      }
      if (message.type === "error") throw new Error(message.error?.message)
      if (message.type === "response.completed") break
    }
    expect(sentModel).toBe("deepseek-v4.1-flash-1214")
    await waitFor(() =>
      recentTraces().some(
        (entry) => entry.method === "WS" && entry.inFlight === false,
      ),
    )
    const trace = recentTraces().find((entry) => entry.method === "WS")
    expect(trace?.modelUpstream).toBe("deepseek-v4.1-flash-1214")
    expect(trace?.modelResponse).toBe("deepseek-v4.1-flash-1214")
    expect(trace?.modelMismatch).toBeFalsy()
    ws.close()
  },
)

test("Responses WS send detects a message dropped by Bun", async () => {
  const accepted = await sendText(
    {
      readyState: 1,
      send: () => 0,
      getBufferedAmount: () => 0,
    },
    "payload",
  )
  expect(accepted).toBe(false)
})
const chatFallbackBody = () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "relay-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  return (
    chunk({ role: "assistant", content: "hello" }, null)
    + chunk({}, "stop")
    + "data: [DONE]\n\n"
  )
}
const messagesFallbackBody = () =>
  [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "relay-model",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hello" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("")

// A relay failure before any output must rotate to whatever else serves the model,
// including Chat-only and Messages-only upstreams.
test.each([
  ["520", "openai-compatible", chatFallbackBody],
  ["520", "anthropic-compatible", messagesFallbackBody],
  ["response.failed", "openai-compatible", chatFallbackBody],
] as const)(
  "WS /v1/responses fails over a relay %s to a %s connection",
  async (failure, fallbackProtocol, fallbackBody) => {
    setTestAccounts([])
    const endpoint = (id: string, protocol: string, priority: number) =>
      upsertProviderConnection({
        id,
        name: id,
        baseUrl: `https://${id}.invalid/v1`,
        protocol: protocol as "openai-compatible",
        enabled: true,
        priority,
        weight: 1,
        createdAt: 1,
        credentials: [
          {
            id: `${id}-key`,
            authMode: "bearer",
            value: "fake",
            enabled: true,
            status: "ready",
            createdAt: 1,
          },
        ],
        models: [
          {
            publicId: "relay-model",
            upstreamId: "relay-model",
            enabled: true,
            endpoints: ["chat", "responses", "messages"],
          },
        ],
      })
    endpoint(
      "relay-ws",
      failure === "520" ? "openai-responses-compatible" : "openkodo-native",
      1,
    )
    endpoint("fallback-ws", fallbackProtocol, 2)
    const failed = JSON.stringify({
      type: "response.failed",
      response: {
        status: "failed",
        output: [],
        error: {
          message:
            "This model is unavailable right now. Please retry in a moment or switch models.",
        },
      },
    })
    const fetchMock = mock((url: string, _init?: RequestInit) =>
      String(url).includes("relay-ws.invalid") ?
        failure === "520" ?
          new Response("error code: 520", { status: 520 })
        : new Response(
            'data: {"type":"ping"}\n\n'.repeat(18) + `data: ${failed}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
      : new Response(fallbackBody(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      using appServer = Bun.serve({
        port: 0,
        fetch: server.fetch,
        websocket: bunWebsocket,
      })
      const { ws, queue } = await openSocket(
        `ws://localhost:${appServer.port}/v1/responses`,
      )
      ws.send(
        JSON.stringify({
          type: "response.create",
          response: { model: "relay-model", input: "hi", stream: true },
        }),
      )
      const types: Array<string> = []
      for (;;) {
        const message = JSON.parse(await queue.next()) as {
          type: string
          error?: { message?: string }
        }
        types.push(message.type)
        expect(message.type).not.toBe("ping")
        expect(message.type).not.toBe("response.failed")
        if (message.type === "error") throw new Error(message.error?.message)
        if (message.type === "response.completed") break
      }
      expect(types).toContain("response.output_text.delta")
      const hosts = fetchMock.mock.calls.map(([url]) => new URL(url).host)
      expect(hosts[0]).toBe("relay-ws.invalid")
      expect(hosts.at(-1)).toBe("fallback-ws.invalid")
      ws.close()
    } finally {
      removeProviderConnection("relay-ws")
      removeProviderConnection("fallback-ws")
    }
  },
)

test("Responses WS send waits for buffered output to drain", async () => {
  let buffered = 2 * 1024 * 1024
  let sends = 0
  setTimeout(() => {
    buffered = 0
  }, 15)

  const accepted = await sendText(
    {
      readyState: 1,
      send: () => {
        sends += 1
        return 7
      },
      getBufferedAmount: () => buffered,
    },
    "payload",
  )
  expect(accepted).toBe(true)
  expect(sends).toBe(1)
})

interface SocketQueue {
  next: (timeoutMs?: number) => Promise<string>
}

async function openSocket(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket
  queue: SocketQueue
}> {
  const ws = new WebSocket(url, { headers })
  const queue = createSocketQueue(ws)

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Timed out waiting for websocket open"))
    }, 2_000)

    ws.addEventListener("open", () => {
      clearTimeout(timeout)
      resolve()
    })

    ws.addEventListener("error", () => {
      clearTimeout(timeout)
      reject(new Error("WebSocket failed to connect"))
    })
  })

  return { ws, queue }
}

function createSocketQueue(ws: WebSocket): SocketQueue {
  const buffered: Array<string> = []
  const waiters: Array<(value: string) => void> = []

  ws.addEventListener(
    "message",
    (event: MessageEvent<string | Blob | ArrayBuffer>) => {
      void toText(event.data).then((text) => {
        const waiter = waiters.shift()
        if (waiter) {
          waiter(text)
          return
        }

        buffered.push(text)
      })
    },
  )

  return {
    next(timeoutMs = 2_000) {
      if (buffered.length > 0) {
        return Promise.resolve(buffered.shift() ?? "")
      }

      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          const index = waiters.indexOf(resolve)
          if (index !== -1) {
            waiters.splice(index, 1)
          }
          reject(new Error("Timed out waiting for websocket message"))
        }, timeoutMs)

        waiters.push((value) => {
          clearTimeout(timeout)
          resolve(value)
        })
      })
    },
  }
}

async function toText(data: string | Blob | ArrayBuffer): Promise<string> {
  if (typeof data === "string") {
    return data
  }

  if (data instanceof Blob) {
    return await data.text()
  }

  return Buffer.from(data).toString("utf8")
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("Timed out waiting for condition")
    await Bun.sleep(5)
  }
}
