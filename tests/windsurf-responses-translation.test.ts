import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"

import type { ProviderConnection } from "~/lib/provider-connections"
import type { ProtobufNode } from "~/services/windsurf/protobuf"
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/services/protocols/chat/types"
import { bunWebsocket } from "~/lib/bun-websocket"
import { PATHS, redirectPathsToDir } from "~/lib/paths"
import {
  __resetProviderConnectionsForTest,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import { resetProtectedRouteGuardForTest } from "~/lib/protected-route-guard"
import { buildRouteTargets, clearRestRegistryForTest } from "~/lib/route-target"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import { cacheModels } from "~/lib/utils"
import { server } from "~/server"
import { clearDevinUserJwtCacheForTest } from "~/services/windsurf/auth"
import { buildRequest } from "~/services/windsurf/request-builders"
import { setWindsurfRetryDelayForTest } from "~/services/windsurf/create-chat-completions"
import { resetWindsurfConcurrencyForTest } from "~/services/windsurf/concurrency"
import {
  ProtobufEncoder,
  encodeConnectFrame,
  parseMessage,
} from "~/services/windsurf/protobuf"
import { loopbackTest } from "./helpers/loopback-test"

const originalFetch = globalThis.fetch
const originalModels = state.models
const originalApiKey = state.legacyApiKey
const originalUsers = state.users
const originalDir = PATHS.APP_DIR
const originalLogPersist = process.env.LOG_PERSIST
let testDir: string
let packets: Array<Array<ProtobufNode>>
let structuredReply: string | undefined
let thinkingReply: Uint8Array | undefined
let firstReply: Uint8Array | undefined
let secondResponse: (() => Response) | undefined

function fieldText(
  nodes: Array<ProtobufNode>,
  field: number,
): string | undefined {
  const raw = nodes.find((node) => node.field === field)?.raw
  return raw ? new TextDecoder().decode(raw) : undefined
}

function useNativeMessagesModel(): void {
  const native = structuredClone(connection)
  native.models = [
    {
      publicId: "swe-2-1",
      upstreamId: "swe-2-1-high",
      name: "SWE 2.1",
      vendor: "windsurf",
      endpoints: ["chat", "messages"],
      enabled: true,
      pickerEnabled: true,
      metadata: {
        windsurfVariants: {
          defaultEffort: "high",
          byEffort: {
            high: "swe-2-1-high",
            xhigh: "swe-2-1-xhigh",
            max: "swe-2-1-max",
          },
          contextTier: "standard",
          lane: "standard",
        },
      },
    },
  ]
  upsertProviderConnection(native)
  cacheModels()
}

test("Windsurf shares developer-to-system normalization without mutating caller history", async () => {
  const payload: ChatCompletionsPayload = {
    model: "deepseek-v4-1-flash",
    messages: [
      { role: "system", content: "System instruction" },
      { role: "developer", content: "Developer instruction" },
      { role: "user", content: "User question" },
    ],
  }
  const original = structuredClone(payload)
  const framed = await buildRequest({
    payload,
    apiKey: "test-key",
    requestModel: "deepseek-v4-1-flash-high",
    cascadeId: "roles-test",
    turnIndex: 0,
  })
  const packet = parseMessage(
    framed[0] === 1 ?
      Bun.gunzipSync(Buffer.from(framed.subarray(5)))
    : framed.subarray(5),
    0,
    6,
  )
  expect(fieldText(packet, 2)).toBe(
    "System instruction\n\nDeveloper instruction",
  )
  const prompts = packet.filter((node) => node.field === 3)
  expect(prompts).toHaveLength(1)
  expect(fieldText(prompts[0].sub!, 3)).toBe("User question")
  expect(payload).toEqual(original)
})

const connection: ProviderConnection = {
  id: "windsurf-responses-test",
  name: "Windsurf",
  protocol: "windsurf-native",
  baseUrl: "",
  enabled: true,
  priority: 0,
  createdAt: 0,
  metadata: { settings: { baseUrl: "https://windsurf.test" } },
  credentials: [
    {
      id: "windsurf-credential",
      authMode: "bearer",
      value: "test-key",
      enabled: true,
      status: "ready",
      createdAt: 0,
    },
  ],
  models: [
    {
      publicId: "deepseek-v4-1-flash",
      upstreamId: "deepseek-v4-1-flash-high",
      name: "DeepSeek V4.1 Flash",
      vendor: "windsurf",
      endpoints: ["chat"],
      enabled: true,
      pickerEnabled: true,
    },
  ],
}

test.each([
  { stream: false, toolResult: false },
  { stream: true, toolResult: false },
  { stream: false, toolResult: true },
  { stream: true, toolResult: true },
])(
  "native Messages rejects URL images before auth (stream=$stream toolResult=$toolResult)",
  async ({ stream, toolResult }) => {
    upsertProviderConnection({
      ...structuredClone(connection),
      models: connection.models!.map((model) => ({
        ...model,
        endpoints: ["chat", "messages"],
      })),
    })
    cacheModels()
    let fetches = 0
    globalThis.fetch = (async () => {
      fetches++
      throw new Error("URL images must not reach upstream")
    }) as unknown as typeof fetch
    const image = {
      type: "image" as const,
      source: { type: "url" as const, url: "https://images.invalid/test.png" },
    }
    const response = await server.request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash",
        max_tokens: 100,
        stream,
        messages: [
          {
            role: "user",
            content:
              toolResult ?
                [
                  {
                    type: "tool_result",
                    tool_use_id: "call_image",
                    content: [image],
                  },
                ]
              : [{ type: "text", text: "Describe this image" }, image],
          },
        ],
      }),
    })
    expect(response.status).toBe(422)
    expect(await response.text()).toContain("Devin does not support URL images")
    expect(fetches).toBe(0)
  },
)

