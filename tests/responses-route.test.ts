import { afterEach, beforeEach, expect, mock, test } from "bun:test"

import { listTestAccounts as listAccounts } from "./helpers/set-accounts"
import {
  removeProviderConnection,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import { setDefaultSsePingIntervalForTest } from "~/lib/sse"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import { server } from "~/server"

import { setTestAccounts } from "./helpers/set-accounts"

const originalFetch = globalThis.fetch
const originalAccounts = listAccounts()
const originalModels = state.models
const originalApiKey = state.legacyApiKey
const originalVsCodeVersion = state.vsCodeVersion
const originalAccountType = state.accountType
beforeEach(() => {
  statsStore.clearUsageStatsForTest()
  resetProtectedRouteGuardForTest()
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
})

afterEach(() => {
  statsStore.clearUsageStatsForTest()
  globalThis.fetch = originalFetch
  setTestAccounts(originalAccounts)
  state.models = originalModels
  state.legacyApiKey = originalApiKey
  state.vsCodeVersion = originalVsCodeVersion
  state.accountType = originalAccountType
})

test("POST /v1/responses routes responses-capable models to upstream /responses", async () => {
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

  const fetchMock = mock((url: string, opts: { body?: string }) => ({
    ok: true,
    json: () => ({
      id: "resp_123",
      object: "response",
      model: "gpt-responses",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
      output_text: "ok",
      usage: {
        input_tokens: 1000,
        output_tokens: 70,
        total_tokens: 1070,
        input_tokens_details: {
          cached_tokens: 600,
          cache_creation_input_tokens: 200,
        },
        output_tokens_details: { reasoning_tokens: 43 },
        context_window: { used_tokens: 55000, max_tokens: 200000 },
      },
    }),
    text: () => Promise.resolve(""),
    status: 200,
    url,
    headers: opts,
  }))
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-responses",
        input: "hi",
      }),
    }),
  )

  expect(response.status).toBe(200)
  const [url, options] = fetchMock.mock.calls[0] as [string, { body?: string }]
  expect(url).toContain("/responses")
  expect(JSON.parse(options.body ?? "{}")).toMatchObject({
    model: "gpt-responses",
    input: "hi",
  })

  const body = (await response.json()) as { usage: unknown }
  expect(body).toMatchObject({
    object: "response",
    output_text: "ok",
  })
  expect(body.usage).toEqual({
    input_tokens: 1000,
    output_tokens: 70,
    total_tokens: 1070,
    input_tokens_details: { cached_tokens: 600 },
    output_tokens_details: { reasoning_tokens: 43 },
  })
  expect(statsStore.getUsageStats("test-account-id")[0]).toMatchObject({
    promptTokens: 200,
    cacheReadTokens: 600,
    cacheWriteTokens: 200,
    completionTokens: 70,
  })
})

test("POST /v1/responses preserves X-Initiator when forwarding to Copilot", async () => {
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

  const fetchMock = mock(
    (
      url: string,
      opts: { body?: string; headers?: Record<string, string> },
    ) => ({
      ok: true,
      json: () => ({
        id: "resp_123",
        object: "response",
        model: "gpt-responses",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok" }],
          },
        ],
        output_text: "ok",
      }),
      text: () => Promise.resolve(""),
      status: 200,
      url,
      headers: opts.headers ?? {},
    }),
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-initiator": "agent",
      },
      body: JSON.stringify({
        model: "gpt-responses",
        input: "hi",
      }),
    }),
  )

  expect(response.status).toBe(200)
  const [, options] = fetchMock.mock.calls[0] as [
    string,
    { body?: string; headers?: Record<string, string> },
  ]
  expect(options.headers?.["X-Initiator"]).toBe("agent")
})

