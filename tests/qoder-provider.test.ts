/**
 * Qoder provider 接入测试。
 *
 * 覆盖逆向自 Qoder 客户端的关键约定：
 * - 出站 body 是**自定义编码串**（不是 JSON），并带全套 COSY 头 +
 *   X-Model-Key / X-Model-Source
 * - 上游只有流式：`data:<外层信封>` 里的 `body` 是标准 OpenAI chunk
 * - content 里内嵌的 `<tool_call>` XML 要被提升成原生 tool_calls；
 *   原生 tool_calls 的 id 必须原样保留
 * - 外层 statusCodeValue ≠ 200 是错误，状态要归一到 200–599
 * - 模型发现走 /algo/api/v2/model/list
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { Hono, type Context } from "hono"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections/types"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import {
  decodeChatStream,
  encodeChatStream,
  encodeMessagesStream,
} from "~/services/ir/codecs/messages-chat"
import { encodeResponsesStream } from "~/services/ir/codecs/responses/stream"
import { encodeGeminiStream } from "~/services/ir/codecs/gemini/stream"
import { setQueuePingIntervalForTest } from "~/services/qoder/request"
import type { AnthropicResponse } from "~/services/protocols/anthropic"
import type { ResponsesResponse } from "~/services/protocols/responses/types"

import {
  __resetProviderConnectionsForTest,
  getProviderConnection,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { cancelAllOAuthRefreshTimers } from "~/services/oauth/refresh-scheduler"
import { PATHS, redirectPathsToDir } from "~/lib/paths"
import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import {
  startRequestPerformance,
  markPerformanceOutput,
  requestPerformanceSnapshot,
} from "~/lib/request-performance"
import { computePerformanceSummary } from "~/lib/stats/range-query"
import { computePerformanceDetails } from "~/lib/stats/performance-detail"
import type { UsageRawRow } from "~/lib/stats/types"
import { server } from "~/server"
import { decodeRequestBody } from "~/services/qoder/codec"
import { qoderChatUrl } from "~/services/qoder/endpoints"
import {
  parseQoderModelList,
  qoderModelMappings,
} from "~/services/qoder/models"
import {
  detectQoderStreamError,
  qoderNativeAdapter,
} from "~/services/protocols/qoder-native"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  __resetProviderConnectionsForTest()
})

/** 一份贴近真实响应的 model/list（含聚合条目与未启用条目）。 */
const MODEL_LIST = {
  chat: [
    {
      key: "claude-sonnet-4-6",
      source: "anthropic",
      enable: true,
      display_name: "Claude Sonnet 4.6",
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 200000,
      thinking_config: {
        enabled: {
          efforts: { low: {}, medium: { is_default: true }, high: {} },
        },
      },
    },
    { key: "auto", source: "", enable: true },
    { key: "retired", source: "", enable: false },
  ],
}

function makeConnection(
  overrides: Partial<ProviderConnection> = {},
): ProviderConnection {
  const now = Date.now()
  return {
    id: "qoder-conn",
    name: "Qoder",
    protocol: "qoder-native",
    baseUrl: "https://api3.qoder.sh",
    enabled: true,
    priority: 0,
    credentials: [makeCredential()],
    models: qoderModelMappings(parseQoderModelList(MODEL_LIST)),
    createdAt: now,
    ...overrides,
  } as ProviderConnection
}

function makeCredential(overrides: Partial<ApiCredential> = {}): ApiCredential {
  const now = Date.now()
  return {
    id: "cred-qoder",
    authMode: "bearer",
    value: "jt-token",
    enabled: true,
    status: "ready",
    context: {
      uid: "uid-1",
      machineId: "machine-1",
      name: "Qoder User",
      email: "q@x.dev",
      refreshToken: "jrt-1",
    },
    createdAt: now,
    ...overrides,
  } as ApiCredential
}

/** 一条 Qoder SSE 帧：外层信封 + 内层 OpenAI chunk。 */
function outerFrame(inner: unknown, statusCodeValue = 200): string {
  return `data: ${JSON.stringify({
    statusCodeValue,
    body: typeof inner === "string" ? inner : JSON.stringify(inner),
  })}\n\n`
}

function sseResponse(frames: Array<string>): Response {
  return new Response(frames.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

const chatTarget = (upstreamModelId: string) =>
  ({
    upstreamModelId,
    publicModelId: upstreamModelId,
  }) as unknown as Parameters<
    NonNullable<typeof qoderNativeAdapter.createChatCompletions>
  >[0]["target"]

/** 收集流式事件里的 data 帧（去掉 [DONE]）。 */
async function collectFrames(
  stream: AsyncIterable<{ data?: string }>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const event of stream) {
    if (!event.data || event.data === "[DONE]") continue
    out.push(JSON.parse(event.data) as Record<string, unknown>)
  }
  return out
}

// ── 流内错误 ────────────────────────────────────────────────────────

describe("detectQoderStreamError", () => {
  test("business codes distinguish queues, credits and request refusals from login failures", () => {
    for (const [code, status] of [
      [10605, 503],
      [110, 429],
      [118, 429],
      [416, 400],
      [105, 401],
    ]) {
      const error = detectQoderStreamError({
        data: JSON.stringify({
          statusCodeValue: 403,
          body: JSON.stringify({
            code,
            message: "vendor refusal",
            ...(code === 10605 ?
              { queue: { isQueued: true, retryAfterSeconds: 7 } }
            : {}),
          }),
        }),
      })
      expect(error?.response.status).toBe(status)
      if (code === 10605)
        expect(error?.response.headers.get("Retry-After")).toBe("7")
    }
  })

  test("maps a non-200 statusCodeValue to a legal HTTP status", () => {
    const error = detectQoderStreamError({
      data: JSON.stringify({
        statusCodeValue: 401,
        body: JSON.stringify({ message: "token expired" }),
      }),
    })
    expect(error?.response.status).toBe(401)
    expect(error?.message).toContain("sign in again")
  })

  test("maps a quota failure to 429", () => {
    const error = detectQoderStreamError({
      data: JSON.stringify({
        statusCodeValue: 400,
        body: JSON.stringify({ message: "usage quota exceeded" }),
      }),
    })
    expect(error?.response.status).toBe(429)
  })

  test("keeps a legal upstream status and ignores healthy frames", () => {
    expect(
      detectQoderStreamError({
        data: JSON.stringify({ statusCodeValue: 503, body: "" }),
      })?.response.status,
    ).toBe(503)
    expect(
      detectQoderStreamError({
        data: JSON.stringify({ statusCodeValue: 200, body: "{}" }),
      }),
    ).toBeNull()
    expect(detectQoderStreamError({ data: "not json" })).toBeNull()
    expect(detectQoderStreamError({})).toBeNull()
  })

  test("unwraps a nested details.error.message into the error text", () => {
    const error = detectQoderStreamError({
      data: JSON.stringify({
        statusCodeValue: 500,
        body: JSON.stringify({
          message: "request failed",
          // Qoder 常把真实原因藏在 details 里（JSON 字符串或对象）。
          details: JSON.stringify({
            error: { message: "model overloaded, retry later" },
          }),
        }),
      }),
    })
    expect(error?.response.status).toBe(500)
    expect(error?.message).toBe("request failed: model overloaded, retry later")
  })
})

// ── 模型发现 ────────────────────────────────────────────────────────

describe("qoderNativeAdapter.discoverModels", () => {
  test("uses app models and their configuration instead of the chat scene", async () => {
    const appModel = {
      ...MODEL_LIST.chat[0],
      key: "lmodel",
      source: "system",
      display_name: "QoDuck",
      max_input_tokens: 180000,
    }
    globalThis.fetch = mock(() =>
      Promise.resolve(jsonResponse({ ...MODEL_LIST, app: [appModel] })),
    ) as unknown as typeof fetch

    const models = await qoderNativeAdapter.discoverModels?.({
      connection: makeConnection(),
      credential: makeCredential(),
    })
    expect(models?.map((model) => model.publicId)).toEqual(["lmodel"])
    expect(models?.[0]?.name).toBe("QoDuck")
    expect(models?.[0]?.metadata?.qoderModelConfig).toEqual(appModel)
    expect(models?.[0]?.metadata?.qoderSource).toBe("system")
    expect(models?.[0]?.metadata?.contextWindow).toBe(180000)
  })

  test("an empty app scene does not resurrect chat models", () => {
    expect(parseQoderModelList({ ...MODEL_LIST, app: [] })).toEqual([])
  })

  test("maps model/list into chat mappings with config metadata", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    globalThis.fetch = mock(
      (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers })
        return Promise.resolve(jsonResponse(MODEL_LIST))
      },
    ) as unknown as typeof fetch

    const models = await qoderNativeAdapter.discoverModels?.({
      connection: makeConnection(),
      credential: makeCredential(),
    })

    expect(seen[0]?.url).toBe(
      "https://api3.qoder.sh/algo/api/v2/model/list?Encode=1",
    )
    expect(seen[0]?.headers.Authorization?.startsWith("Bearer COSY.")).toBe(
      true,
    )
    expect(seen[0]?.headers["Cosy-User"]).toBe("uid-1")
    // 聚合条目（auto）与未启用条目都被丢掉。
    expect(models?.map((m) => m.publicId)).toEqual(["claude-sonnet-4-6"])
    expect(models?.[0]?.name).toBe("Claude Sonnet 4.6")
    expect(models?.[0]?.endpoints).toEqual(["chat"])
    expect(models?.[0]?.metadata?.qoderSource).toBe("anthropic")
    expect(
      (models?.[0]?.metadata?.qoderModelConfig as Record<string, unknown>).key,
    ).toBe("claude-sonnet-4-6")
  })

  test("honors a CN connection's gateway baseUrl", async () => {
    const seen: Array<string> = []
    globalThis.fetch = mock((url: string) => {
      seen.push(url)
      return Promise.resolve(jsonResponse(MODEL_LIST))
    }) as unknown as typeof fetch

    await qoderNativeAdapter.discoverModels?.({
      connection: makeConnection({
        baseUrl: "https://gateway.qoder.com.cn",
      }),
      credential: makeCredential(),
    })

    expect(seen[0]).toBe(
      "https://gateway.qoder.com.cn/algo/api/v2/model/list?Encode=1",
    )
  })
})