beforeEach(async () => {
  await fs.mkdir("temp", { recursive: true })
  testDir = await fs.mkdtemp(path.resolve("temp/windsurf-responses-"))
  redirectPathsToDir(testDir)
  __resetProviderConnectionsForTest()
  resetAdaptiveRateLimiterForTest()
  clearRestRegistryForTest()
  resetProtectedRouteGuardForTest()
  clearDevinUserJwtCacheForTest()
  packets = []
  structuredReply = undefined
  thinkingReply = undefined
  firstReply = undefined
  secondResponse = undefined
  setWindsurfRetryDelayForTest(0)
  process.env.LOG_PERSIST = "0"
  state.legacyApiKey = undefined
  state.users = []
  statsStore.clearUsageStatsForTest()
  upsertProviderConnection(structuredClone(connection))
  cacheModels()
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input)
    if (url.includes("GetUserJwt")) {
      const auth = new ProtobufEncoder()
      auth.writeString(1, "test-jwt")
      return new Response(auth.toUint8Array())
    }
    expect(url).toEndWith("/exa.api_server_pb.ApiServerService/GetChatMessage")
    expect(new Headers(init?.headers).get("content-type")).toBe(
      "application/connect+proto",
    )
    const framed = init!.body as Uint8Array
    expect(new Headers(init?.headers).get("connect-content-encoding")).toBe(
      framed[0] === 1 ? "gzip" : null,
    )
    const bytes =
      framed[0] === 1 ?
        Bun.gunzipSync(Buffer.from(framed.subarray(5)))
      : framed.subarray(5)
    packets.push(parseMessage(bytes, 0, 6))
    if (firstReply && packets.length === 1) return new Response(firstReply)
    if (secondResponse && packets.length === 2) return secondResponse()
    if (thinkingReply) return new Response(thinkingReply)
    if (structuredReply !== undefined) {
      const frames = [
        structuredReply.slice(0, 8),
        structuredReply.slice(8),
      ].map((argumentsPart, index) => {
        const call = new ProtobufEncoder()
        call.writeString(1, "call_structured")
        if (index === 0) call.writeString(2, "__structured_output")
        call.writeString(3, argumentsPart)
        const frame = new ProtobufEncoder()
        frame.writeMessage(6, call)
        return encodeConnectFrame(frame.toUint8Array(), false)
      })
      const trailer = encodeConnectFrame(new TextEncoder().encode("{}"), false)
      trailer[0] = 2
      const stop = new ProtobufEncoder()
      stop.writeVarint(5, 10)
      return new Response(
        Buffer.concat([
          ...frames,
          encodeConnectFrame(stop.toUint8Array(), false),
          trailer,
        ]),
      )
    }
    const frame = new ProtobufEncoder()
    frame.writeString(9, "Synthetic reasoning")
    frame.writeString(3, "Synthetic answer")
    frame.writeString(9, " and a late thought")
    const call = new ProtobufEncoder()
    call.writeString(1, "call_next")
    call.writeString(2, "functions__read_file")
    call.writeString(3, '{"path":"next.txt"}')
    frame.writeMessage(6, call)
    frame.writeVarint(5, 10)
    const trailer = encodeConnectFrame(new TextEncoder().encode("{}"), false)
    trailer[0] = 2
    return new Response(
      Buffer.concat([encodeConnectFrame(frame.toUint8Array(), false), trailer]),
    )
  }) as typeof fetch
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (originalLogPersist === undefined) delete process.env.LOG_PERSIST
  else process.env.LOG_PERSIST = originalLogPersist
  state.models = originalModels
  state.legacyApiKey = originalApiKey
  state.users = originalUsers
  __resetProviderConnectionsForTest()
  resetAdaptiveRateLimiterForTest()
  clearRestRegistryForTest()
  clearDevinUserJwtCacheForTest()
  resetWindsurfConcurrencyForTest()
  statsStore.clearUsageStatsForTest()
  redirectPathsToDir(originalDir)
  await fs.rm(testDir, { recursive: true, force: true })
})

test("Responses to native Messages replays unsigned reasoning and preserves xhigh effort", async () => {
  useNativeMessagesModel()
  const response = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "swe-2-1",
      stream: true,
      instructions: "Native system instructions",
      reasoning: { effort: "xhigh" },
      input: [
        { role: "user", content: "Read a file" },
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Historical reasoning" }],
        },
        {
          type: "function_call",
          call_id: "call_prev",
          name: "read_file",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: "call_prev",
          output: "result",
        },
        { role: "user", content: "Continue" },
      ],
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain("response.completed")
  expect(packets).toHaveLength(1)
  const packet = packets[0]
  expect(fieldText(packet, 21)).toBe("swe-2-1-xhigh")
  expect(fieldText(packet, 2)).toContain("Native system instructions")
  const prompts = packet
    .filter((node) => node.field === 3)
    .map((node) => node.sub ?? [])
  const assistant = prompts.find((nodes) =>
    nodes.some((node) => node.field === 6),
  )!
  expect(fieldText(assistant, 11)).toBe("Historical reasoning")
  expect(assistant.some((node) => node.field === 12)).toBe(false)
  expect(
    prompts.some(
      (nodes) => fieldText(nodes, 3) === "Native system instructions",
    ),
  ).toBe(false)
})

function sweStop(text: string, reason = 2, tool = false) {
  const frame = new ProtobufEncoder()
  frame.writeString(3, text)
  if (tool)
    frame.writeNested(6, (call) => {
      call.writeString(1, "call_resume")
      call.writeString(2, "exec")
      call.writeString(3, JSON.stringify({ input: "echo demo" }))
    })
  frame.writeVarint(5, reason)
  frame.writeNested(7, (usage) => {
    usage.writeVarint(2, 131)
    usage.writeVarint(3, 17)
  })
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  return Buffer.concat([encodeConnectFrame(frame.toUint8Array(), false), eos])
}

const sweTurn = {
  model: "swe-2-1",
  max_output_tokens: 512,
  tools: [
    {
      type: "function",
      name: "functions__read_file",
      description: "Read a file",
      parameters: { type: "object" },
    },
  ],
  input: [
    { role: "user", content: "Inspect tests" },
    {
      type: "function_call",
      call_id: "prev",
      name: "functions__read_file",
      arguments: "{}",
    },
    { type: "function_call_output", call_id: "prev", output: "ok" },
  ],
}

loopbackTest(
  "SWE WebSocket continues a custom tool turn without duplicating calls",
  async () => {
    useNativeMessagesModel()
    firstReply = sweStop("看看剩下的测试：")
    thinkingReply = sweStop("看一下结果：", 10, true)
    using app = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const ws = new WebSocket(`ws://localhost:${app.port}/v1/responses`)
    try {
      const result = await new Promise<string>((resolve, reject) => {
        ws.onerror = () => reject(new Error("WebSocket error"))
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              type: "response.create",
              model: sweTurn.model,
              stream: true,
              tools: [
                {
                  type: "custom",
                  name: "exec",
                  description: "Read a sample. ".repeat(600),
                },
              ],
              input: [
                sweTurn.input[0],
                {
                  type: "custom_tool_call",
                  call_id: "prev",
                  name: "exec",
                  input: "echo sample",
                },
                {
                  type: "custom_tool_call_output",
                  call_id: "prev",
                  output: "sample",
                },
              ],
            }),
          )
        ws.onmessage = (event) => {
          const { type } = JSON.parse(event.data)
          if (
            type === "response.completed"
            || type === "error"
            || type === "response.failed"
          )
            resolve(event.data)
        }
      })
      expect(packets).toHaveLength(2)
      expect(fieldText(packets[1], 2)).toContain(
        "Read a sample. ".repeat(600).trim(),
      )
      expect(result).toContain("看看剩下的测试：")
      expect(result.match(/"type":"custom_tool_call"/g)).toHaveLength(1)
      expect(result).toContain("echo demo")
    } finally {
      ws.close()
    }
  },
)