test("POST /v1/responses falls back to chat completions when model lacks /responses", async () => {
  state.models = {
    object: "list",
    data: [
      {
        id: "gpt-chat",
        object: "model",
        name: "GPT Chat",
        preview: false,
        vendor: "OpenAI",
        version: "1",
        model_picker_enabled: true,
        supported_endpoints: ["/chat/completions"],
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

  const fetchMock = mock((url: string, opts: { body?: string }) => ({
    ok: true,
    json: () => ({
      id: "chat_123",
      object: "chat.completion",
      created: 1,
      model: "gpt-chat",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "ok",
          },
          logprobs: null,
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
      },
    }),
    text: () => Promise.resolve(""),
    status: 200,
    url,
    headers: opts,
  }))
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-chat",
        input: "hi",
      }),
    }),
  )

  expect(response.status).toBe(200)
  const [url, options] = fetchMock.mock.calls[0] as [string, { body?: string }]
  expect(url).toContain("/chat/completions")
  expect(JSON.parse(options.body ?? "{}")).toMatchObject({
    model: "gpt-chat",
    messages: [{ role: "user", content: "hi" }],
  })

  const body = await response.json()
  expect(body).toMatchObject({
    object: "response",
    output_text: "ok",
    model: "gpt-chat",
  })
})

test("POST /v1/responses keeps provider-qualified model bound during chat fallback", async () => {
  setTestAccounts([
    {
      id: "codebuff-account-id",
      label: "codebuff",
      provider: "codebuff",
      enabled: true,
      priority: 0,
      isExhausted: false,
      createdAt: Date.now(),
      credentials: { authToken: "cb-token" },
      settings: {
        baseUrl: "https://codebuff.example",
        cliVersion: "0.0.44",
        agentId: "cb-agent",
        model: "gpt-chat",
        costMode: "normal",
        allowFallbacks: false,
      },
      availableModels: [
        {
          id: "gpt-chat",
          name: "gpt-chat",
          vendor: "codebuff",
          pickerEnabled: true,
          supportedEndpoints: ["/chat/completions"],
          provider: "codebuff",
        },
      ],
    },
    {
      id: "copilot-account-id",
      label: "copilot",
      provider: "copilot",
      credentials: { githubToken: "gh-test-token" },
      runtimeState: { copilotToken: "copilot-token" },
      enabled: true,
      priority: 1,
      isExhausted: false,
      createdAt: Date.now(),
      availableModels: [
        {
          id: "gpt-chat",
          name: "gpt-chat",
          vendor: "OpenAI",
          pickerEnabled: true,
          supportedEndpoints: ["/chat/completions"],
          provider: "copilot",
        },
      ],
    },
  ])
  state.models = {
    object: "list",
    data: [
      {
        id: "gpt-chat",
        object: "model",
        name: "GPT Chat",
        preview: false,
        vendor: "OpenAI",
        version: "1",
        model_picker_enabled: true,
        supported_endpoints: ["/chat/completions"],
        capabilities: {
          family: "gpt-5",
          object: "capabilities",
          supports: {},
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
      {
        id: "codebuff/gpt-chat",
        object: "model",
        name: "GPT Chat (Codebuff)",
        preview: false,
        vendor: "codebuff",
        version: "1",
        model_picker_enabled: true,
        supported_endpoints: ["/chat/completions"],
        capabilities: {
          family: "codebuff",
          object: "capabilities",
          supports: {},
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
    ],
  }

  const fetchMock = mock((url: string, opts?: { body?: string }) => {
    if (url.endsWith("/api/v1/agent-runs")) {
      const body = JSON.parse(opts?.body ?? "{}") as { action?: string }
      return {
        ok: true,
        json: () => (body.action === "START" ? { runId: "run-123" } : {}),
        text: () => Promise.resolve(""),
        status: 200,
        url,
      }
    }

    if (url.endsWith("/api/v1/chat/completions")) {
      return {
        ok: true,
        json: () => ({
          id: "chat_qualified",
          object: "chat.completion",
          created: 1,
          model: "gpt-chat",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "ok",
              },
              logprobs: null,
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 1,
            completion_tokens: 1,
            total_tokens: 2,
          },
        }),
        text: () => Promise.resolve(""),
        status: 200,
        url,
      }
    }

    throw new Error(`Unexpected upstream URL: ${url}`)
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "codebuff/gpt-chat",
        input: "hi",
      }),
    }),
  )

  expect(response.status).toBe(200)
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
    "https://codebuff.example/api/v1/agent-runs",
  )
  expect((fetchMock.mock.calls[1] as [string])[0]).toBe(
    "https://codebuff.example/api/v1/chat/completions",
  )
  expect(
    JSON.parse(
      (fetchMock.mock.calls[1]?.[1] as { body?: string }).body ?? "{}",
    ),
  ).toMatchObject({
    model: "gpt-chat",
    messages: [{ role: "user", content: "hi" }],
  })

  const body = await response.json()
  expect(body).toMatchObject({
    object: "response",
    output_text: "ok",
  })
})