// ── chat：出站编码 + COSY 头 ────────────────────────────────────────

interface QoderEnvelope {
  session_id: string
  request_id: string
  chat_record_id: string
  request_set_id: string
  business: { id: string; begin_at: number; stage: string; model_key: string }
  model_config: Record<string, unknown>
}

describe("qoderNativeAdapter.createChatCompletions", () => {
  test("keeps queued streams alive across Chat, Messages and Responses without changing completion identity", async () => {
    setQueuePingIntervalForTest(15)
    try {
      let release!: (response: Response) => void
      let chats = 0
      globalThis.fetch = mock(async (input: unknown) => {
        if (String(input).includes("/queue/status"))
          return new Promise<Response>((resolve) => {
            release = resolve
          })
        if (++chats === 1)
          return sseResponse([
            outerFrame({ code: 10605, queue: { isQueued: true } }, 403),
          ])
        return sseResponse([
          outerFrame({
            id: "upstream-id",
            choices: [{ delta: { content: "ready" }, finish_reason: "stop" }],
          }),
        ])
      }) as unknown as typeof fetch
      const result = await qoderNativeAdapter.createChatCompletions!({
        target: chatTarget("claude-sonnet-4-6"),
        connection: makeConnection(),
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          stream: true,
          messages: [{ role: "user", content: "wait" }],
        },
      })
      const iterator = (result.response as AsyncIterable<CopilotStreamEvent>)[
        Symbol.asyncIterator
      ]()
      const ping = await iterator.next()
      expect(ping.value?.event).toBe("ping")
      expect(chats).toBe(1)
      release(
        jsonResponse({
          isQueued: false,
          serviceAvailable: true,
          retryAfterSeconds: 0,
        }),
      )
      const frames: CopilotStreamEvent[] = [ping.value!]
      for (
        let next = await iterator.next();
        !next.done;
        next = await iterator.next()
      )
        frames.push(next.value)
      const chunks = frames
        .filter((frame) => frame.data !== "[DONE]")
        .map((frame) => JSON.parse(frame.data!))
      expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1)
      expect(
        chunks.some((chunk) => chunk.choices[0]?.delta.content === "ready"),
      ).toBe(true)
      const replay = async function* () {
        yield* frames
      }
      const chat = []
      for await (const frame of encodeChatStream(decodeChatStream(replay())))
        chat.push(frame)
      expect(
        chat.some(
          (frame) =>
            frame.event === "ping"
            && JSON.parse(frame.data!).choices.length === 0,
        ),
      ).toBe(true)
      const gemini = []
      for await (const frame of encodeGeminiStream(
        decodeChatStream(replay()),
        "claude-sonnet-4-6",
      ))
        gemini.push(JSON.parse(frame.data!))
      expect(gemini[0].candidates[0].content.parts).toEqual([])
      expect(
        gemini.some((chunk) =>
          chunk.candidates?.[0]?.content.parts.some(
            (part: { text?: string }) => part.text === "ready",
          ),
        ),
      ).toBe(true)
      const messages = []
      for await (const event of encodeMessagesStream(
        decodeChatStream(replay()),
      ))
        messages.push(event)
      expect(messages.some((event) => event.type === "ping")).toBe(true)
      expect(
        messages.some(
          (event) =>
            event.type === "content_block_delta"
            && event.delta.type === "text_delta"
            && event.delta.text === "ready",
        ),
      ).toBe(true)
      const responses = []
      for await (const event of encodeResponsesStream(
        decodeChatStream(replay()),
      ))
        responses.push(JSON.parse(event.data!))
      expect(
        responses.some((event) => event.type === "response.in_progress"),
      ).toBe(true)
      expect(
        responses.some((event) => event.type === "response.completed"),
      ).toBe(true)
    } finally {
      setQueuePingIntervalForTest()
    }
  }, 20_000)

  test("cancels an occupied queue without resending the prompt", async () => {
    const controller = new AbortController()
    let chats = 0
    let queueSignal: AbortSignal | null | undefined
    globalThis.fetch = mock(async (input: unknown, init?: RequestInit) => {
      if (String(input).includes("/queue/status")) {
        queueSignal = init?.signal
        return new Promise<Response>((_resolve, reject) => {
          queueSignal!.addEventListener(
            "abort",
            () => reject(queueSignal!.reason),
            { once: true },
          )
        })
      }
      chats++
      return sseResponse([
        outerFrame({ code: 10605, queue: { isQueued: true } }, 403),
      ])
    }) as unknown as typeof fetch
    const result = await qoderNativeAdapter.createChatCompletions!({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      signal: controller.signal,
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "cancel" }],
      },
    })
    controller.abort(new Error("caller cancelled"))
    const iterator = (result.response as AsyncIterable<CopilotStreamEvent>)[
      Symbol.asyncIterator
    ]()
    await expect(iterator.next()).rejects.toThrow("caller cancelled")
    expect(queueSignal?.aborted).toBe(true)
    expect(chats).toBe(1)
  })

  test("waits for its queue lease and resends the same task with a new request id", async () => {
    const bodies: Array<QoderEnvelope> = []
    const statuses: Array<URL> = []
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("/queue/status")) {
          statuses.push(new URL(String(input)))
          expect(new Headers(init?.headers).get("X-Session-ID")).toBe(
            bodies[0]!.session_id,
          )
          return jsonResponse({
            data: {
              isQueued: false,
              serviceAvailable: true,
              retryAfterSeconds: 0,
            },
          })
        }
        bodies.push(
          JSON.parse(
            Buffer.from(decodeRequestBody(String(init?.body))).toString(),
          ),
        )
        if (bodies.length === 1)
          return sseResponse([
            outerFrame(
              {
                code: 10605,
                message: "busy",
                queue: {
                  isQueued: true,
                  queueType: "p3",
                  retryAfterSeconds: 1,
                },
              },
              403,
            ),
          ])
        return sseResponse([
          outerFrame({
            choices: [{ delta: { content: "ready" }, finish_reason: "stop" }],
          }),
        ])
      },
    ) as unknown as typeof fetch
    const result = await qoderNativeAdapter.createChatCompletions!({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: false,
        messages: [{ role: "user", content: "queue test" }],
      },
    })
    expect(
      (result.response as ChatCompletionResponse).choices[0]?.message.content,
    ).toBe("ready")
    expect(statuses).toHaveLength(1)
    expect(statuses[0]!.searchParams.get("requestSetId")).toBe(
      bodies[0]!.request_set_id,
    )
    expect(statuses[0]!.searchParams.get("queueType")).toBe("p3")
    expect(bodies[1]!.request_set_id).toBe(bodies[0]!.request_set_id)
    expect(bodies[1]!.request_id).not.toBe(bodies[0]!.request_id)
    expect(bodies[1]!.business.stage).toBe("start")
  })

  test("does not wait in a queue when dispatch has another route", async () => {
    globalThis.fetch = mock(async () =>
      sseResponse([
        outerFrame(
          {
            code: 10605,
            message: "busy",
            queue: { isQueued: true, retryAfterSeconds: 3 },
          },
          403,
        ),
      ]),
    ) as unknown as typeof fetch
    try {
      await qoderNativeAdapter.createChatCompletions!({
        target: chatTarget("claude-sonnet-4-6"),
        connection: makeConnection(),
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          stream: true,
          messages: [{ role: "user", content: "use backup" }],
        },
        ctx: { hasFallback: () => true },
      })
      throw new Error("expected queue refusal")
    } catch (error) {
      expect((error as { response: Response }).response.status).toBe(503)
      expect(
        (error as { response: Response }).response.headers.get("Retry-After"),
      ).toBe("3")
    }
  })

  test("retries nameless native tools only before output and keeps arguments until a name arrives", async () => {
    let calls = 0
    globalThis.fetch = mock(async () => {
      calls++
      if (calls === 1)
        return sseResponse([
          outerFrame({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "bad", function: { arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        ])
      return sseResponse([
        outerFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "good", function: { arguments: '{"tz":' } },
                ],
              },
            },
          ],
        }),
        outerFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { name: "clock", arguments: '"UTC"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      ])
    }) as unknown as typeof fetch
    const result = await qoderNativeAdapter.createChatCompletions!({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: false,
        messages: [{ role: "user", content: "time" }],
      },
    })
    expect(calls).toBe(2)
    expect(
      (result.response as ChatCompletionResponse).choices[0]!.message
        .tool_calls,
    ).toMatchObject([
      {
        id: "good",
        type: "function",
        function: { name: "clock", arguments: '{"tz":"UTC"}' },
      },
    ])
  })

  test("learns a refused output ceiling and keeps smaller future budgets", async () => {
    const budgets: Array<number> = []
    const connection = makeConnection({ id: "cap-regression" })
    globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
      const envelope = JSON.parse(
        Buffer.from(decodeRequestBody(String(init?.body))).toString(),
      ) as { parameters: { max_tokens: number } }
      budgets.push(envelope.parameters.max_tokens)
      if (budgets.length === 1)
        return new Response(
          JSON.stringify({
            message: "Error in upstream response",
            details: {
              error: { message: "Range of max_tokens should be [1, 2048]" },
            },
          }),
          { status: 400 },
        )
      return sseResponse([
        outerFrame({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        }),
      ])
    }) as unknown as typeof fetch
    for (const max_tokens of [9000, 8000, 512])
      await qoderNativeAdapter.createChatCompletions!({
        target: chatTarget("claude-sonnet-4-6"),
        connection,
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          max_tokens,
          max_completion_tokens: max_tokens,
          messages: [{ role: "user", content: "ceiling" }],
        },
      })
    expect(budgets).toEqual([9000, 2048, 2048, 512])
  })

  test("keeps one Qoder task across tool rounds and isolates sessions and callers", async () => {
    const bodies: Array<QoderEnvelope> = []
    globalThis.fetch = mock(async (_url: unknown, init: { body: string }) => {
      bodies.push(
        JSON.parse(Buffer.from(decodeRequestBody(init.body)).toString("utf8")),
      )
      return sseResponse([
        outerFrame({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        }),
      ])
    }) as unknown as typeof fetch
    const messages: ChatCompletionsPayload["messages"] = [
      { role: "system", content: "initial system" },
      { role: "user", content: `task-${randomUUID()}` },
    ]
    const call = async (
      history: ChatCompletionsPayload["messages"],
      session = "session-a",
      scope = "caller-a",
      promptCacheKey?: string,
    ) => {
      await qoderNativeAdapter.createChatCompletions?.({
        target: chatTarget("claude-sonnet-4-6"),
        connection: makeConnection(),
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          messages: history,
          prompt_cache_key: promptCacheKey,
        },
        ctx: {
          forwardedHeaders: { "x-deepseek-harness-session-id": session },
          transcriptScopeId: scope,
        },
      })
      return bodies.at(-1)!
    }
    const first = await call(messages)
    const round: ChatCompletionsPayload["messages"] = [
      ...messages,
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_one",
            type: "function",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_one", content: "result" },
    ]
    round[0] = { role: "system", content: "updated system" }
    const second = await call(round)
    expect(first.session_id).toMatch(/^[a-f0-9-]{36}$/)
    expect(first.session_id).not.toBe("session-a")
    expect(second.session_id).toBe(first.session_id)
    expect(second.request_set_id).toBe(first.request_set_id)
    expect(first.business.id).toBe(first.request_set_id)
    expect(second.business).toMatchObject({
      id: first.business.id,
      begin_at: first.business.begin_at,
      stage: "processing",
    })
    expect(first.business.stage).toBe("start")
    expect(second.request_id).not.toBe(first.request_id)
    expect(second.chat_record_id).toBe(second.request_id)
    const next = await call([
      ...round,
      { role: "user", content: messages[1]!.content },
    ])
    expect(next.session_id).toBe(first.session_id)
    expect(next.request_set_id).not.toBe(first.request_set_id)
    expect(next.business.stage).toBe("start")
    const otherSession = await call(messages, "session-b")
    const otherCaller = await call(messages, "session-a", "caller-b")
    for (const other of [otherSession, otherCaller]) {
      expect(other.session_id).not.toBe(first.session_id)
      expect(other.request_set_id).not.toBe(first.request_set_id)
    }
    const fallback = await call(messages, "")
    const fallbackRound = await call([...messages, ...round.slice(2)], "")
    expect(fallbackRound.session_id).toBe(fallback.session_id)
    expect(fallbackRound.request_set_id).toBe(fallback.request_set_id)
    const keyed = await call(messages, "", "caller-a", "cache-key-a")
    const keyedRound = await call(round, "", "caller-a", "cache-key-a")
    expect(keyedRound.session_id).toBe(keyed.session_id)
    expect(keyedRound.request_set_id).toBe(keyed.request_set_id)
    const otherKey = await call(messages, "", "caller-a", "cache-key-b")
    expect(otherKey.session_id).not.toBe(keyed.session_id)

    // A failed opening must not claim the task already answered a call.
    globalThis.fetch = mock(async (_url: unknown, init: { body: string }) => {
      bodies.push(
        JSON.parse(Buffer.from(decodeRequestBody(init.body)).toString("utf8")),
      )
      return sseResponse([outerFrame("unavailable", 503)])
    }) as unknown as typeof fetch
    await expect(call(messages, "retry-session")).rejects.toMatchObject({
      response: { status: 503 },
    })
    const retryOpening = bodies.at(-1)!
    globalThis.fetch = mock(async (_url: unknown, init: { body: string }) => {
      bodies.push(
        JSON.parse(Buffer.from(decodeRequestBody(init.body)).toString("utf8")),
      )
      return sseResponse([
        outerFrame({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        }),
      ])
    }) as unknown as typeof fetch
    const retry = await call(messages, "retry-session")
    expect(retry.request_set_id).toBe(retryOpening.request_set_id)
    expect(retry.business.stage).toBe("start")
    let now = Date.now()
    const clock = spyOn(Date, "now").mockImplementation(() => now)
    try {
      const opening = await call(messages, "idle-session")
      now += 2 * 60 * 60_000 - 1
      const active = await call(round, "idle-session")
      expect(active.request_set_id).toBe(opening.request_set_id)
      now += 2 * 60 * 60_000
      const expired = await call(round, "idle-session")
      expect(expired.session_id).toBe(opening.session_id)
      expect(expired.request_set_id).not.toBe(opening.request_set_id)
      expect(expired.business.stage).toBe("start")
    } finally {
      clock.mockRestore()
    }
  })

  test("builds the client model_config instead of echoing model-list metadata", async () => {
    const bodies: Array<QoderEnvelope> = []
    globalThis.fetch = mock(async (_url: unknown, init: { body: string }) => {
      bodies.push(
        JSON.parse(Buffer.from(decodeRequestBody(init.body)).toString("utf8")),
      )
      return sseResponse([
        outerFrame({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        }),
      ])
    }) as unknown as typeof fetch
    for (const effort of ["none", "high"] as const) {
      const connection = makeConnection()
      const mapping = connection.models![0]!
      mapping.metadata = {
        ...mapping.metadata,
        qoderModelConfig: {
          ...MODEL_LIST.chat[0],
          thinking_config: {
            ...MODEL_LIST.chat[0]!.thinking_config,
            disabled: {},
          },
          minimal_version: { cli: "999.0.0" },
          strategies: ["auto"],
          url: "https://not-used.test",
        },
      }
      await qoderNativeAdapter.createChatCompletions?.({
        target: chatTarget("claude-sonnet-4-6"),
        connection,
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          reasoning_effort: effort,
          messages: [{ role: "user", content: "hi" }],
        },
      })
      expect(bodies.at(-1)!.model_config).toEqual({
        key: "claude-sonnet-4-6",
        display_name: "Claude Sonnet 4.6",
        model: "",
        format: "openai",
        is_vl: true,
        is_reasoning: effort !== "none",
        api_key: "",
        url: "",
        source: "anthropic",
        max_input_tokens: 200000,
      })
      expect(bodies.at(-1)!.business.model_key).toBe("claude-sonnet-4-6")
    }
  })

  test.each([false, true])(
    "separates native calls sharing an index, including mixed XML tools (stream=%s)",
    async (stream) => {
      const deltas = [
        {
          tool_calls: [
            {
              index: 0,
              id: "first",
              type: "function",
              function: { name: "read", arguments: '{"p":' },
            },
          ],
        },
        {
          tool_calls: [
            { index: 0, id: "first", function: { arguments: '"a"}' } },
          ],
        },
        { content: '<tool_call>{"name":"clock","arguments":{}}</tool_call>' },
        {
          tool_calls: [
            {
              index: 0,
              id: "second",
              type: "function",
              function: { name: "write", arguments: '{"p":' },
            },
          ],
        },
        { tool_calls: [{ index: 0, function: { arguments: '"b"}' } }] },
        {
          tool_calls: [
            {
              index: 2,
              id: "third",
              type: "function",
              function: { name: "remove", arguments: '{"p":"c"}' },
            },
          ],
        },
      ]
      globalThis.fetch = mock(async () =>
        sseResponse([
          ...deltas.map((delta) =>
            outerFrame({ choices: [{ delta, finish_reason: null }] }),
          ),
          outerFrame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        ]),
      ) as unknown as typeof fetch
      const result = await qoderNativeAdapter.createChatCompletions?.({
        target: chatTarget("claude-sonnet-4-6"),
        connection: makeConnection(),
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          stream,
          messages: [{ role: "user", content: "tools" }],
        },
      })
      const calls = new Map<
        number,
        { id: string; name: string; args: string }
      >()
      if (stream) {
        for (const frame of await collectFrames(
          (result as { response: AsyncIterable<{ data?: string }> }).response,
        )) {
          const choices = frame.choices as ChatCompletionChunk["choices"]
          for (const tc of choices[0]?.delta?.tool_calls ?? []) {
            const old = calls.get(tc.index) ?? { id: "", name: "", args: "" }
            calls.set(tc.index, {
              id: tc.id ?? old.id,
              name: old.name + (tc.function?.name ?? ""),
              args: old.args + (tc.function?.arguments ?? ""),
            })
          }
        }
      } else {
        const response = result!.response as ChatCompletionResponse
        response.choices[0]!.message.tool_calls!.forEach((tc, i) =>
          calls.set(i, {
            id: tc.id,
            name: tc.function.name,
            args: tc.function.arguments,
          }),
        )
      }
      const ordered = [...calls.values()]
      expect(ordered.map((tc) => [tc.name, JSON.parse(tc.args)])).toEqual([
        ["read", { p: "a" }],
        ["clock", {}],
        ["write", { p: "b" }],
        ["remove", { p: "c" }],
      ])
      expect(
        ordered.map((tc) => tc.id).filter((id) => !id.startsWith("call_")),
      ).toEqual(["first", "second", "third"])
    },
  )

  test("replays readable assistant thinking once in the outgoing envelope", async () => {
    const histories: Array<{
      reasoning: Partial<ChatCompletionsPayload["messages"][number]>
      expected?: string
    }> = [
      {
        reasoning: { reasoning_content: "first thought" },
        expected: "first thought",
      },
      {
        reasoning: { reasoning_text: "alias thought", reasoning_content: "" },
        expected: "alias thought",
      },
      {
        reasoning: { reasoning: "fallback thought" },
        expected: "fallback thought",
      },
      {
        reasoning: {
          reasoning_details: [
            { type: "reasoning.text", text: "part one" },
            { type: "reasoning.text", text: "; part two" },
          ],
        },
        expected: "part one; part two",
      },
      {
        reasoning: {
          reasoning_content: "same thought",
          reasoning_details: [{ type: "reasoning.text", text: "same thought" }],
        },
        expected: "same thought",
      },
      {
        reasoning: {
          content: [
            { type: "reasoning", text: "part thought" },
            { type: "text", text: "answer" },
          ],
        },
        expected: "part thought",
      },
      {
        reasoning: { content: null, reasoning_content: "tool-only thought" },
        expected: "tool-only thought",
      },
      { reasoning: { reasoning_content: " \n " } },
    ]
    for (const { reasoning, expected } of histories) {
      for (const withTool of [false, true]) {
        if (reasoning.content === null && !withTool) continue
        let sentBody = ""
        globalThis.fetch = mock(
          async (_url: unknown, init: { body: string }) => {
            sentBody = init.body
            return sseResponse([
              outerFrame({
                choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
              }),
            ])
          },
        ) as unknown as typeof fetch
        await qoderNativeAdapter.createChatCompletions?.({
          target: chatTarget("claude-sonnet-4-6"),
          connection: makeConnection(),
          credential: makeCredential(),
          payload: {
            model: "claude-sonnet-4-6",
            messages: [
              { role: "user", content: "earlier question" },
              {
                role: "assistant",
                content: "answer",
                ...reasoning,
                ...(withTool && {
                  tool_calls: [
                    {
                      id: "call_history",
                      type: "function" as const,
                      function: {
                        name: "read_file",
                        arguments: '{"path":"old.ts"}',
                      },
                    },
                  ],
                }),
              },
              ...(withTool ?
                [
                  {
                    role: "tool" as const,
                    tool_call_id: "call_history",
                    content: "old contents",
                  },
                ]
              : []),
              {
                role: "assistant",
                content: null,
                reasoning_content: "thought-only turn",
              },
              {
                role: "user",
                content: "continue",
                reasoning_content: "not assistant thinking",
              },
            ],
          },
        })
        const envelope = JSON.parse(
          Buffer.from(decodeRequestBody(sentBody)).toString("utf8"),
        )
        const assistants = envelope.messages.filter(
          (message: { role: string }) => message.role === "assistant",
        )
        expect(assistants).toHaveLength(1)
        expect(assistants[0].reasoning_content).toBe(expected)
        expect(JSON.stringify(assistants[0].content)).not.toContain(
          expected ?? "not assistant thinking",
        )
        expect(envelope.messages.at(-1).reasoning_content).toBeUndefined()
        if (withTool) {
          expect(assistants[0].tool_calls[0].id).toBe("call_history")
          expect(
            envelope.messages.find(
              (message: { role: string }) => message.role === "tool",
            ),
          ).toMatchObject({
            tool_call_id: "call_history",
            content: "old contents",
          })
        }
      }
    }
  })

  test("sends the encoded envelope with COSY and model headers", async () => {
    const seen: Array<{
      url: string
      headers: Record<string, string>
      body: string
    }> = []
    globalThis.fetch = mock(
      (
        url: string,
        init: { headers: Record<string, string>; body: string },
      ) => {
        seen.push({ url, headers: init.headers, body: init.body })
        return Promise.resolve(
          sseResponse([
            outerFrame({
              id: "c1",
              created: 1700000000,
              choices: [
                { index: 0, delta: { content: "hi" }, finish_reason: null },
              ],
            }),
            outerFrame({
              id: "c1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 7,
                completion_tokens: 2,
                total_tokens: 9,
              },
            }),
          ]),
        )
      },
    ) as unknown as typeof fetch

    const result = await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        max_tokens: 4096,
        messages: [
          { role: "system", content: "be terse" },
          { role: "user", content: "hi" },
        ],
        tools: [
          {
            type: "function",
            function: { name: "get_time", parameters: { type: "object" } },
          },
        ],
      },
    })

    const call = seen[0]!
    expect(call.url).toBe(qoderChatUrl())
    // wire body 是自定义编码串，不是 JSON 引号包裹。
    expect(call.body.startsWith("{")).toBe(false)
    expect(call.headers["Accept"]).toBe("text/event-stream")
    expect(call.headers["X-Model-Key"]).toBe("claude-sonnet-4-6")
    expect(call.headers["X-Model-Source"]).toBe("anthropic")
    expect(call.headers["Authorization"]?.startsWith("Bearer COSY.")).toBe(true)
    expect(call.headers["Cosy-MachineId"]).toBe("machine-1")
    // 签名覆盖 path（去掉 /algo 与 query），且 body 参与签名。
    expect(call.headers["Cosy-Date"]).toMatch(/^\d+$/)

    // 解码回明文封套：模型配置原样回传、思考档位来自模型自身默认值。
    const envelope = JSON.parse(
      Buffer.from(decodeRequestBody(call.body)).toString("utf8"),
    ) as Record<string, unknown>
    expect(envelope.agent_id).toBe("agent_common")
    expect(envelope.task_id).toBe("common")
    expect(envelope.session_type).toBe("app")
    expect(
      (envelope.parameters as Record<string, unknown>).enable_thinking,
    ).toBe(true)
    expect(
      (envelope.parameters as Record<string, unknown>).reasoning_effort,
    ).toBe("medium")
    expect((envelope.parameters as Record<string, unknown>).max_tokens).toBe(
      4096,
    )
    expect((envelope.model_config as Record<string, unknown>).key).toBe(
      "claude-sonnet-4-6",
    )
    const messages = envelope.messages as Array<Record<string, unknown>>
    expect(messages[0]?.role).toBe("system")
    expect(JSON.stringify(messages[0])).toContain("be terse")
    expect(messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
      ],
      contents: [
        { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
      ],
    })
    expect(envelope.tools).toHaveLength(1)

    const frames = await collectFrames(
      (result as { response: AsyncIterable<{ data?: string }> }).response,
    )
    expect(frames[0]?.object).toBe("chat.completion.chunk")
    expect(frames.at(-1)?.usage).toMatchObject({ prompt_tokens: 7 })
  })

  test("lifts embedded <tool_call> XML into native tool_calls", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        sseResponse([
          outerFrame({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: {
                  content:
                    'Sure. <tool_call><function=get_time><parameter=tz>"UTC"</parameter></function></tool_call> done',
                },
                finish_reason: null,
              },
            ],
          }),
          outerFrame({
            id: "c1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
        ]),
      ),
    ) as unknown as typeof fetch

    const result = await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "time?" }],
      },
    })
    const frames = await collectFrames(
      (result as { response: AsyncIterable<{ data?: string }> }).response,
    )
    const contents = frames
      .map(
        (f) =>
          (f.choices as Array<{ delta?: { content?: string } }>)[0]?.delta
            ?.content,
      )
      .filter((c): c is string => typeof c === "string")
    expect(contents.join("")).toBe("Sure.  done")

    const callFrame = frames.find(
      (f) =>
        (f.choices as Array<{ delta?: { tool_calls?: unknown } }>)[0]?.delta
          ?.tool_calls,
    )
    const call = (
      callFrame!.choices as Array<{
        delta: {
          tool_calls: Array<{
            index: number
            id: string
            function: { name: string; arguments: string }
          }>
        }
      }>
    )[0]!.delta.tool_calls[0]!
    expect(call.function.name).toBe("get_time")
    expect(JSON.parse(call.function.arguments)).toEqual({ tz: "UTC" })
    expect(call.id.startsWith("call_")).toBe(true)
    // sawTool ⇒ finish_reason 归一到 tool_calls，客户端才会去执行。
    const finish = frames.at(-1)?.choices as Array<{ finish_reason?: string }>
    expect(finish[0]?.finish_reason).toBe("tool_calls")
  })

  test("preserves upstream tool_call ids and reasoning deltas", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        sseResponse([
          outerFrame({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: { reasoning_content: " thinking" },
                finish_reason: null,
              },
            ],
          }),
          outerFrame({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_upstream_1",
                      type: "function",
                      function: { name: "read_file", arguments: '{"p":' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
          outerFrame({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: '"a"}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
          outerFrame({
            id: "c1",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        ]),
      ),
    ) as unknown as typeof fetch

    const result = await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "read" }],
      },
    })
    const frames = await collectFrames(
      (result as { response: AsyncIterable<{ data?: string }> }).response,
    )
    const reasoning = frames
      .map(
        (f) =>
          (f.choices as Array<{ delta?: { reasoning_content?: string } }>)[0]
            ?.delta?.reasoning_content,
      )
      .filter((c): c is string => typeof c === "string")
    expect(reasoning.join("")).toBe(" thinking")

    const ids = frames.flatMap((f) =>
      (
        (
          f.choices as Array<{
            delta?: { tool_calls?: Array<{ id?: string }> }
          }>
        )[0]?.delta?.tool_calls ?? []
      )
        .map((tc) => tc.id)
        .filter((id): id is string => typeof id === "string"),
    )
    expect(ids).toEqual(["call_upstream_1"])
  })

  test("aggregates for a non-stream request", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        sseResponse([
          outerFrame({
            id: "c1",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Hel" },
                finish_reason: null,
              },
            ],
          }),
          outerFrame({
            id: "c1",
            choices: [
              { index: 0, delta: { content: "lo" }, finish_reason: null },
            ],
          }),
          outerFrame({
            id: "c1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          }),
        ]),
      ),
    ) as unknown as typeof fetch

    const result = await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "hi" }],
      },
    })
    const response = (
      result as unknown as { response: Record<string, unknown> }
    ).response
    expect(response.object).toBe("chat.completion")
    expect(response.model).toBe("claude-sonnet-4-6")
    const choice = (response.choices as Array<Record<string, unknown>>)[0]
    expect(choice?.finish_reason).toBe("stop")
    expect(choice?.message).toMatchObject({
      role: "assistant",
      content: "Hello",
    })
  })

  test("rejects when the first frame carries an upstream failure", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        sseResponse([outerFrame(JSON.stringify({ message: "boom" }), 503)]),
      ),
    ) as unknown as typeof fetch

    await expect(
      qoderNativeAdapter.createChatCompletions?.({
        target: chatTarget("claude-sonnet-4-6"),
        connection: makeConnection(),
        credential: makeCredential(),
        payload: {
          model: "claude-sonnet-4-6",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        },
      }),
    ).rejects.toMatchObject({ response: { status: 503 } })
  })

  test("surfaces a mid-stream failure instead of a silent cutoff", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        sseResponse([
          outerFrame({
            id: "c1",
            choices: [
              { index: 0, delta: { content: "par" }, finish_reason: null },
            ],
          }),
          outerFrame(JSON.stringify({ message: "usage quota exceeded" }), 429),
        ]),
      ),
    ) as unknown as typeof fetch

    const result = await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
    })
    await expect(
      collectFrames(
        (result as { response: AsyncIterable<{ data?: string }> }).response,
      ),
    ).rejects.toMatchObject({ response: { status: 429 } })
  })

  test("refuses a model without its upstream configuration", async () => {
    const fetchMock = mock(() => Promise.resolve(sseResponse([])))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(
      qoderNativeAdapter.createChatCompletions?.({
        target: chatTarget("unknown-model"),
        connection: makeConnection({ models: [] }),
        credential: makeCredential(),
        payload: {
          model: "unknown-model",
          messages: [{ role: "user", content: "hi" }],
        },
      }),
    ).rejects.toMatchObject({ response: { status: 400 } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("forwards the usage-only chunk that arrives after finish_reason", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        sseResponse([
          outerFrame({
            id: "c1",
            created: 1700000000,
            choices: [
              { index: 0, delta: { content: "hi" }, finish_reason: null },
            ],
          }),
          // finish_reason 先走，usage 跟在它**之后**的独立 chunk 里——
          // 读到 finish 就 break 的话整份 token 统计会丢。
          outerFrame({
            id: "c1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
          outerFrame({
            id: "c1",
            choices: [],
            usage: {
              prompt_tokens: 11,
              completion_tokens: 5,
              total_tokens: 16,
            },
          }),
        ]),
      ),
    ) as unknown as typeof fetch

    const result = await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      },
    })
    const frames = await collectFrames(
      (result as { response: AsyncIterable<{ data?: string }> }).response,
    )

    const finishes = frames.flatMap(
      (f) =>
        (f.choices as Array<{ finish_reason?: string | null }> | undefined)
          ?.filter((c) => c.finish_reason)
          .map((c) => c.finish_reason) ?? [],
    )
    expect(finishes).toEqual(["stop"])

    const usageFrame = frames.find((f) => f.usage)
    expect(usageFrame?.usage).toMatchObject({
      prompt_tokens: 11,
      completion_tokens: 5,
      total_tokens: 16,
    })
    // usage 独占一帧且不带 finish_reason，聚合端才能正确记账。
    expect(usageFrame?.choices).toEqual([])
  })

  test("lifts tool-result images into the following user turn", async () => {
    let sentBody = ""
    globalThis.fetch = mock(
      (
        _url: string,
        init: { headers: Record<string, string>; body: string },
      ) => {
        sentBody = init.body
        return Promise.resolve(
          sseResponse([
            outerFrame({
              id: "c1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            }),
          ]),
        )
      },
    ) as unknown as typeof fetch

    await qoderNativeAdapter.createChatCompletions?.({
      target: chatTarget("claude-sonnet-4-6"),
      connection: makeConnection(),
      credential: makeCredential(),
      payload: {
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [
          { role: "user", content: "look at this" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "screenshot",
                  // 有客户端把 arguments 发成对象，落库前归一成字符串。
                  arguments: { region: "full" } as unknown as string,
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: [
              { type: "text", text: "captured" },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,AAA" },
              },
            ],
          },
          { role: "user", content: "next" },
        ],
      },
    })

    const envelope = JSON.parse(
      Buffer.from(decodeRequestBody(sentBody)).toString("utf8"),
    ) as Record<string, unknown>
    const messages = envelope.messages as Array<Record<string, unknown>>

    const assistant = messages.find((m) => m.role === "assistant")
    expect(
      (
        assistant?.tool_calls as Array<{
          function: { arguments: unknown }
        }>
      )[0]?.function.arguments,
    ).toBe('{"region":"full"}')

    const tool = messages.find((m) => m.role === "tool")
    expect(tool?.tool_call_id).toBe("call_1")
    expect(String(tool?.content)).toContain("captured")
    expect(String(tool?.content)).toContain("it follows in the next message")
    // tool 的 content 是纯文本：图片已拆走。
    expect(String(tool?.content)).not.toContain("data:image")

    // 图片 + 注记被并进下一个 user 消息的块开头。
    const followUp = messages.find(
      (m) =>
        m.role === "user"
        && Array.isArray(m.content)
        && (m.content as Array<{ text?: string }>).some(
          (b) => b.text === "next",
        ),
    )
    const blocks = followUp?.content as Array<Record<string, unknown>>
    expect(blocks[0]?.text).toBe(
      "[From the result of screenshot (tool call call_1):]",
    )
    expect(blocks[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAA" },
    })
    expect(blocks[2]).toEqual({
      type: "text",
      text: "next",
      cache_control: { type: "ephemeral" },
    })
  })
})

