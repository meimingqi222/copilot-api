import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import path from "node:path"

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import { getMutableProviderConnection } from "~/lib/provider-connections"
import { riverAllowance } from "~/lib/quota/fetchers/river"
import {
  buildRiverAuthUrl,
  exchangeRiverCodeForTokens,
} from "~/services/oauth/river"
import { riverAccountCreation } from "~/services/providers/account-creation/river"
import { createChatViaResponses } from "~/services/protocols/chat-via-responses"
import {
  getProtocolAdapter,
  registerProtocolAdapter,
} from "~/services/protocols/registry"
import { riverNativeAdapter } from "~/services/protocols/river-native"
import { clearStatelessTranscriptsForTest } from "~/services/protocols/openai-responses-transcript"
import type { ResponsesPayload } from "~/services/protocols/responses/types"
import {
  readRiverAppBuildId,
  readRiverAppCredentials,
  riverAppRefreshTokenIfRotated,
  setRiverAppBuildIdForTest,
  setRiverAppSignInPathForTest,
  writeRiverAppCredentials,
} from "~/services/river/app-auth"
import { RIVER_DEFAULT_BUILD, riverUserAgent } from "~/services/river/constants"
import { generatePkceCodes, generateOAuthState } from "~/services/oauth/pkce"
import { cancelAllOAuthRefreshTimers } from "~/services/oauth/refresh-scheduler"

import { setTestConnections } from "./helpers/set-connections"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  setRiverAppSignInPathForTest(undefined)
  setRiverAppBuildIdForTest(undefined)
  setTestConnections([])
  cancelAllOAuthRefreshTimers()
  clearStatelessTranscriptsForTest()
})

function fixtureConnection(): ProviderConnection {
  const credential: ApiCredential = {
    id: "cred-1",
    // 真实 OAuth 连接（createOAuthConnection）的 authMode 是 header，
    // Authorization 前缀要由适配器自己补 Bearer。
    authMode: "header",
    value: "fixture-access-token",
    enabled: true,
    status: "ready",
    context: { riverBuild: "261227-14b02315", refreshToken: "fixture-refresh" },
    createdAt: 0,
    updatedAt: 0,
  }
  return {
    id: "conn-river",
    name: "River",
    protocol: "river-native",
    baseUrl: "https://services.river.ai/river-pilot/v1",
    enabled: true,
    priority: 0,
    weight: 1,
    credentials: [credential],
    models: [],
    metadata: { provider: "river" },
    createdAt: 0,
    updatedAt: 0,
  }
}

function targetFor(
  connection: ProviderConnection,
  upstreamModelId: string,
): RouteTarget {
  return {
    connectionId: connection.id,
    connectionName: connection.name,
    protocol: connection.protocol,
    credentialId: connection.credentials[0].id,
    publicModelId: upstreamModelId,
    upstreamModelId,
    endpoint: "responses",
    connectionPriority: 0,
    connectionWeight: 1,
    credentialPriority: 0,
    credentialWeight: 1,
  }
}

describe("river user-agent", () => {
  test("published build passes through; junk and missing fall back to recent build", () => {
    expect(riverUserAgent("261227-14b02315")).toBe(
      "river-pilot/261227-14b02315",
    )
    expect(riverUserAgent("bad build\r\nx: y")).toBe(
      `river-pilot/${RIVER_DEFAULT_BUILD}`,
    )
    expect(riverUserAgent(undefined)).toBe(`river-pilot/${RIVER_DEFAULT_BUILD}`)
    expect(riverUserAgent(undefined)).not.toContain("dev")
  })
})

describe("river authorize url", () => {
  test("matches daemon shape: code + PKCE, no scope, river-pilot client", () => {
    const state = generateOAuthState()
    const url = new URL(buildRiverAuthUrl(state, generatePkceCodes()))
    expect(url.origin + url.pathname).toBe(
      "https://services.river.ai/river-pilot/oauth/authorize",
    )
    expect(url.searchParams.get("response_type")).toBe("code")
    expect(url.searchParams.get("client_id")).toBe("river-pilot")
    expect(url.searchParams.get("code_challenge_method")).toBe("S256")
    expect(url.searchParams.get("state")).toBe(state)
    expect(url.searchParams.get("scope")).toBeNull()
    expect(url.searchParams.get("redirect_uri")).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
    )
    // 官方只有终端粘贴回调流才在 authorize 上带 device_name
    expect(url.searchParams.get("device_name")).toBeNull()
  })

  test("code exchange carries device_name like the daemon", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} })
      return new Response(
        JSON.stringify({
          access_token: "a.eyJzdWIiOiJhY2N0LTEifQ.c",
          refresh_token: "r",
          expires_in: 900,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch
    await exchangeRiverCodeForTokens("the-code", generatePkceCodes())
    expect(seen[0].url).toBe(
      "https://services.river.ai/river-pilot/oauth/token",
    )
    const form = new URLSearchParams(String(seen[0].init.body))
    expect(form.get("grant_type")).toBe("authorization_code")
    expect(form.get("device_name")).toBe(hostname())
    expect(form.get("scope")).toBeNull()
  })
})