test("POST /v1/responses streaming ignores terminal [DONE] frame", async () => {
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

  const fetchMock = mock(
    () =>
      new Response(
        [
          'data: {"type":"response.created","response":{"id":"resp_123","model":"gpt-responses","status":"in_progress"}}',
          "",
          'data: {"type":"response.completed","response":{"id":"resp_123","object":"response","model":"gpt-responses","status":"completed","output_text":"ok","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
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

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-responses",
        input: "hi",
        stream: true,
      }),
    }),
  )

  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain("response.created")
  expect(body).toContain("response.completed")
})

test("POST /v1/responses fills missing item_id on a Responses-compatible stream", async () => {
  setTestAccounts([])
  upsertProviderConnection({
    id: "relay-responses",
    name: "relay-responses",
    baseUrl: "https://relay-responses.invalid/v1",
    protocol: "openai-responses-compatible",
    enabled: true,
    priority: 1,
    weight: 1,
    createdAt: 1,
    credentials: [
      {
        id: "relay-responses-key",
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
    const response = await server.fetch(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "relay-model",
          input: "hi",
          stream: true,
        }),
      }),
    )
    expect(response.status).toBe(200)
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map(
        (line) =>
          JSON.parse(line.slice("data: ".length)) as Record<string, unknown>,
      )
    const delta = events.find(
      (event) => event.type === "response.output_text.delta",
    )
    expect(delta).toMatchObject({
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "hi",
    })
  } finally {
    removeProviderConnection("relay-responses")
  }
})

test("POST /v1/responses streaming sends ping while the stream is stalled mid-response", async () => {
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

  // Dispatch (fetch) resolves immediately; the stall happens MID-stream, so
  // the downstream SSE is already committed and keep-alive pings must flow
  // while waiting for the next upstream chunk. (Pings can no longer cover the
  // dispatch wait itself: nothing may be written before dispatch succeeds, or
  // a pre-first-chunk failure could not keep its real HTTP status.)
  setDefaultSsePingIntervalForTest(20)
  const fetchMock = mock(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(
              enc.encode(
                'data: {"type":"response.created","response":{"id":"resp_123","model":"gpt-responses","status":"in_progress"}}\n\n',
              ),
            )
            setTimeout(() => {
              controller.enqueue(
                enc.encode(
                  'data: {"type":"response.completed","response":{"id":"resp_123","object":"response","model":"gpt-responses","status":"completed","output_text":"ok","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\ndata: [DONE]\n\n',
                ),
              )
              controller.close()
            }, 80)
          },
        }),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      ),
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch

  let body: string
  try {
    const response = await server.fetch(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-responses",
          input: "hi",
          stream: true,
        }),
      }),
    )

    expect(response.status).toBe(200)
    body = await response.text()
  } finally {
    setDefaultSsePingIntervalForTest()
  }
  expect(body).toStartWith(": connected\n\n")
  expect(body).toContain(": keep-alive")
  expect(body.indexOf(": keep-alive")).toBeLessThan(
    body.indexOf("response.completed"),
  )
}, 12_000)

test("POST /v1/responses clamps reasoning.effort to the model's advertised levels", async () => {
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
          supports: { reasoning_effort: ["low", "high"] },
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
    ],
  }

  const fetchMock = mock((url: string, opts: { body?: string }) => ({
    ok: true,
    json: () => ({
      id: "resp_123",
      object: "response",
      model: "gpt-responses",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
      output_text: "ok",
    }),
    text: () => Promise.resolve(""),
    status: 200,
    url,
    headers: opts,
  }))
  globalThis.fetch = fetchMock as unknown as typeof fetch

  const response = await server.fetch(
    new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-responses",
        input: "hi",
        reasoning: { effort: "max" },
      }),
    }),
  )

  expect(response.status).toBe(200)
  const [, options] = fetchMock.mock.calls[0] as [string, { body?: string }]
  expect(JSON.parse(options.body ?? "{}")).toMatchObject({
    model: "gpt-responses",
    reasoning: { effort: "high" },
  })
})