describe("Qoder decode speed samples", () => {
  test.each([
    {
      name: "single output with a slow usage tail",
      gap: 600,
      content: ["hello"],
      eligible: false,
    },
    { name: "multi-frame burst", gap: 0, content: ["a", "b"], eligible: false },
    {
      name: "short measurement window",
      gap: 99,
      content: ["a", "b"],
      eligible: false,
    },
    {
      name: "sustained stream at the window boundary",
      gap: 100,
      content: ["a", "b"],
      eligible: true,
    },
    {
      name: "XML tools after sustained text and before more text",
      gap: 200,
      content: [
        "hello",
        " world",
        "<tool_call><function=get_time>",
        '<parameter=tz>"UTC"</parameter></function>',
        "</tool_call>",
        "done",
      ],
      eligible: false,
    },
  ])(
    "$name keeps usage and end-to-end TPS but gates decode TPS",
    async ({ gap, content, eligible }) => {
      let c: Context | undefined
      const app = new Hono().get("/", (context) => {
        c = context
        return context.text("ok")
      })
      await app.request("/")
      if (!c) throw new Error("Missing context")
      startRequestPerformance(c, 0)
      markPerformanceOutput(c, 0)
      let now = 0
      const clock = spyOn(performance, "now").mockImplementation(() => now)
      try {
        globalThis.fetch = mock(async () =>
          sseResponse([
            ...content.map((text) =>
              outerFrame({
                choices: [{ delta: { content: text }, finish_reason: null }],
              }),
            ),
            outerFrame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
            outerFrame({
              choices: [],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 300,
                total_tokens: 310,
              },
            }),
          ]),
        ) as unknown as typeof fetch
        const result = await qoderNativeAdapter.createChatCompletions?.({
          target: chatTarget("claude-sonnet-4-6"),
          connection: makeConnection(),
          credential: makeCredential(),
          payload: {
            model: "claude-sonnet-4-6",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          },
          ctx: { c },
        })
        const frames: Array<Record<string, unknown>> = []
        for await (const event of (
          result as { response: AsyncIterable<{ data?: string }> }
        ).response) {
          if (event.data && event.data !== "[DONE]")
            frames.push(JSON.parse(event.data))
          now += gap
        }
        expect(frames.find((frame) => frame.usage)?.usage).toEqual({
          prompt_tokens: 10,
          completion_tokens: 300,
          total_tokens: 310,
        })
        if (content.some((text) => text.includes("<tool_call>"))) {
          expect(JSON.stringify(frames)).toContain('"name":"get_time"')
        }
        const row: UsageRawRow = {
          model: "claude-sonnet-4-6",
          provider: "qoder",
          account_id: "account",
          user_id: null,
          prompt_tokens: 10,
          completion_tokens: 300,
          total_tokens: 310,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cache_unknown: 0,
          cost: 0,
          timestamp: 0,
          ttft_ms: 9400,
          tps: 30,
          streaming: 1,
          performance_json: JSON.stringify(
            requestPerformanceSnapshot(c, true, 600),
          ),
        }
        const summary = computePerformanceSummary([row])
        expect(summary.avgStreamingTps).toBe(30)
        expect(summary.avgDecodeTps).toBe(eligible ? 500 : null)
        expect(summary.decodeSamples).toBe(eligible ? 1 : 0)
        const [detail] = computePerformanceDetails([row])
        expect(detail?.generationTps).toBe(eligible ? 500 : null)
        expect(detail?.generationSamples).toBe(eligible ? 1 : 0)
      } finally {
        clock.mockRestore()
      }
    },
  )
})