test.each([true, false])(
  "SWE resumes an unfinished tool turn once through Responses (stream=%s)",
  async (stream) => {
    useNativeMessagesModel()
    const text = "收尾前快速扫一遍测试文件："
    firstReply = sweStop(text)
    const response = await server.request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...sweTurn, stream }),
    })
    const body = await response.text()
    expect(response.status).toBe(200)
    expect(packets).toHaveLength(2)
    expect(fieldText(packets[1], 16)).toBe(fieldText(packets[0], 16))
    expect(
      fieldText(packets[1].filter((n) => n.field === 3).at(-2)!.sub!, 3),
    ).toBe(text)
    expect(
      packets[1].find((n) => n.field === 8)!.sub!.find((n) => n.field === 2)
        ?.varint,
    ).toBe(495)
    expect(body).toContain(text)
    expect(body).toContain("call_next")
    expect(fieldText(packets[0].find((n) => n.field === 10)!.sub!, 2)).toBe(
      "Read a file",
    )
    if (stream)
      expect(body.match(/"type":"response\.completed"/g)).toHaveLength(1)
  },
)

test.each([
  { text: "已解决。看 demo 包能否并行化：", reason: 2, count: 2 },
  { text: "转向实测找耗时点：", reason: 2, count: 2 },
  { text: "Let me inspect the remaining tests:", reason: 2, count: 2 },
  { text: "已定位问题。\n我先查一下权限确认逻辑：", reason: 2, count: 2 },
  { text: "Let's open the config file:", reason: 2, count: 2 },
  { text: "检查结果如下：", reason: 2, count: 1 },
  { text: "看一下测试，需要你确认：", reason: 2, count: 1 },
  { text: "请确认后再继续：", reason: 2, count: 1 },
  { text: "需要你确认是否删除：", reason: 2, count: 1 },
  { text: "已完成：\n- item 1\n让我检查一下：", reason: 2, count: 1 },
  { text: "```ts\nconst x = 1\n```\n让我检查一下：", reason: 2, count: 1 },
  { text: "看一下测试：", reason: 2, count: 1, tool: true },
  { text: "看一下测试：", reason: 11, count: 1 },
  { text: "看一下测试：", reason: 3, count: 1 },
  { text: "看一下测试：", reason: 4, count: 1 },
  { text: "看一下测试：", reason: 2, count: 1, limit: 17 },
  { text: "看一下测试：", reason: 2, count: 1, model: "deepseek-v4-1-flash" },
  { text: "看一下测试：", reason: 2, count: 1, choice: "none" },
])(
  "SWE continuation bounds: %j",
  async ({ text, reason, count, limit, model, choice, tool }) => {
    if (!model) useNativeMessagesModel()
    thinkingReply = sweStop(text, reason, tool)
    const response = await server.request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...sweTurn,
        model: model ?? sweTurn.model,
        max_output_tokens: limit ?? 512,
        tool_choice: choice,
        stream: false,
      }),
    })
    const result = (await response.json()) as {
      usage: { output_tokens: number }
    }
    expect(response.status).toBe(200)
    expect(packets).toHaveLength(count)
    expect(result.usage.output_tokens).toBe(17 * count)
  },
)

test.each([true, false])(
  "SWE continuation falls back to first turn when second turn fails before output (stream=%s)",
  async (stream) => {
    useNativeMessagesModel()
    const text = "收尾前快速扫一遍测试文件："
    firstReply = sweStop(text)
    secondResponse = () => new Response("rate limited", { status: 429 })
    const response = await server.request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...sweTurn, stream }),
    })
    const body = await response.text()
    expect(response.status).toBe(200)
    expect(packets).toHaveLength(2)
    expect(body).toContain(text)
    if (stream) {
      expect(body.match(/"type":"response\.completed"/g)).toHaveLength(1)
    } else {
      const parsed = JSON.parse(body) as {
        status: string
        usage: { output_tokens: number }
      }
      expect(parsed.status).toBe("completed")
      expect(parsed.usage.output_tokens).toBe(17)
    }
  },
)

test("SWE continuation surfaces error when second turn fails after emitting output", async () => {
  useNativeMessagesModel()
  firstReply = sweStop("看看剩下的测试：")
  secondResponse = () => {
    const partial = new ProtobufEncoder()
    partial.writeString(3, "partial output")
    const chunk = encodeConnectFrame(partial.toUint8Array(), false)
    let sent = false
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true
            controller.enqueue(chunk)
            return
          }
          controller.error(new Error("mid-stream disconnect"))
        },
      }),
    )
  }
  const response = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...sweTurn, stream: false }),
  })
  expect(response.status).toBeGreaterThanOrEqual(500)
})

test("SWE continuation carries first-turn thinking and signature into the follow-up request", async () => {
  useNativeMessagesModel()
  const thought = "Plan next check"
  const signature = "sig-swe-first-turn"
  const firstFrame = new ProtobufEncoder()
  firstFrame.writeString(9, thought)
  firstFrame.writeString(10, signature)
  firstFrame.writeString(3, "让我检查一下测试：")
  firstFrame.writeVarint(5, 2)
  firstFrame.writeNested(7, (usage) => {
    usage.writeVarint(2, 131)
    usage.writeVarint(3, 17)
  })
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  firstReply = Buffer.concat([
    encodeConnectFrame(firstFrame.toUint8Array(), false),
    eos,
  ])
  thinkingReply = sweStop("检查完成。", 2)
  const response = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...sweTurn, stream: false }),
  })
  expect(response.status).toBe(200)
  expect(packets).toHaveLength(2)
  const replayedAssistant = packets[1].filter((n) => n.field === 3).at(-2)!.sub!
  expect(fieldText(replayedAssistant, 3)).toBe("让我检查一下测试：")
  expect(fieldText(replayedAssistant, 11)).toBe(thought)
  expect(fieldText(replayedAssistant, 12)).toBe(signature)
})