const RESPONSES_SSE = [
  'data: {"type":"response.output_text.delta","delta":"hi"}',
  "",
  'data: {"type":"response.completed","response":{"id":"resp-1","model":"moonshotai/Kimi-K3.1-Pro","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi"}]}],"output_text":"hi"}}',
  "",
  "data: [DONE]",
  "",
].join("\n")

const MESSAGES_SSE = [
  "event: message_start",
  'data: {"type":"message_start","message":{"id":"msg-1","model":"claude-opus-5-5","usage":{"input_tokens":3,"output_tokens":0}}}',
  "",
  "event: content_block_start",
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
  "",
  "event: message_delta",
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
  "",
  "event: message_stop",
  'data: {"type":"message_stop"}',
  "",
].join("\n")

function sseResponse(frames: string): Response {
  return new Response(frames, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

// The Chat caller can replay readable text even after an OAuth refresh or
// cache miss. Only River-owned models accept it, regardless of client aliases.
test.each(["river", "meta", undefined])(
  "Chat tool history uses readable reasoning only for River ownership (%s)",
  async (vendor) => {
    const connection = fixtureConnection()
    const model = "deepseek-ai/DeepSeek-V4.1-Flash-1214"
    connection.models = [
      {
        publicId: "unrelated",
        upstreamId: "other",
        aliases: [model],
        vendor: vendor === "river" ? "meta" : "river",
        endpoints: ["responses"],
        enabled: true,
      },
      {
        publicId: "deepseek-v4.1-flash",
        upstreamId: model,
        vendor,
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    let sent: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)).input
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    await createChatViaResponses({
      target: targetFor(connection, model),
      connection,
      credential: connection.credentials[0],
      payload: {
        model: "deepseek-v4.1-flash",
        stream: false,
        messages: [
          { role: "user", content: "inspect" },
          {
            role: "assistant",
            content: "",
            reasoning_content: "check the result",
            tool_calls: [
              {
                type: "function",
                id: "call_uncached",
                function: { name: "lookup", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_uncached", content: "42" },
        ],
      },
      executor: riverNativeAdapter.createResponses!,
    })
    const reasoning = sent.filter((item) => item.type === "reasoning")
    expect(reasoning).toEqual(
      vendor === "river" ?
        [
          {
            type: "reasoning",
            summary: [],
            content: [{ type: "reasoning_text", text: "check the result" }],
          },
        ]
      : [],
    )
    expect(sent.at(-1)).toMatchObject({
      type: "function_call_output",
      call_id: "call_uncached",
      output: "42",
    })
    expect(
      JSON.stringify(sent.filter((item) => item.type !== "reasoning")),
    ).not.toContain("check the result")
  },
)

const riverCall = {
  type: "function_call",
  id: "fc_1",
  name: "lookup",
  arguments: "{}",
  call_id: "call_1",
}
const riverThought = {
  type: "reasoning",
  id: "rs_1",
  summary: [],
  content: [{ type: "reasoning_text", text: "original" }],
}

function riverToolStream(thought: object, partial = false): Response {
  const output = [thought, riverCall]
  if (partial) output.push({ ...riverCall, id: "fc_2", call_id: "call_2" })
  const events = [
    ...output.map((item, output_index) => ({
      type: "response.output_item.done",
      output_index,
      item,
    })),
    {
      type: "response.completed",
      response: {
        id: "resp-1",
        model: "deepseek",
        status: "completed",
        output: partial ? [{ ...riverCall, id: "terminal_call" }] : output,
      },
    },
  ]
  return sseResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  )
}

// River accepts readable history, but clients can omit it and some replies
// carry only ciphertext. A cached copy must never double a client's thought.
test.each([
  "echo",
  "missing",
  "opaque",
  "rotated",
  "edited",
  "new turn",
  "rotated echo",
])(
  "River tool replay prefers client thinking with scoped fallback (%s)",
  async (mode) => {
    const connection = fixtureConnection()
    const model = "deepseek"
    connection.models = [
      {
        publicId: model,
        upstreamId: model,
        vendor: "river",
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    const opaque = {
      type: "reasoning",
      id: "rs_1",
      summary: [],
      encrypted_content: "sealed",
    }
    let sent: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)).input
      return riverToolStream(mode === "opaque" ? opaque : riverThought)
    }) as typeof fetch
    const base = {
      target: targetFor(connection, model),
      connection,
      credential: connection.credentials[0],
      executor: riverNativeAdapter.createResponses!,
    }
    const user = { role: "user" as const, content: "inspect" }
    const first = await createChatViaResponses({
      ...base,
      payload: { model, stream: false, messages: [user] },
    })
    const result = first.response as {
      choices: Array<{ message: { tool_calls: Array<{ id: string }> } }>
    }
    const id = result.choices[0]!.message.tool_calls[0]!.id
    const rotated = mode.startsWith("rotated")
    const echo = mode.endsWith("echo")
    if (rotated) base.credential.value = "different"
    await createChatViaResponses({
      ...base,
      payload: {
        model,
        stream: false,
        messages: [
          user,
          {
            role: "assistant",
            content: "",
            ...(echo && { reasoning_content: "client" }),
            tool_calls: [
              {
                type: "function",
                id,
                function: {
                  name: "lookup",
                  arguments: mode === "edited" ? '{"x":1}' : "{}",
                },
              },
            ],
          },
          { role: "tool", tool_call_id: id, content: "ok" },
          ...(mode === "new turn" ? [user] : []),
        ],
      },
    })
    const valid = !rotated && mode !== "edited"
    expect(
      sent.filter((i) => i.type === "reasoning"),
      "Only use a matching cache entry if the step lacks reasoning",
    ).toEqual(
      !valid && !echo ? []
      : mode === "opaque" ? [opaque]
      : [
          {
            type: "reasoning",
            summary: [],
            content: [
              {
                type: "reasoning_text",
                text: echo ? "client" : "original",
              },
            ],
          },
        ],
    )
    expect(sent.filter((i) => i.call_id).map((i) => i.call_id)).toEqual([
      "call_1",
      "call_1",
    ])
  },
)

// Register a raw adapter without any provider-side stream helpers. Direct
// consumers and unary clients must both see the same reconstructed output.
test("registered Responses adapters inherit terminal reconciliation", async () => {
  const protocol = "test-raw-responses" as ProviderConnection["protocol"]
  const connection = { ...fixtureConnection(), protocol }
  const thought = { ...riverThought }
  const output = [thought, riverCall]
  const first = {
    type: "response.output_item.done",
    output_index: 0,
    item: thought,
  }
  const last = {
    type: "response.completed",
    response: {
      id: "r",
      status: "completed",
      model: "example",
      output: [riverCall],
    },
  }
  registerProtocolAdapter({
    protocol,
    async createResponses({ credential }) {
      async function* raw() {
        for (const packet of [
          first,
          {
            type: "response.output_item.done",
            output_index: 1,
            item: riverCall,
          },
          last,
        ])
          yield { data: JSON.stringify(packet) }
      }
      return { credentialId: credential.id, response: raw() }
    },
  })
  const create = getProtocolAdapter(protocol)!.createResponses!
  const send = (stream: boolean) =>
    create({
      target: targetFor(connection, "example"),
      connection,
      credential: connection.credentials[0],
      payload: { model: "example", input: "test", stream },
    })
  const live = (await send(true)).response as AsyncIterable<{ data?: string }>
  let terminal: unknown
  for await (const e of live) terminal = JSON.parse(e.data!).response
  expect(
    terminal,
    "A provider must not have to patch terminal arrays itself",
  ).toMatchObject({ output })
  expect((await send(false)).response).toMatchObject({ output })
})

// Run the exact same input against a warm cache and a different credential.
// Replaying native snapshots on hits alone changes the prompt at the first tool.
test.each([
  "short",
  "long",
  "delta only",
  "summary first",
  "no snapshot",
  "summary suffix",
  "two blocks",
])(
  "River keeps tool prefixes stable across replay misses (%s)",
  async (mode) => {
    const connection = fixtureConnection()
    const model = "deepseek"
    connection.models = [
      {
        publicId: model,
        upstreamId: model,
        vendor: "river",
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    const call = {
      ...riverCall,
      status: "completed",
      call_id: mode === "long" ? "call_" + "x".repeat(72) : riverCall.call_id,
    }
    const thought = {
      ...riverThought,
      content: mode === "delta only" ? [] : riverThought.content,
      summary:
        mode.startsWith("summary") ?
          [{ type: "summary_text", text: "short" }]
        : [],
    }
    const extra = { ...thought, id: "rs_2" }
    const toolIndex = mode === "two blocks" ? 2 : 1
    const events = [
      ...(mode.startsWith("summary") ?
        [
          {
            type: "response.reasoning_summary_text.delta",
            item_id: thought.id,
            output_index: 0,
            delta: mode === "summary suffix" ? "sh" : "short",
          },
        ]
      : []),
      {
        type: "response.reasoning_text.delta",
        item_id: thought.id,
        output_index: 0,
        delta: "original",
      },
      ...(mode === "no snapshot" || mode === "summary suffix" ?
        []
      : [
          { type: "response.output_item.done", item: thought, output_index: 0 },
        ]),
      ...(mode === "two blocks" ?
        [{ type: "response.output_item.done", item: extra, output_index: 1 }]
      : []),
      {
        type: "response.output_item.added",
        item: { ...call, arguments: "" },
        output_index: toolIndex,
      },
      {
        type: "response.output_item.done",
        item: call,
        output_index: toolIndex,
      },
      {
        type: "response.completed",
        response: {
          id: "resp-1",
          status: "completed",
          model,
          output:
            mode === "no snapshot" ? [call]
            : mode === "two blocks" ? [thought, extra, call]
            : [thought, call],
        },
      },
    ]
    let sent: unknown
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body))
      return sseResponse(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
      )
    }) as typeof fetch
    const base = {
      connection,
      credential: connection.credentials[0],
      target: targetFor(connection, model),
      executor: riverNativeAdapter.createResponses!,
    }
    const user = { role: "user" as const, content: "read" }
    const first = await createChatViaResponses({
      ...base,
      payload: { model, stream: true, messages: [user] },
    })
    let id = "",
      text = ""
    for await (const event of first.response as AsyncIterable<{
      data?: string
    }>) {
      if (!event.data || event.data === "[DONE]") continue
      const delta = JSON.parse(event.data).choices?.[0]?.delta
      id = delta?.tool_calls?.[0]?.id ?? id
      text += delta?.reasoning_content ?? ""
    }
    expect(id).toMatch(/^[\w-]{1,64}$/)
    expect(text).toBe(
      mode.startsWith("summary") ? "short"
      : mode === "two blocks" ? "originaloriginal"
      : "original",
    )
    const send = async (echo: boolean, next = false) => {
      await createChatViaResponses({
        ...base,
        payload: {
          model,
          stream: false,
          prompt_cache_key: "stable",
          messages: [
            user,
            {
              role: "assistant",
              content: null,
              ...(echo && { reasoning_content: text }),
              tool_calls: [
                {
                  id,
                  type: "function",
                  function: { name: "lookup", arguments: "{}" },
                },
              ],
            },
            { role: "tool", tool_call_id: id, content: "ok" },
            ...(next ? [user] : []),
          ],
        },
      })
      return sent as { input: Array<Record<string, unknown>> }
    }
    const warm = await send(true)
    expect(
      await send(false),
      "Fallback must match the exact streamed channel",
    ).toEqual(warm)
    expect((await send(false, true)).input.slice(0, -1)).toEqual(warm.input)
    base.credential.value = "rotated"
    expect(
      JSON.stringify(await send(true)),
      "A cache miss cannot rewrite the serialized history",
    ).toBe(JSON.stringify(warm))
    expect(
      (await send(false)).input.some((item) => item.type === "reasoning"),
    ).toBeFalse()
  },
)

// The terminal array can omit the leading thought. A matching tool identity
// anchors the missing item in both the SSE collector and the WS transcript.
test.each([true, false])(
  "River partial terminal keeps reasoning (stream=%s)",
  async (stream) => {
    const connection = fixtureConnection()
    const model = "deepseek"
    connection.models = [
      {
        publicId: model,
        upstreamId: model,
        vendor: "river",
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    let sent: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)).input
      return riverToolStream(riverThought, true)
    }) as typeof fetch
    const base = {
      target: targetFor(connection, model),
      connection,
      credential: connection.credentials[0],
      ctx: {
        transcriptScopeId: "river-partial",
        downstreamWebsocket: true,
        executionSessionId: "ws-1",
      },
    }
    const send = riverNativeAdapter.createResponses!
    const first = await send({
      ...base,
      payload: { model, input: "inspect", stream, store: false },
    })
    if (stream) {
      for await (const event of first.response as AsyncIterable<unknown>)
        void event
    } else {
      expect((first.response as { output: unknown[] }).output).toEqual([
        riverThought,
        riverCall,
        { ...riverCall, id: "fc_2", call_id: "call_2" },
      ])
    }
    await send({
      ...base,
      payload: {
        model,
        input: [
          { type: "function_call_output", call_id: "call_1", output: "ok" },
        ],
        stream: false,
        previous_response_id: "resp-1",
        store: false,
      },
    })
    expect(
      sent.map((item) => item.type),
      "Partial terminal output must retain the preceding thought exactly once",
    ).toEqual([
      "message",
      "reasoning",
      "function_call",
      "function_call",
      "function_call_output",
    ])
  },
)