// ── 端到端路由 ──────────────────────────────────────────────────────

describe("Qoder end-to-end routing", () => {
  const isolationRoot = PATHS.APP_DIR
  let tempAppDir = ""
  const originalApiKey = state.legacyApiKey

  beforeEach(async () => {
    tempAppDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `qoder-e2e-${randomUUID()}-`),
    )
    redirectPathsToDir(tempAppDir)
    __resetProviderConnectionsForTest()
    statsStore.clearUsageStatsForTest()
    resetProtectedRouteGuardForTest()
    state.legacyApiKey = undefined
    // 必须用 upsert（而不是 createConnection）：COSY 签名要读 credential.context
    // 里的 uid / machineId，而 createConnection 的入参不接受 context。
    upsertProviderConnection(
      makeConnection({
        id: "qoder-e2e",
        name: "Qoder",
      }),
    )
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    cancelAllOAuthRefreshTimers()
    redirectPathsToDir(isolationRoot)
    __resetProviderConnectionsForTest()
    state.legacyApiKey = originalApiKey
    if (tempAppDir) {
      await fs.rm(tempAppDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  test("recovers authentication through the live adapter and does not rotate again on immediate refusal", async () => {
    let chats = 0
    let refreshes = 0
    let refuse = false
    globalThis.fetch = mock(async (input: unknown) => {
      if (String(input).includes("/refresh")) {
        refreshes++
        return jsonResponse({
          token: "jt-new",
          refresh_token: "rotated",
          expires_in: 3600_000,
        })
      }
      if (++chats === 1 || refuse)
        return jsonResponse({ code: 105, message: "expired" }, 401)
      return sseResponse([
        outerFrame({
          choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }],
        }),
      ])
    }) as unknown as typeof fetch
    const connection = getProviderConnection("qoder-e2e")!
    const call = () =>
      qoderNativeAdapter.createChatCompletions!({
        target: chatTarget("claude-sonnet-4-6"),
        connection,
        credential: connection.credentials.at(0)!,
        payload: {
          model: "claude-sonnet-4-6",
          stream: false,
          messages: [{ role: "user", content: "auth" }],
        },
      })
    const result = await call()
    expect(
      (result.response as ChatCompletionResponse).choices[0]?.message.content,
    ).toBe("recovered")
    expect(getProviderConnection(connection.id)?.credentials[0]?.value).toBe(
      "jt-new",
    )
    expect(chats).toBe(2)
    expect(refreshes).toBe(1)
    refuse = true
    await expect(call()).rejects.toThrow("sign in again")
    expect(chats).toBe(3)
    expect(refreshes).toBe(1)
  })

  test.each(["chat/completions", "messages", "responses"])(
    "%s preserves the incoming session header through dispatch and translation",
    async (wire) => {
      const bodies: Array<QoderEnvelope> = []
      globalThis.fetch = mock(async (_url: unknown, init: { body: string }) => {
        bodies.push(
          JSON.parse(
            Buffer.from(decodeRequestBody(init.body)).toString("utf8"),
          ),
        )
        return sseResponse([
          outerFrame({
            choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          }),
        ])
      }) as unknown as typeof fetch
      const session = randomUUID()
      for (const system of ["first instructions", "updated instructions"]) {
        const response = await server.fetch(
          new Request(`http://localhost/v1/${wire}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-deepseek-harness-session-id": session,
            },
            body: JSON.stringify({
              model: "claude-sonnet-4-6",
              stream: false,
              ...(wire === "responses" ?
                { instructions: system, input: "same task" }
              : wire === "messages" ?
                {
                  system,
                  max_tokens: 1024,
                  messages: [{ role: "user", content: "same task" }],
                }
              : {
                  messages: [
                    { role: "system", content: system },
                    { role: "user", content: "same task" },
                  ],
                }),
            }),
          }),
        )
        expect(response.status).toBe(200)
        await response.text()
      }
      expect(bodies).toHaveLength(2)
      expect(bodies[1]!.session_id).toBe(bodies[0]!.session_id)
      expect(bodies[1]!.request_set_id).toBe(bodies[0]!.request_set_id)
      expect(bodies[1]!.business.stage).toBe("processing")
      expect(bodies[1]!.session_id).not.toBe(session)
    },
  )

  test.each([
    { wire: "messages", stream: false },
    { wire: "responses", stream: false },
    { wire: "messages", stream: true },
    { wire: "responses", stream: true },
  ] as const)(
    "$wire stream=$stream keeps thinking, text and tools in upstream order",
    async ({ wire, stream }) => {
      let sentBody = ""
      globalThis.fetch = mock(async (_url: unknown, init: { body: string }) => {
        sentBody = init.body
        const deltas = [
          { reasoning_content: "first thought" },
          { content: "intro." },
          {
            tool_calls: [
              {
                index: 0,
                id: "call_read",
                type: "function",
                function: { name: "read_file", arguments: '{"path":' },
              },
            ],
          },
          { reasoning_content: "second, longer thought" },
          { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] },
          { content: "after tool." },
        ]
        return sseResponse([
          ...deltas.map((delta) =>
            outerFrame({
              id: "ordered",
              created: 1700000000,
              choices: [{ index: 0, delta, finish_reason: null }],
            }),
          ),
          outerFrame({
            id: "ordered",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
          outerFrame({
            id: "ordered",
            choices: [],
            usage: {
              prompt_tokens: 31,
              completion_tokens: 17,
              total_tokens: 48,
              prompt_tokens_details: { cached_tokens: 9 },
            },
          }),
        ])
      }) as unknown as typeof fetch
      const history =
        wire === "messages" ?
          {
            max_tokens: 1024,
            messages: [
              { role: "user", content: "old question" },
              {
                role: "assistant",
                content: [
                  { type: "thinking", thinking: "historical plan" },
                  { type: "text", text: "old answer" },
                ],
              },
              { role: "user", content: "read a.ts" },
            ],
          }
        : {
            input: [
              { role: "user", content: "old question" },
              {
                type: "reasoning",
                id: "rs_history",
                summary: [{ type: "summary_text", text: "historical plan" }],
              },
              {
                role: "assistant",
                content: [{ type: "output_text", text: "old answer" }],
              },
              { role: "user", content: "read a.ts" },
            ],
          }
      const response = await server.fetch(
        new Request(`http://localhost/v1/${wire}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-sonnet-4-6",
            stream,
            ...history,
          }),
        }),
      )
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain(
        stream ? "text/event-stream" : "application/json",
      )
      if (stream) {
        const frames = (await response.text())
          .split("\n")
          .filter(
            (line) => line.startsWith("data: ") && !line.includes("[DONE]"),
          )
          .map(
            (line) =>
              JSON.parse(line.slice(6)) as {
                type: string
                content_block?: { type: string }
                item?: { type: string }
              },
          )
        const types = frames.flatMap((frame) => {
          if (frame.type === "content_block_start")
            return frame.content_block?.type ?? []
          if (frame.type === "response.output_item.added")
            return frame.item?.type ?? []
          return []
        })
        expect(types).toEqual(
          wire === "messages" ?
            ["thinking", "text", "tool_use", "thinking", "text"]
          : ["reasoning", "message", "function_call", "reasoning", "message"],
        )
        expect(frames.at(-1)?.type).toBe(
          wire === "messages" ? "message_stop" : "response.completed",
        )
      } else if (wire === "messages") {
        const body = (await response.json()) as AnthropicResponse
        expect(body.content).toEqual([
          { type: "thinking", thinking: "first thought" },
          { type: "text", text: "intro." },
          {
            type: "tool_use",
            id: "call_read",
            name: "read_file",
            input: { path: "a.ts" },
          },
          { type: "thinking", thinking: "second, longer thought" },
          { type: "text", text: "after tool." },
        ])
        expect(body.stop_reason).toBe("tool_use")
        expect(body.usage).toMatchObject({
          input_tokens: 22,
          output_tokens: 17,
          cache_read_input_tokens: 9,
        })
      } else {
        const body = (await response.json()) as ResponsesResponse
        const output = body.output ?? []
        expect(output.map((item) => item.type)).toEqual([
          "reasoning",
          "message",
          "function_call",
          "reasoning",
          "message",
        ])
        expect(output[0]).toMatchObject({
          summary: [{ type: "summary_text", text: "first thought" }],
        })
        expect(output[1]).toMatchObject({ content: [{ text: "intro." }] })
        expect(output[2]).toMatchObject({
          call_id: "call_read",
          name: "read_file",
          arguments: '{"path":"a.ts"}',
        })
        expect(output[3]).toMatchObject({
          summary: [{ type: "summary_text", text: "second, longer thought" }],
        })
        expect(output[4]).toMatchObject({ content: [{ text: "after tool." }] })
        expect(body.status).toBe("completed")
        expect(body.usage).toMatchObject({
          input_tokens: 31,
          output_tokens: 17,
          total_tokens: 48,
          input_tokens_details: { cached_tokens: 9 },
        })
      }
      const envelope = JSON.parse(
        Buffer.from(decodeRequestBody(sentBody)).toString("utf8"),
      )
      expect(
        envelope.messages.find(
          (message: { role: string }) => message.role === "assistant",
        ),
      ).toMatchObject({ reasoning_content: "historical plan" })
    },
  )

  test("routes /v1/chat/completions to the Qoder SSE endpoint", async () => {
    let sentUrl = ""
    let sentHeaders: Record<string, string> = {}
    let sentBody = ""

    globalThis.fetch = mock(
      async (
        url: string,
        init: { headers: Record<string, string>; body: string },
      ) => {
        sentUrl = url
        sentHeaders = init.headers
        sentBody = init.body
        // A zero-ms in-memory response has no measurable end-to-end TPS.
        await Bun.sleep(5)
        return Promise.resolve(
          sseResponse([
            outerFrame({
              id: "e2e-1",
              created: 1700000000,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "hi" },
                  finish_reason: null,
                },
              ],
            }),
            outerFrame({
              id: "e2e-1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            }),
            outerFrame({
              id: "e2e-1",
              choices: [],
              usage: {
                prompt_tokens: 11,
                completion_tokens: 5,
                total_tokens: 16,
              },
            }),
          ]),
        )
      },
    ) as unknown as typeof fetch

    const response = await server.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(sentUrl).toBe(qoderChatUrl())
    expect(sentHeaders["X-Model-Key"]).toBe("claude-sonnet-4-6")
    expect(sentHeaders["Authorization"]?.startsWith("Bearer COSY.")).toBe(true)

    const envelope = JSON.parse(
      Buffer.from(decodeRequestBody(sentBody)).toString("utf8"),
    ) as Record<string, unknown>
    expect((envelope.model_config as Record<string, unknown>).key).toBe(
      "claude-sonnet-4-6",
    )

    const text = await response.text()
    expect(text).toContain("chat.completion.chunk")
    expect(text).toContain("[DONE]")
    const [summary] = statsStore.getPerformanceByModelInRange({
      startMs: 0,
      endMs: Date.now() + 1,
    })
    expect(summary?.requests).toBe(1)
    expect(summary?.avgStreamingTps).toBeGreaterThan(0)
    expect(summary?.decodeSamples).toBe(0)
    expect(summary?.avgDecodeTps).toBeNull()
  })

  test.each(["messages", "responses"] as const)(
    "%s non-streaming preserves truncation and upstream failure semantics",
    async (wire) => {
      for (const failure of [false, true]) {
        globalThis.fetch = mock(async () =>
          sseResponse([
            outerFrame({
              id: "boundary",
              choices: [
                {
                  index: 0,
                  delta: { reasoning_content: "partial thought" },
                  finish_reason: null,
                },
              ],
            }),
            outerFrame({
              id: "boundary",
              choices: [
                {
                  index: 0,
                  delta: { content: "partial answer" },
                  finish_reason: null,
                },
              ],
            }),
            outerFrame({
              id: "boundary",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_partial",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }),
            failure ?
              outerFrame({ message: "upstream overloaded" }, 503)
            : outerFrame({
                id: "boundary",
                choices: [{ index: 0, delta: {}, finish_reason: "length" }],
              }),
          ]),
        ) as unknown as typeof fetch
        const response = await server.fetch(
          new Request(`http://localhost/v1/${wire}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "claude-sonnet-4-6",
              stream: false,
              ...(wire === "messages" ?
                {
                  max_tokens: 1024,
                  messages: [{ role: "user", content: "read" }],
                }
              : { input: "read" }),
            }),
          }),
        )
        if (failure) {
          expect(response.status).toBe(503)
          expect(await response.text()).toContain("upstream overloaded")
        } else if (wire === "messages") {
          expect(response.status).toBe(200)
          const body = (await response.json()) as AnthropicResponse
          expect(body.stop_reason).toBe("max_tokens")
          expect(body.content).toEqual([
            { type: "thinking", thinking: "partial thought" },
            { type: "text", text: "partial answer" },
          ])
        } else {
          expect(response.status).toBe(200)
          const body = (await response.json()) as ResponsesResponse
          expect(body.status).toBe("incomplete")
          expect(body.incomplete_details?.reason).toBe("max_output_tokens")
          expect(body.output?.map((item) => item.type)).toEqual([
            "reasoning",
            "message",
          ])
          expect(body.output_text).toBe("partial answer")
        }
      }
    },
  )
})