test("SWE continuation works through chat completions and messages endpoints", async () => {
  useNativeMessagesModel()
  firstReply = sweStop("让我检查一下测试：")
  thinkingReply = sweStop("已检查完毕。", 2)
  const chatResponse = await server.request(
    "http://localhost/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: sweTurn.model,
        max_tokens: 512,
        stream: false,
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              description: "Read a file",
              parameters: { type: "object" },
            },
          },
        ],
        messages: [
          { role: "user", content: "Inspect tests" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "prev",
                type: "function",
                function: { name: "read_file", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "prev", content: "ok" },
        ],
      }),
    },
  )
  const chatBody = (await chatResponse.json()) as ChatCompletionResponse
  expect(chatResponse.status).toBe(200)
  expect(packets).toHaveLength(2)
  expect(chatBody.choices[0].message.content).toContain("已检查完毕。")
  expect(chatBody.usage?.completion_tokens).toBe(34)

  packets = []
  firstReply = sweStop("让我检查一下测试：")
  thinkingReply = sweStop("消息端已检查完毕。", 2)
  const msgResponse = await server.request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: sweTurn.model,
      max_tokens: 512,
      stream: false,
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          input_schema: { type: "object" },
        },
      ],
      messages: [
        { role: "user", content: "Inspect tests" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "prev", name: "read_file", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "prev", content: "ok" },
          ],
        },
      ],
    }),
  })
  const msgBody = await msgResponse.text()
  expect(msgResponse.status).toBe(200)
  expect(packets).toHaveLength(2)
  expect(msgBody).toContain("消息端已检查完毕。")
})

test("SWE continuation can be disabled via WINDSURF_SWE_CONTINUATION", async () => {
  useNativeMessagesModel()
  const previous = process.env.WINDSURF_SWE_CONTINUATION
  process.env.WINDSURF_SWE_CONTINUATION = "false"
  try {
    firstReply = sweStop("让我检查一下测试：")
    const response = await server.request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...sweTurn, stream: false }),
    })
    expect(response.status).toBe(200)
    expect(packets).toHaveLength(1)
  } finally {
    if (previous === undefined) delete process.env.WINDSURF_SWE_CONTINUATION
    else process.env.WINDSURF_SWE_CONTINUATION = previous
  }
})

test("Responses restores remembered sealed thinking signatures on replay", async () => {
  useNativeMessagesModel()
  const reasoningText = "Inspect migration state sealed 7c1f"
  const signature = "opaque-v1-test-signature-7c1f"
  const frame = (field: number, text: string) => {
    const encoded = new ProtobufEncoder()
    encoded.writeString(field, text)
    return encodeConnectFrame(encoded.toUint8Array(), false)
  }
  const stop = new ProtobufEncoder()
  stop.writeVarint(5, 2)
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  // Even after content, the signature can span several frames.
  thinkingReply = Buffer.concat([
    frame(9, reasoningText),
    frame(3, "Partial answer"),
    frame(10, signature.slice(0, 9)),
    frame(21, "sealed"),
    frame(10, signature.slice(9)),
    encodeConnectFrame(stop.toUint8Array(), false),
    eos,
  ])
  const first = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "swe-2-1",
      stream: true,
      reasoning: { effort: "high" },
      input: [{ role: "user", content: "Start" }],
    }),
  })
  expect(first.status).toBe(200)
  const firstBody = await first.text()
  expect(firstBody).toContain("response.completed")
  expect(firstBody).toContain(reasoningText)
  expect(packets).toHaveLength(1)
  expect(fieldText(packets[0], 21)).toBe("swe-2-1-high")
  const cascadeId = fieldText(packets[0], 16)!

  // Responses clients replay only the readable reasoning summary, not the
  // opaque signature; the proxy must restore the issuer's signed block.
  const second = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "swe-2-1",
      stream: true,
      reasoning: { effort: "high" },
      input: [
        { role: "user", content: "Start" },
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: reasoningText }],
        },
        { role: "assistant", content: "Partial answer" },
        { role: "user", content: "Continue" },
      ],
    }),
  })
  expect(second.status).toBe(200)
  await second.text()
  expect(packets).toHaveLength(2)
  expect(fieldText(packets[1], 16)).toBe(cascadeId)
  const prompts = packets[1]
    .filter((node) => node.field === 3)
    .map((node) => node.sub ?? [])
  const assistant = prompts.find(
    (nodes) => fieldText(nodes, 11) === reasoningText,
  )!
  expect(assistant).toBeDefined()
  expect(fieldText(assistant, 3)).toBe("Partial answer")
  expect(fieldText(assistant, 12)).toBe(signature)
  expect(fieldText(assistant, 18)).toBe("sealed")
  expect(fieldText(assistant, 22)).toBe("swe-2-1-high")

  // Remembered signatures are scoped to the conversation and exact model SKU.
  for (const [scope, model] of [
    ["other-conversation-scope", "swe-2-1-high"],
    [cascadeId, "swe-2-1-xhigh"],
    [cascadeId, "swe-2-1-low"],
  ]) {
    const framed = await buildRequest({
      apiKey: "test-key",
      requestModel: model,
      cascadeId: scope,
      payload: {
        model,
        messages: [
          { role: "user", content: "Start" },
          {
            role: "assistant",
            content: "Partial answer",
            reasoning_text: reasoningText,
          },
          { role: "user", content: "Continue" },
        ],
      },
    })
    const packet = parseMessage(
      framed[0] === 1 ?
        Bun.gunzipSync(Buffer.from(framed.subarray(5)))
      : framed.subarray(5),
      0,
      6,
    )
    const fields = packet
      .filter((node) => node.field === 3)
      .map((node) => node.sub!)
      .find((nodes) => fieldText(nodes, 11) === reasoningText)!
    expect(fieldText(fields, 12)).toBeUndefined()
    expect(fieldText(fields, 18)).toBeUndefined()
    expect(fieldText(fields, 22)).toBeUndefined()
  }
})

test("Responses reports an INCOMPLETE stop reason as incomplete instead of completed", async () => {
  useNativeMessagesModel()
  const content = new ProtobufEncoder()
  content.writeString(3, "half answer：")
  const stop = new ProtobufEncoder()
  stop.writeVarint(5, 1)
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  thinkingReply = Buffer.concat([
    encodeConnectFrame(content.toUint8Array(), false),
    encodeConnectFrame(stop.toUint8Array(), false),
    eos,
  ])
  const response = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "swe-2-1",
      stream: true,
      input: [{ role: "user", content: "hi" }],
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain("half answer：")
  expect(body).toContain("response.incomplete")
  expect(body).not.toContain("response.completed")
})