describe("river adapter camouflage", () => {
  test("responses: store false, encrypted reasoning include, no previous id, UA + cache key", async () => {
    const connection = fixtureConnection()
    const seen: Array<{ url: string; init: RequestInit }> = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} })
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    const createResponses = riverNativeAdapter.createResponses!
    const result = await createResponses({
      target: targetFor(connection, "moonshotai/Kimi-K3.1-Pro"),
      connection,
      credential: connection.credentials[0],
      payload: {
        model: "ignored",
        input: "hello",
        stream: false,
        reasoning: { effort: "high" },
        // 客户端自带的其它字段：白名单重建后不应出现在发往 River 的 body 里
        temperature: 0.5,
        max_output_tokens: 99,
        metadata: { trace: "x" },
        text: { format: { type: "text" } },
        service_tier: "auto",
      },
      ctx: { conversationScopeId: "thread-42" },
    })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe(
      "https://services.river.ai/river-pilot/v1/responses",
    )
    const headers = seen[0].init.headers as Record<string, string>
    expect(headers["User-Agent"]).toBe("river-pilot/261227-14b02315")
    expect(headers.Authorization).toBe("Bearer fixture-access-token")
    const body = JSON.parse(String(seen[0].init.body)) as Record<
      string,
      unknown
    >
    expect(body.model).toBe("moonshotai/Kimi-K3.1-Pro")
    expect(body.store).toBe(false)
    expect(body.previous_response_id).toBeUndefined()
    expect(body.temperature).toBeUndefined()
    expect(body.max_output_tokens).toBeUndefined()
    expect(body.metadata).toBeUndefined()
    expect(body.text).toBeUndefined()
    expect(body.service_tier).toBeUndefined()
    expect(Object.keys(body).sort()).toEqual([
      "include",
      "input",
      "instructions",
      "model",
      "parallel_tool_calls",
      "prompt_cache_key",
      "reasoning",
      "store",
      "stream",
      "tool_choice",
      "tools",
    ])
    expect(body.include).toEqual(["reasoning.encrypted_content"])
    expect(body.prompt_cache_key).toBe("thread-42")
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" })
    // 守护进程恒流式，并显式带 parallel_tool_calls / tool_choice
    expect(body.stream).toBe(true)
    expect(body.parallel_tool_calls).toBe(true)
    expect(body.tool_choice).toBe("auto")
    // 字符串 input 也发成官方的 item 数组形状
    expect(Array.isArray(body.input)).toBe(true)
    expect((body.input as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: "message",
      role: "user",
    })
    // 客户端要非流式时由适配器把 SSE 聚合回整包
    const aggregated = result.response as { output_text?: string }
    expect(aggregated.output_text).toBe("hi")
  })

  test("responses: meta-owned models use the fixed river-pilot cache key", async () => {
    const connection = fixtureConnection()
    connection.models = [
      {
        publicId: "llama-4",
        upstreamId: "meta/llama-4",
        vendor: "meta",
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    const seen: Array<{ init: RequestInit }> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seen.push({ init: init ?? {} })
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    const createResponses = riverNativeAdapter.createResponses!
    await createResponses({
      target: targetFor(connection, "meta/llama-4"),
      connection,
      credential: connection.credentials[0],
      payload: {
        model: "ignored",
        input: "hello",
        stream: true,
        prompt_cache_key: "client-key",
      },
      ctx: { conversationScopeId: "thread-42" },
    })
    const body = JSON.parse(String(seen[0].init.body)) as Record<
      string,
      unknown
    >
    expect(body.prompt_cache_key).toBe("river-pilot")
  })

  test("responses: river-owned free models get official effort clamp and input shaping", async () => {
    const connection = fixtureConnection()
    connection.models = [
      {
        publicId: "moonshotai/Kimi-K3.1-Pro",
        upstreamId: "moonshotai/Kimi-K3.1-Pro",
        vendor: "river",
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    const seen: Array<{ init: RequestInit }> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seen.push({ init: init ?? {} })
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    const createResponses = riverNativeAdapter.createResponses!
    const payload = {
      target: targetFor(connection, "moonshotai/Kimi-K3.1-Pro"),
      connection,
      credential: connection.credentials[0],
      payload: {
        model: "ignored",
        stream: true,
        // 模型档位只有 low/high/max：官方把表外档位落到 high
        reasoning: { effort: "minimal", summary: "detailed" },
        input: [
          // 网关不接受的 hosted/服务端工具记录：整理时整条丢掉
          {
            type: "web_search_call",
            id: "ws_1",
            status: "completed",
            action: { type: "search", query: "x" },
          },
          { type: "local_shell_call", call_id: "c0", action: {} },
          { type: "image_generation_call", id: "ig_1", result: "x" },
          { type: "anthropic_block", block: {} },
          {
            id: "msg_dev",
            type: "message",
            role: "developer",
            content: [
              {
                type: "input_text",
                text: "ctx",
                annotations: [
                  { type: "url_citation", start_index: 0, end_index: 2 },
                  { type: "url_citation" },
                ],
              },
            ],
          },
          { id: "fc_1", type: "function_call", call_id: "c1", name: "f" },
          { role: "system", content: "late system note" },
          {
            type: "function_call_output",
            call_id: "c1",
            output: "ok",
            is_error: false,
            exit_code: 0,
          },
          {
            type: "reasoning",
            id: "rs_1",
            summary: [],
            content: [{ type: "reasoning_text", text: "thought" }],
            source: "weights",
          },
        ],
      },
      ctx: { conversationScopeId: "thread-42" },
    }
    await createResponses({
      ...payload,
      payload: payload.payload as unknown as ResponsesPayload,
    })
    const body = JSON.parse(String(seen[0].init.body)) as {
      reasoning: unknown
      instructions: unknown
      tools: unknown
      input: Array<Record<string, unknown>>
    }
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" })
    expect(body.instructions).toBe("")
    expect(body.tools).toEqual([])
    expect(body.input).toHaveLength(5)
    const [message, call, lateSystem, output, reasoning] = body.input
    // inlineDeveloperAsUser：river owner 的 developer/system 消息改发 user
    expect(message.role).toBe("user")
    expect(message.id).toBeUndefined()
    const content = message.content as Array<Record<string, unknown>>
    // annotations 只留带文本偏移的引用
    expect(content[0].annotations).toEqual([
      { type: "url_citation", start_index: 0, end_index: 2 },
    ])
    expect(call.id).toBeUndefined()
    // 省略 type 的消息项按 message 处理，river owner 下同样降级为 user
    expect(lateSystem.type).toBe("message")
    expect(lateSystem.role).toBe("user")
    expect(output.is_error).toBeUndefined()
    expect(output.exit_code).toBeUndefined()
    // reasoningText 开启：明文 reasoning content 保留，内部 source 去掉
    expect(reasoning.source).toBeUndefined()
    expect(reasoning.content).toEqual([
      { type: "reasoning_text", text: "thought" },
    ])
  })

  test("messages: official version + beta headers, thinking/max_tokens defaults, forced stream", async () => {
    const connection = fixtureConnection()
    const seen: Array<{ url: string; init: RequestInit }> = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} })
      return sseResponse(MESSAGES_SSE)
    }) as typeof fetch
    const createMessages = riverNativeAdapter.createMessages!
    const result = await createMessages({
      target: targetFor(connection, "claude-opus-5-5"),
      connection,
      credential: connection.credentials[0],
      payload: {
        model: "ignored",
        max_tokens: 128,
        messages: [{ role: "user", content: "hello" }],
      },
      ctx: {
        forwardedHeaders: { "anthropic-beta": "context-1m-2025-08-07" },
      },
    })
    expect(seen[0].url).toBe(
      "https://services.river.ai/river-pilot/v1/messages",
    )
    const headers = seen[0].init.headers as Record<string, string>
    expect(headers["anthropic-version"]).toBe("2023-06-01")
    // 默认 beta 恒带，客户端转发的排在后面
    expect(headers["anthropic-beta"]).toBe(
      "thinking-binding-controls-2026-08-01,context-1m-2025-08-07",
    )
    expect(headers["User-Agent"]).toBe("river-pilot/261227-14b02315")
    const body = JSON.parse(String(seen[0].init.body)) as Record<
      string,
      unknown
    >
    expect(body.stream).toBe(true)
    expect(body.max_tokens).toBe(128)
    expect(body.thinking).toEqual({
      type: "adaptive",
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    })
    // 非流式客户端拿到聚合后的整包
    const aggregated = result.response as {
      content?: Array<{ text?: string }>
    }
    expect(aggregated.content?.[0]?.text).toBe("hi")
  })

  test("discover: anthropic models to messages, gemini skipped, others responses", async () => {
    const connection = fixtureConnection()
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "moonshotai/Kimi-K3.1-Pro", owned_by: "river" },
            { id: "claude-opus-5-5", owned_by: "anthropic" },
            { id: "gemini-4-neon", owned_by: "gemini" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch
    const models = await riverNativeAdapter.discoverModels!({
      connection,
      credential: connection.credentials[0],
    })
    expect(models.map((m) => [m.publicId, m.endpoints])).toEqual([
      ["moonshotai/Kimi-K3.1-Pro", ["responses"]],
      ["claude-opus-5-5", ["messages"]],
    ])
    // 免费模型的 owned_by 是 river，档位表取 ownerDialects.river
    expect(models[0]?.vendor).toBe("river")
    expect(models[0]?.efforts).toEqual(["low", "high", "max"])
  })

  test("OAuth connections keep baseUrl in settings; empty top-level baseUrl still resolves", async () => {
    // ccs 上 OAuth 连接落盘的顶层 baseUrl 是空串，基址在 metadata.settings.baseUrl。
    const connection = fixtureConnection()
    connection.baseUrl = ""
    connection.metadata = {
      provider: "river",
      settings: { baseUrl: "https://services.river.ai/river-pilot/v1" },
    }
    const urls: Array<string> = []
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith("/models"))
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    const createResponses = riverNativeAdapter.createResponses!
    await createResponses({
      target: targetFor(connection, "moonshotai/Kimi-K3.1-Pro"),
      connection,
      credential: connection.credentials[0],
      payload: { model: "ignored", input: "hello", stream: true },
      ctx: { conversationScopeId: "thread-42" },
    })
    expect(urls[0]).toBe("https://services.river.ai/river-pilot/v1/responses")

    const discovered = await riverNativeAdapter.discoverModels!({
      connection,
      credential: connection.credentials[0],
    })
    expect(urls[1]).toBe("https://services.river.ai/river-pilot/v1/models")
    expect(discovered).toEqual([])
  })

  test("401 forces one token refresh and retries with the new bearer", async () => {
    const connection = fixtureConnection()
    connection.baseUrl = ""
    connection.metadata = {
      provider: "river",
      settings: { baseUrl: "https://services.river.ai/river-pilot/v1" },
    }
    connection.credentials[0].value = "old-token"
    connection.credentials[0].context = {
      refreshToken: "river-refresh",
      expiresAt: Date.now() + 3_600_000,
    }
    setTestConnections([connection])
    const calls: Array<{ url: string; auth?: string }> = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({ url, auth: headers.Authorization })
      if (url === "https://services.river.ai/river-pilot/oauth/token") {
        return new Response(
          JSON.stringify({
            access_token: "new-token",
            refresh_token: "rotated-refresh",
            expires_in: 900,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (headers.Authorization === "Bearer old-token") {
        return new Response(
          JSON.stringify({
            error: { code: "invalid_token", message: "expired" },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        )
      }
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    const live = getMutableProviderConnection(connection.id)
    if (!live) throw new Error("connection not registered")
    const createResponses = riverNativeAdapter.createResponses!
    await createResponses({
      target: targetFor(live, "moonshotai/Kimi-K3.1-Pro"),
      connection: live,
      credential: live.credentials[0],
      payload: { model: "ignored", input: "hi", stream: true },
      ctx: { conversationScopeId: "thread-42" },
    })
    expect(calls).toEqual([
      {
        url: "https://services.river.ai/river-pilot/v1/responses",
        auth: "Bearer old-token",
      },
      {
        url: "https://services.river.ai/river-pilot/oauth/token",
        auth: undefined,
      },
      {
        url: "https://services.river.ai/river-pilot/v1/responses",
        auth: "Bearer new-token",
      },
    ])
    expect(live.credentials[0].value).toBe("new-token")
  })

  test("WS incremental turn replays the local transcript without previous_response_id", async () => {
    const connection = fixtureConnection()
    connection.models = [
      {
        publicId: "moonshotai/Kimi-K3.1-Pro",
        upstreamId: "moonshotai/Kimi-K3.1-Pro",
        vendor: "river",
        endpoints: ["responses"],
        enabled: true,
      },
    ]
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return sseResponse(RESPONSES_SSE)
    }) as typeof fetch
    const ctx = {
      transcriptScopeId: "user:river-test",
      downstreamWebsocket: true,
      executionSessionId: "ws-sess-1",
    }
    const createResponses = riverNativeAdapter.createResponses!
    const first = await createResponses({
      target: targetFor(connection, "moonshotai/Kimi-K3.1-Pro"),
      connection,
      credential: connection.credentials[0]!,
      payload: {
        model: "ignored",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "first" }],
          },
        ],
        stream: true,
        store: false,
      } as unknown as ResponsesPayload,
      ctx,
    })
    // 消费流让转录本记下这一轮的 response id 与 output
    for await (const _event of first.response as AsyncIterable<unknown>) {
      void _event
    }
    await createResponses({
      target: targetFor(connection, "moonshotai/Kimi-K3.1-Pro"),
      connection,
      credential: connection.credentials[0]!,
      payload: {
        model: "ignored",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "second" }],
          },
        ],
        stream: false,
        store: false,
        previous_response_id: "resp-1",
      } as unknown as ResponsesPayload,
      ctx,
    })
    expect(bodies).toHaveLength(2)
    const sent = bodies[1] as {
      input: Array<Record<string, unknown>>
      previous_response_id?: unknown
    }
    expect(sent.previous_response_id).toBeUndefined()
    // 第一轮 input + 第一轮 output（assistant 消息）+ 第二轮增量
    expect(sent.input).toHaveLength(3)
    const texts = sent.input.map((item) => JSON.stringify(item))
    expect(texts[0]).toContain("first")
    expect(texts[1]).toContain("hi")
    expect(texts[2]).toContain("second")
  })

  test("previous_response_id without local history asks the client to replay in full", async () => {
    const connection = fixtureConnection()
    globalThis.fetch = (async () => {
      throw new Error("upstream must not be called")
    }) as unknown as typeof fetch
    const createResponses = riverNativeAdapter.createResponses!
    await expect(
      createResponses({
        target: targetFor(connection, "moonshotai/Kimi-K3.1-Pro"),
        connection,
        credential: connection.credentials[0]!,
        payload: {
          model: "ignored",
          input: "delta only",
          stream: true,
          store: false,
          previous_response_id: "resp-missing",
        },
      }),
    ).rejects.toThrow("previous_response_not_found")
  })
})

describe("river quota allowance", () => {
  test("percent windows map to used shares with reset and span", () => {
    const allowance = riverAllowance({
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          used_percent: 25,
          remaining_percent: 75,
          resets_at: "2027-01-07T00:00:00.000Z",
          window_seconds: 604800,
        },
      ],
    })
    expect(allowance.state).toBe("known")
    expect(allowance.windows[0]).toMatchObject({
      id: "weekly",
      unit: "percent",
      used: 0.25,
      spanMs: 604_800_000,
      resetsAtMs: Date.parse("2027-01-07T00:00:00.000Z"),
    })
    expect(riverAllowance({ windows: [] }).state).toBe("unknown")
  })
})

describe("river app sign-in sharing", () => {
  test("adopt rotated refresh token and write back preserving session fields", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "river-signin-"))
    const file = path.join(dir, "river.json")
    await writeFile(
      file,
      JSON.stringify({
        issuer: "https://services.river.ai/river-pilot",
        client_id: "river-pilot",
        access_token: "app-access",
        refresh_token: "app-refresh-rotated",
        expires_at: 1798569123,
        requires_reauth: false,
        sign_in_id: "session-1",
        epoch: 1,
      }),
    )
    setRiverAppSignInPathForTest(file)
    const imported = await readRiverAppCredentials("session-1")
    expect(imported?.refreshToken).toBe("app-refresh-rotated")
    expect(
      await riverAppRefreshTokenIfRotated("session-1", "stale-refresh"),
    ).toBe("app-refresh-rotated")
    expect(
      await riverAppRefreshTokenIfRotated("session-1", "app-refresh-rotated"),
    ).toBeUndefined()
    expect(await readRiverAppCredentials("other-session")).toBeUndefined()

    await writeRiverAppCredentials({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: 179_900_000_000,
      signInId: "session-1",
    })
    const written = JSON.parse(await readFile(file, "utf8")) as Record<
      string,
      unknown
    >
    expect(written.access_token).toBe("new-access")
    expect(written.refresh_token).toBe("new-refresh")
    expect(written.sign_in_id).toBe("session-1")
    expect(written.epoch).toBe(1)
  })

  test("account creation imports local sign-in with build and session id", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "river-signin-"))
    const file = path.join(dir, "river.json")
    await writeFile(
      file,
      JSON.stringify({
        issuer: "https://services.river.ai/river-pilot",
        client_id: "river-pilot",
        access_token: "app-access",
        refresh_token: "app-refresh",
        expires_at: 1798569123,
        sign_in_id: "session-9",
      }),
    )
    setRiverAppSignInPathForTest(file)
    const result = await riverAccountCreation.prepare({
      body: { settings: { importCli: true } },
      label: "River",
      registerDeviceFlow: () => {},
    })
    expect(result).not.toHaveProperty("error")
    const prepared = result as {
      provider: string
      credentials: Record<string, unknown>
    }
    expect(prepared.provider).toBe("river")
    expect(prepared.credentials.accessToken).toBe("app-access")
    expect(prepared.credentials.refreshToken).toBe("app-refresh")
    expect(prepared.credentials.riverSignInId).toBe("session-9")
  })

  test("build id test seam feeds the user-agent build", async () => {
    setRiverAppBuildIdForTest("261227-14b02315")
    expect(await readRiverAppBuildId()).toBe("261227-14b02315")
  })
})