test("Responses fails a payload stream that ends without a stop reason", async () => {
  useNativeMessagesModel()
  const content = new ProtobufEncoder()
  content.writeString(3, "half answer：")
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  thinkingReply = Buffer.concat([
    encodeConnectFrame(content.toUint8Array(), false),
    eos,
  ])
  const response = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "swe-2-1",
      stream: true,
      input: [{ role: "user", content: "hi" }],
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain("half answer：")
  expect(body).toContain("without a stop reason")
  expect(body).not.toContain("response.completed")
})

test.each([
  { stream: false, native: false },
  { stream: true, native: false },
  { stream: false, native: true },
  { stream: true, native: true },
])(
  "Messages preserves Devin thinking blocks and their signature types through tool replay (stream=$stream native=$native)",
  async ({ stream, native }) => {
    const claude = structuredClone(connection)
    claude.models = [
      {
        ...connection.models![0],
        publicId: "claude-opus-5-5",
        upstreamId: "claude-opus-5-5",
        endpoints: native ? ["chat", "messages"] : ["chat"],
      },
    ]
    upsertProviderConnection(claude)
    cacheModels()
    const frame = (field: number, text: string) => {
      const encoder = new ProtobufEncoder()
      encoder.writeString(field, text)
      return encodeConnectFrame(encoder.toUint8Array(), false)
    }
    const call = new ProtobufEncoder()
    call.writeString(1, "call_beta")
    call.writeString(2, "read_file")
    call.writeString(3, '{"path":"beta"}')
    const tool = new ProtobufEncoder()
    tool.writeMessage(6, call)
    tool.writeVarint(5, 10)
    const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
    eos[0] = 2
    thinkingReply = Buffer.concat([
      frame(9, "inspect alpha"),
      frame(10, "sig-a"),
      frame(10, "-end"),
      frame(21, "anthropic-bedrock"),
      frame(3, "Reading alpha."),
      frame(9, "then beta"),
      frame(10, "sig-b"),
      frame(10, "-tail"),
      frame(21, "anthropic"),
      encodeConnectFrame(tool.toUint8Array(), false),
      eos,
    ])
    const request = {
      model: "claude-opus-5-5",
      max_tokens: 1024,
      system: [
        {
          type: "text",
          text: "Stable instructions",
          cache_control: { type: "ephemeral" },
        },
      ],
      tools: [
        {
          name: "read_file",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
      messages: [{ role: "user", content: "Inspect alpha then beta." }],
    }
    const response = await server.request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, stream }),
    })
    expect(response.status).toBe(200)
    if (native) {
      expect(fieldText(packets[0], 2)).toContain("Stable instructions")
      const upstreamPrompts = packets[0]
        .filter((node) => node.field === 3)
        .map((node) => node.sub!)
      expect(
        upstreamPrompts.some(
          (fields) => fieldText(fields, 3) === "Stable instructions",
        ),
      ).toBe(false)
    }
    let content: Array<Record<string, unknown>>
    if (!stream)
      content = (
        (await response.json()) as { content: Array<Record<string, unknown>> }
      ).content
    else {
      content = []
      const argumentsByIndex = new Map<number, string>()
      const frames = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data:"))
      for (const line of frames) {
        const event = JSON.parse(line.slice(5)) as {
          type: string
          index: number
          content_block?: Record<string, unknown>
          delta?: {
            type: string
            thinking?: string
            text?: string
            signature?: string
            partial_json?: string
          }
        }
        if (event.type === "content_block_start")
          content[event.index] = event.content_block!
        const delta = event.delta
        const block = content[event.index]
        if (!delta || !block) continue
        if (delta.type === "thinking_delta")
          block.thinking = `${block.thinking ?? ""}${delta.thinking}`
        if (delta.type === "signature_delta")
          block.signature = `${block.signature ?? ""}${delta.signature}`
        if (delta.type === "text_delta")
          block.text = `${block.text ?? ""}${delta.text}`
        if (delta.type === "input_json_delta")
          argumentsByIndex.set(
            event.index,
            `${argumentsByIndex.get(event.index) ?? ""}${delta.partial_json}`,
          )
      }
      for (const [index, args] of argumentsByIndex)
        content[index].input = JSON.parse(args)
    }
    expect(content).toEqual([
      { type: "thinking", thinking: "inspect alpha", signature: "sig-a-end" },
      { type: "text", text: "Reading alpha." },
      { type: "thinking", thinking: "then beta", signature: "sig-b-tail" },
      {
        type: "tool_use",
        id: "call_beta",
        name: "read_file",
        input: { path: "beta" },
      },
    ])
    const replay = await server.request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...request,
        messages: [
          ...request.messages,
          { role: "assistant", content },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_beta",
                content: "beta data",
              },
            ],
          },
        ],
      }),
    })
    expect(replay.status).toBe(200)
    await replay.text()
    const prompts = packets
      .at(-1)!
      .filter((node) => node.field === 3)
      .map((node) => node.sub!)
    const assistant = prompts.filter(
      (fields) => fields.find((node) => node.field === 2)?.varint === 2,
    )
    expect(
      assistant.map((fields) => [
        fieldText(fields, 3),
        fieldText(fields, 11),
        fieldText(fields, 12),
        fieldText(fields, 18),
      ]),
    ).toEqual([
      ["Reading alpha.", "inspect alpha", "sig-a-end", "anthropic-bedrock"],
      [undefined, "then beta", "sig-b-tail", "anthropic"],
    ])
    expect(
      assistant.map(
        (fields) => fields.filter((node) => node.field === 6).length,
      ),
    ).toEqual([0, 1])
    expect(
      prompts.some(
        (fields) =>
          fieldText(fields, 7) === "call_beta"
          && fieldText(fields, 3) === "beta data",
      ),
    ).toBe(true)
  },
)

test("Gemini tool replay restores an omitted thought only for the original conversation and model", async () => {
  const gemini = structuredClone(connection)
  gemini.models = [
    {
      ...connection.models![0],
      publicId: "gemini-test",
      upstreamId: "gemini-test",
    },
  ]
  upsertProviderConnection(gemini)
  cacheModels()
  const thought = new ProtobufEncoder()
  thought.writeString(21, "gemini")
  thought.writeString(10, "gemini-signed-tool")
  const call = new ProtobufEncoder()
  call.writeString(1, "gemini-call")
  call.writeString(2, "read_file")
  call.writeString(3, "{}")
  thought.writeMessage(6, call)
  thought.writeVarint(5, 10)
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  thinkingReply = Buffer.concat([
    encodeConnectFrame(thought.toUint8Array(), false),
    eos,
  ])
  const response = await server.request(
    "http://localhost/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-test",
        messages: [{ role: "user", content: "Read" }],
      }),
    },
  )
  expect(response.status).toBe(200)
  await response.text()
  const cascadeId = fieldText(packets[0], 16)!
  for (const [scope, model, expected] of [
    [cascadeId, "gemini-test", "gemini-signed-tool"],
    ["other-account-conversation", "gemini-test", undefined],
    [cascadeId, "gemini-other", undefined],
  ] as const) {
    const framed = await buildRequest({
      apiKey: "test-key",
      requestModel: model,
      cascadeId: scope,
      payload: {
        model,
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "gemini-call",
                type: "function",
                function: { name: "read_file", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "gemini-call", content: "file" },
        ],
      },
    })
    const fields = parseMessage(
      framed[0] === 1 ?
        Bun.gunzipSync(Buffer.from(framed.subarray(5)))
      : framed.subarray(5),
      0,
      6,
    )
    const assistant = fields.find((node) => node.field === 3)!.sub!
    expect(fieldText(assistant, 12)).toBe(expected)
    expect(fieldText(assistant, 18)).toBe(expected ? "gemini" : undefined)
    expect(fieldText(assistant, 22)).toBe(expected ? model : undefined)
  }
})

test("chained Responses deltas are rejected before a stateless Windsurf request", async () => {
  const response = await server.request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4-1-flash",
      previous_response_id: "resp_previous",
      input: [
        {
          type: "function_call_output",
          call_id: "call_previous",
          output: "Delta only",
        },
      ],
      stream: false,
    }),
  })
  expect(response.status).toBe(400)
  expect(
    ((await response.json()) as { error: { code: string } }).error.code,
  ).toBe("previous_response_not_found")
  expect(packets).toHaveLength(0)
})

test("Chat output caps and required tool schemas survive Windsurf encoding", async () => {
  const parameters = {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  }
  for (const limits of [
    { max_completion_tokens: 123 },
    { max_tokens: 57, max_completion_tokens: 123 },
  ]) {
    const response = await server.request(
      "http://localhost/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4-1-flash",
          messages: [{ role: "user", content: "Search for amethyst" }],
          ...limits,
          tools: [
            {
              type: "function",
              function: {
                name: "search_observations",
                parameters,
                strict: true,
              },
            },
          ],
          tool_choice: {
            type: "function",
            function: { name: "search_observations" },
          },
        }),
      },
    )
    expect(response.status).toBe(200)
    await response.json()
    const packet = packets.at(-1)!
    const config = packet.find((node) => node.field === 8)!.sub!
    expect(config.find((node) => node.field === 2)?.varint).toBe(
      limits.max_tokens ?? 123,
    )
    const tool = packet.find((node) => node.field === 10)!.sub!
    expect(JSON.parse(fieldText(tool, 3)!)).toEqual(parameters)
    expect(tool.find((node) => node.field === 12)?.varint).toBe(1)
    const choice = packet.find((node) => node.field === 12)!.sub!
    expect(fieldText(choice, 2)).toBe("search_observations")
  }
})

const structuredSchema = {
  type: "object",
  additionalProperties: false,
  required: ["call"],
  properties: {
    call: {
      anyOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["name", "arguments"],
          properties: {
            name: { const: "search_observations" },
            arguments: {
              type: "object",
              additionalProperties: false,
              required: ["query", "max_tokens", "reason"],
              properties: {
                query: { type: "string" },
                max_tokens: { type: ["integer", "null"] },
                reason: { type: "string" },
              },
            },
          },
        },
        { type: "null" },
      ],
    },
  },
}

const schemaFormat = {
  type: "json_schema",
  json_schema: { name: "response", strict: true, schema: structuredSchema },
}

for (const stream of [false, true]) {
  for (const type of ["json_schema", "json_object"]) {
    test(`Windsurf structured output bridge returns validated ${type} content (stream=${stream})`, async () => {
      const expected =
        type === "json_schema" ?
          '{ "call": {"name":"search_observations","arguments":{"query":"amethyst","max_tokens":null,"reason":"lookup"}}}'
        : '{ "query": "amethyst", "nested": {"ok":true} }'
      structuredReply =
        type === "json_schema" ? expected : JSON.stringify({ json: expected })
      const response = await server.request(
        "http://localhost/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "deepseek-v4-1-flash",
            messages: [{ role: "user", content: "Return JSON" }],
            response_format: type === "json_schema" ? schemaFormat : { type },
            stream,
          }),
        },
      )
      expect(response.status).toBe(200)
      const body = await response.text()
      expect(body).not.toContain("__structured_output")
      if (stream) {
        expect(response.headers.get("content-type")).toContain(
          "text/event-stream",
        )
        expect(body).toContain("data: [DONE]")
        const chunks = body
          .split("\n")
          .filter(
            (line) => line.startsWith("data: ") && line !== "data: [DONE]",
          )
          .map((line) => JSON.parse(line.slice(6)) as ChatCompletionChunk)
        const choices = chunks.flatMap((chunk) => chunk.choices)
        expect(
          choices.map((choice) => choice.delta.content ?? "").join(""),
        ).toBe(expected)
        expect(
          choices.every((choice) => !choice.delta.tool_calls?.length),
        ).toBe(true)
        expect(
          choices
            .filter((choice) => choice.finish_reason)
            .map((choice) => choice.finish_reason),
        ).toEqual(["stop"])
      } else {
        const result = JSON.parse(body) as ChatCompletionResponse
        expect(result.choices[0].message.content).toBe(expected)
        expect(result.choices[0].message.tool_calls?.length ?? 0).toBe(0)
        expect(result.choices[0].finish_reason).toBe("stop")
      }
      expect(packets).toHaveLength(1)
      const tools = packets[0].filter((node) => node.field === 10)
      expect(tools).toHaveLength(1)
      const tool = tools[0].sub!
      expect(fieldText(tool, 1)).toBe("__structured_output")
      expect(JSON.parse(fieldText(tool, 3)!)).toEqual(
        type === "json_schema" ? structuredSchema : (
          {
            type: "object",
            properties: {
              json: {
                type: "string",
                description:
                  "The complete JSON object answer, encoded as JSON text.",
              },
            },
            required: ["json"],
            additionalProperties: false,
          }
        ),
      )
      expect(tool.find((node) => node.field === 12)?.varint).toBe(1)
      const choice = packets[0].find((node) => node.field === 12)!.sub!
      expect(fieldText(choice, 2)).toBe("__structured_output")
    })
  }

  for (const invalid of [
    '{"call":{"name":"search_observations","arguments":{"max_tokens":null,"reason":"missing query"}}}',
    '{"call":',
  ]) {
    test(`Windsurf structured output rejects ${invalid.endsWith(":") ? "invalid JSON" : "missing required query"} before success (stream=${stream})`, async () => {
      structuredReply = invalid
      const response = await server.request(
        "http://localhost/v1/chat/completions",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "deepseek-v4-1-flash",
            messages: [{ role: "user", content: "Return JSON" }],
            response_format: schemaFormat,
            stream,
          }),
        },
      )
      expect(response.status).not.toBe(200)
      expect(response.status).toBe(502)
      const body = await response.text()
      expect(body).not.toContain('"object":"chat.completion')
      expect(body).not.toContain("data: [DONE]")
      expect(body).not.toContain('"finish_reason":"stop"')
      expect(packets).toHaveLength(1)
    })
  }

  test(`Windsurf json_object rejects an array inside a valid envelope (stream=${stream})`, async () => {
    structuredReply = JSON.stringify({ json: '["not an object"]' })
    const response = await server.request(
      "http://localhost/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4-1-flash",
          messages: [{ role: "user", content: "Return JSON" }],
          response_format: { type: "json_object" },
          stream,
        }),
      },
    )
    expect(response.status).toBe(502)
    expect(await response.text()).not.toContain("data: [DONE]")
  })

  test(`Windsurf structured output preserves real auto tool calls (stream=${stream})`, async () => {
    const response = await server.request(
      "http://localhost/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4-1-flash",
          messages: [
            { role: "user", content: "Read a file before returning JSON" },
          ],
          response_format: schemaFormat,
          stream,
          tools: [
            {
              type: "function",
              function: {
                name: "functions__read_file",
                parameters: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
              },
            },
          ],
          tool_choice: "auto",
        }),
      },
    )
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).not.toContain("__structured_output")
    if (stream) {
      const chunks = body
        .split("\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .map((line) => JSON.parse(line.slice(6)) as ChatCompletionChunk)
      const choices = chunks.flatMap((chunk) => chunk.choices)
      const calls = choices.flatMap((choice) => choice.delta.tool_calls ?? [])
      expect(calls.map((call) => call.function?.name ?? "").join("")).toBe(
        "functions__read_file",
      )
      expect(calls.map((call) => call.function?.arguments ?? "").join("")).toBe(
        '{"path":"next.txt"}',
      )
      expect(choices.at(-1)?.finish_reason).toBe("tool_calls")
    } else {
      const result = JSON.parse(body) as ChatCompletionResponse
      expect(result.choices[0].message.tool_calls?.[0]).toMatchObject({
        id: "call_next",
        type: "function",
        function: {
          name: "functions__read_file",
          arguments: '{"path":"next.txt"}',
        },
      })
      expect(result.choices[0].finish_reason).toBe("tool_calls")
    }
    expect(packets).toHaveLength(1)
    expect(
      packets[0]
        .filter((node) => node.field === 10)
        .map((node) => fieldText(node.sub!, 1)),
    ).toEqual(
      expect.arrayContaining(["functions__read_file", "__structured_output"]),
    )
    const choice = packets[0].find((node) => node.field === 12)!.sub!
    expect(fieldText(choice, 1)).toBe("auto")
    expect(fieldText(choice, 2)).toBeUndefined()
  })
}

test("Windsurf malformed structured schema fails before any fetch", async () => {
  let fetches = 0
  globalThis.fetch = (async () => {
    fetches++
    throw new Error("malformed schema must not reach auth or upstream")
  }) as unknown as typeof fetch
  const response = await server.request(
    "http://localhost/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash",
        messages: [{ role: "user", content: "Return JSON" }],
        response_format: {
          ...schemaFormat,
          json_schema: {
            ...schemaFormat.json_schema,
            schema: { type: "not-a-json-schema-type" },
          },
        },
      }),
    },
  )
  expect(response.status).toBe(400)
  expect(fetches).toBe(0)
  expect(packets).toHaveLength(0)
})

loopbackTest(
  "Codex WebSocket chat fallback asks for full replay, then translates a self-contained turn",
  async () => {
    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const ws = new WebSocket(`ws://localhost:${appServer.port}/v1/responses`)
    try {
      const result = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("WebSocket turn timed out")),
          2000,
        )
        const finish = (value: string) => {
          clearTimeout(timeout)
          resolve(value)
        }
        ws.addEventListener("error", () => {
          clearTimeout(timeout)
          reject(new Error("WebSocket error"))
        })
        ws.addEventListener("open", () =>
          ws.send(
            JSON.stringify({
              type: "response.create",
              model: "deepseek-v4-1-flash",
              previous_response_id: "resp_previous",
              stream: true,
              input: [
                {
                  type: "function_call_output",
                  call_id: "call_previous",
                  output: "Delta only",
                },
              ],
            }),
          ),
        )
        ws.addEventListener("message", (event: MessageEvent<string>) => {
          const value = JSON.parse(event.data) as {
            type: string
            error?: { code?: string }
            status?: number
          }
          if (value.type === "error") finish(event.data)
          else if (value.type === "response.completed") finish(event.data)
        })
      })
      expect(JSON.parse(result).error.code).toBe("previous_response_not_found")
      expect(JSON.parse(result).status).toBe(400)
      expect(packets).toHaveLength(0)
      const replay = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("WebSocket replay timed out")),
          2000,
        )
        ws.addEventListener("message", (event: MessageEvent<string>) => {
          const value = JSON.parse(event.data) as { type: string }
          if (value.type === "response.completed") {
            clearTimeout(timeout)
            resolve(event.data)
          } else if (value.type === "error") {
            clearTimeout(timeout)
            reject(new Error(event.data))
          }
        })
        ws.send(
          JSON.stringify({
            type: "response.create",
            model: "deepseek-v4-1-flash",
            stream: true,
            instructions: "Synthetic system instructions",
            input: [
              {
                role: "developer",
                content: "Synthetic developer instructions",
              },
              { role: "user", content: "Read a file" },
              {
                type: "function_call",
                name: "read_file",
                call_id: "call_previous",
                arguments: "{}",
              },
              {
                type: "function_call_output",
                call_id: "call_previous",
                output: "Full replay result",
              },
            ],
          }),
        )
      })
      expect(replay).toContain("Synthetic answer")
      expect(packets).toHaveLength(1)
      expect(fieldText(packets[0], 2)).toContain(
        "Synthetic developer instructions",
      )
      expect(fieldText(packets[0], 21)).toBe("deepseek-v4-1-flash-high")
    } finally {
      ws.close()
    }
  },
)

loopbackTest(
  "a socket continues a store:false turn by previous_response_id",
  async () => {
    using appServer = Bun.serve({
      port: 0,
      fetch: server.fetch,
      websocket: bunWebsocket,
    })
    const ws = new WebSocket(`ws://localhost:${appServer.port}/v1/responses`)
    await new Promise((resolve) => ws.addEventListener("open", resolve))
    const turn = (body: Record<string, unknown>) =>
      new Promise<{ type: string; response?: { id: string } }>(
        (resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("WebSocket turn timed out")),
            2000,
          )
          const listener = (event: MessageEvent<string>) => {
            const value = JSON.parse(event.data) as {
              type: string
              response?: { id: string }
            }
            if (value.type !== "response.completed" && value.type !== "error")
              return
            clearTimeout(timeout)
            ws.removeEventListener("message", listener)
            resolve(value)
          }
          ws.addEventListener("message", listener)
          ws.send(
            JSON.stringify({
              type: "response.create",
              model: "deepseek-v4-1-flash",
              stream: true,
              store: false,
              ...body,
            }),
          )
        },
      )
    try {
      const first = await turn({
        input: [{ role: "user", content: "Synthetic first question" }],
      })
      expect(first.type).toBe("response.completed")
      const id = first.response!.id
      expect(id).not.toBe("resp_unknown")
      const second = await turn({
        previous_response_id: id,
        input: [{ role: "user", content: "Synthetic follow-up" }],
      })
      expect(second.type).toBe("response.completed")
      expect(packets).toHaveLength(2)
      expect(
        packets[1]
          .filter((node) => node.field === 3)
          .map((node) => fieldText(node.sub!, 3)),
      ).toContain("Synthetic first question")
    } finally {
      ws.close()
    }
  },
)

for (const stream of [false, true]) {
  test(`Windsurf Chat keeps late reasoning out of visible content (stream=${stream})`, async () => {
    const response = await server.request(
      "http://localhost/v1/chat/completions",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek-v4-1-flash",
          messages: [{ role: "user", content: "Answer briefly" }],
          stream,
        }),
      },
    )
    expect(response.status).toBe(200)
    if (stream) {
      const deltas = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .flatMap((line) =>
          (JSON.parse(line.slice(6)) as ChatCompletionChunk).choices.map(
            (choice) => choice.delta,
          ),
        )
      expect(deltas.map((delta) => delta.content ?? "").join("")).toBe(
        "Synthetic answer",
      )
      expect(
        deltas.map((delta) => delta.reasoning_content ?? "").join(""),
      ).toBe("Synthetic reasoning and a late thought")
    } else {
      const body = (await response.json()) as ChatCompletionResponse
      expect(body.choices[0].message.content).toBe("Synthetic answer")
      expect(body.choices[0].message.reasoning_content).toBe(
        "Synthetic reasoning and a late thought",
      )
      expect(body.choices[0].message.reasoning_text).toBeUndefined()
      expect(body.choices[0].message.tool_calls?.[0].function.name).toBe(
        "functions__read_file",
      )
    }
    expect(packets).toHaveLength(1)
  })

  test(`Responses to Windsurf preserves Codex instructions, namespace tools and replay (stream=${stream})`, async () => {
    const targets = buildRouteTargets({
      publicModelId: "deepseek-v4-1-flash",
      endpoint: "responses",
    })
    expect(targets).toHaveLength(1)
    expect(targets[0].endpoint).toBe("chat")
    expect(targets[0].isTranslated).toBe(true)
    const response = await server.request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash",
        stream,
        instructions: "Synthetic system instructions",
        reasoning: { effort: "high" },
        input: [
          { role: "developer", content: "Synthetic developer instructions" },
          { role: "user", content: "Read a file" },
          {
            type: "reasoning",
            summary: [
              { type: "summary_text", text: "Synthetic historical reasoning" },
            ],
          },
          {
            type: "function_call",
            call_id: "call_previous",
            namespace: "functions",
            name: "read_file",
            arguments: '{"path":"previous.txt"}',
          },
          {
            type: "function_call_output",
            call_id: "call_previous",
            output: "Synthetic tool result",
          },
          { role: "user", content: "Continue" },
        ],
        tools: [
          {
            type: "namespace",
            name: "functions",
            tools: [
              {
                type: "function",
                name: "read_file",
                parameters: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
              },
            ],
          },
        ],
      }),
    })
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain("Synthetic answer")
    expect(body).toContain("Synthetic reasoning")
    expect(body).toContain('"name":"read_file"')
    expect(body).toContain('"namespace":"functions"')
    if (stream) expect(body).toContain("response.completed")
    else {
      const result = JSON.parse(body)
      expect(result.object).toBe("response")
      expect(
        result.output
          .filter((item: { type: string }) => item.type === "reasoning")
          .flatMap((item: { summary: Array<{ text: string }> }) =>
            item.summary.map((part) => part.text),
          ),
      ).toEqual(["Synthetic reasoning", " and a late thought"])
      expect(
        result.output
          .filter((item: { type: string }) => item.type === "message")
          .flatMap((item: { content: Array<{ text: string }> }) =>
            item.content.map((part) => part.text),
          ),
      ).toEqual(["Synthetic answer"])
    }
    expect(packets).toHaveLength(1)
    const packet = packets[0]
    expect(fieldText(packet, 21)).toBe("deepseek-v4-1-flash-high")
    const prompts = packet
      .filter((node) => node.field === 3)
      .map((node) => node.sub ?? [])
    expect(
      prompts.some(
        (nodes) => fieldText(nodes, 3) === "Synthetic developer instructions",
      ),
    ).toBe(false)
    expect(fieldText(packet, 2)).toContain("Synthetic system instructions")
    expect(fieldText(packet, 2)).toContain("Synthetic developer instructions")
    const assistant = prompts.find((nodes) =>
      nodes.some((node) => node.field === 6),
    )!
    expect(fieldText(assistant, 11)).toBe("Synthetic historical reasoning")
    const call = assistant.find((node) => node.field === 6)!.sub!
    expect(fieldText(call, 1)).toBe("call_previous")
    expect(fieldText(call, 2)).toBe("functions__read_file")
    const result = prompts.find(
      (nodes) => fieldText(nodes, 7) === "call_previous",
    )!
    expect(fieldText(result, 3)).toBe("Synthetic tool result")
    const tool = packet.find((node) => node.field === 10)!.sub!
    expect(fieldText(tool, 1)).toBe("functions__read_file")
    expect(JSON.parse(fieldText(tool, 3)!).required).toEqual(["path"])
  })
}
