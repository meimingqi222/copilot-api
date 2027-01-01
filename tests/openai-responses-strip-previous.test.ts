/**
 * openai-responses-compatible: `stripPreviousResponseId` 开关。
 *
 * 部分第三方 responses 中转不支持有状态链式调用,带
 * `previous_response_id` 直接 400(如 atria 的 `upstream_error`)。
 * 开启后:命中本地转录本就合并成自包含 input 再转发(记忆保留,客户端无
 * 感知);未命中则明确拒绝并要求重发完整历史。默认透传(OpenAI / xAI 不受影响)。
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import type {
  CopilotStreamEventLike,
  ResponsesInputItem,
  ResponsesPayload,
} from "~/services/protocols/responses/types"

import {
  __resetProviderConnectionsForTest,
  createConnection,
  getProviderConnection,
  updateConnection,
} from "~/lib/provider-connections"
import { openAIResponsesCompatibleAdapter } from "~/services/protocols/openai-responses"
import { clearResponsesDeltaLapsesForTest } from "~/services/protocols/openai-responses-continuation"
import {
  clearStatelessTranscriptsByExecutionId,
  clearStatelessTranscriptsForTest,
  getStatelessTranscript,
  sanitizeStatelessInputItems,
  snoopResponsesStreamForTranscript,
} from "~/services/protocols/openai-responses-transcript"

const originalFetch = globalThis.fetch
/** Transcripts are the caller's; these tests run without one. */
const SCOPE = "responses:anonymous"

afterEach(() => {
  globalThis.fetch = originalFetch
})

beforeEach(() => {
  __resetProviderConnectionsForTest()
  clearStatelessTranscriptsForTest()
})

function buildConnection(
  overrides?: Partial<ProviderConnection>,
): ProviderConnection {
  return {
    id: "atria-asi",
    name: "atria-asi",
    protocol: "openai-responses-compatible",
    baseUrl: "https://api.atria-asi.ai/v1",
    enabled: true,
    priority: 10,
    credentials: [],
    createdAt: Date.now(),
    ...overrides,
  }
}

function buildCredential(): ApiCredential {
  return {
    id: "cred-a",
    authMode: "bearer",
    value: "atr_test",
    enabled: true,
    status: "ready",
    createdAt: Date.now(),
  }
}

function buildTarget(overrides?: Partial<RouteTarget>): RouteTarget {
  return {
    connectionId: "atria-asi",
    connectionName: "atria-asi",
    protocol: "openai-responses-compatible",
    credentialId: "cred-a",
    publicModelId: "Atria-Dawn-Preview",
    upstreamModelId: "Atria-Dawn-Preview",
    endpoint: "responses",
    connectionPriority: 10,
    connectionWeight: 1,
    credentialPriority: 0,
    credentialWeight: 1,
    ...overrides,
  }
}

/** 按调用顺序返回 canned Response,并记录每次请求体。 */
function mockFetchSequence(
  bodies: Array<Record<string, unknown>>,
  captured: Array<{ url: string; body: string }>,
) {
  let index = 0
  const fetchMock = mock((url: unknown, init?: { body?: unknown }) => {
    captured.push({ url: String(url), body: String(init?.body ?? "") })
    const body = bodies[Math.min(index, bodies.length - 1)] ?? {}
    index += 1
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
}

async function* toEvents(
  payloads: Array<Record<string, unknown>>,
): AsyncGenerator<CopilotStreamEventLike> {
  for (const payload of payloads) {
    yield { data: JSON.stringify(payload) }
  }
}

async function drain(
  stream: AsyncIterable<CopilotStreamEventLike>,
): Promise<void> {
  for await (const _event of stream) {
    // 消费完即可(嗅探在消费过程中落盘)。
  }
}

describe("openai-responses stripPreviousResponseId", () => {
  test.each([
    { stream: false, replay: true },
    { stream: true, replay: true },
    { stream: false, replay: false },
    { stream: true, replay: false },
  ])(
    "leads each DeepSeek assistant step with its first readable reasoning (stream=$stream replay=$replay)",
    async ({ stream, replay }) => {
      const captured: Array<{ url: string; body: string }> = []
      mockFetchSequence([{ id: "resp_order", output: [] }], captured)
      const thought = (text: string) => ({
        type: "reasoning",
        summary: [],
        content: [{ type: "reasoning_text", text }],
      })
      const user = { role: "user", content: "start" }
      const said = { role: "assistant", content: "checking" }
      const typedSaid = { type: "message", role: "assistant", content: "next" }
      const first = thought("first")
      const later = thought("later")
      const second = thought("second")
      const call = {
        type: "function_call",
        call_id: "c1",
        name: "read",
        arguments: "{}",
      }
      const result = {
        type: "function_call_output",
        call_id: "c1",
        output: "data",
      }
      const customCall = {
        type: "custom_tool_call",
        call_id: "c2",
        name: "run",
        input: "pwd",
      }
      const customResult = {
        type: "custom_tool_call_output",
        call_id: "c2",
        output: "data",
      }
      const input = [
        user,
        said,
        first,
        call,
        later,
        result,
        typedSaid,
        customCall,
        second,
        customResult,
        said,
        call,
        result,
        first,
        said,
        later,
      ]
      const payload = {
        model: "client-alias",
        input,
        stream,
      } as ResponsesPayload
      const original = structuredClone(payload)
      await openAIResponsesCompatibleAdapter.createResponses?.({
        target: buildTarget({
          upstreamModelId: replay ? "deepseek-flash" : "gpt-test",
        }),
        connection: buildConnection(),
        credential: buildCredential(),
        payload,
      })
      const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
        string,
        unknown
      >
      expect(sent.input).toEqual(
        replay ?
          [
            user,
            first,
            said,
            call,
            later,
            result,
            second,
            typedSaid,
            customCall,
            customResult,
            said,
            call,
            result,
            first,
            said,
            later,
          ]
        : input,
      )
      expect(sent.stream).toBe(stream)
      expect(sent.model).toBe(replay ? "deepseek-flash" : "gpt-test")
      expect(payload).toEqual(original)
    },
  )

  test.each([
    { role: "user", content: "new turn" },
    { type: "message", role: "system", content: "system" },
    { role: "developer", content: "developer" },
    { type: "function_call_output", call_id: "c1", output: "data" },
    { type: "custom_tool_call_output", call_id: "c1", output: "data" },
    { type: "unknown", role: "assistant", content: "opaque boundary" },
    { type: "unknown" },
  ])("never moves DeepSeek reasoning across boundary %j", async (boundary) => {
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence([{ id: "resp_boundary", output: [] }], captured)
    const said = { role: "assistant", content: "before" }
    const thought = {
      type: "reasoning",
      summary: [],
      content: [{ type: "reasoning_text", text: "after boundary" }],
    }
    const call = {
      type: "function_call",
      call_id: "c1",
      name: "read",
      arguments: "{}",
    }
    const input = [said, call, boundary, said, thought, call]
    const payload = {
      model: "deepseek-flash",
      input,
      stream: false,
    } as ResponsesPayload
    const original = structuredClone(payload)
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget({ upstreamModelId: "deepseek-flash" }),
      connection: buildConnection(),
      credential: buildCredential(),
      payload,
    })
    const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
      string,
      unknown
    >
    expect(sent.input).toEqual([said, call, boundary, thought, said, call])
    expect(payload).toEqual(original)
  })

  test.each([
    {
      baseUrl: "https://api.deepseek.com/v1",
      model: "model-alias",
      replay: true,
    },
    {
      baseUrl: "https://third-party.test/v1",
      model: "vendor/DeepSeek-flash",
      replay: true,
    },
    {
      baseUrl: "https://third-party.test/deepseek",
      model: "gpt-test",
      replay: false,
    },
    ...[
      "api.openai.com",
      "api.x.ai",
      "api.githubcopilot.com",
      "chatgpt.com",
      "api.anthropic.com",
      "test.openai.azure.com",
    ].map((host) => ({
      baseUrl: `https://${host}/v1`,
      model: "deepseek-flash",
      replay: false,
    })),
  ])(
    "replays Responses reasoning text only for eligible upstreams ($baseUrl $model)",
    async ({ baseUrl, model, replay }) => {
      const captured: Array<{ url: string; body: string }> = []
      mockFetchSequence([{ id: "resp_done", model }], captured)
      const input = [
        {
          type: "reasoning",
          id: "r1",
          summary: [{ type: "summary_text", text: "summary A" }],
          encrypted_content: "opaque",
        },
        { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "data A" },
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "short summary" }],
          content: [{ type: "reasoning_text", text: "full thought B" }],
        },
        { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c2", output: "data B" },
        { type: "reasoning", summary: [], encrypted_content: "unreadable" },
      ]
      const payload = {
        model: "deepseek-client-alias",
        input,
        stream: false,
      } as ResponsesPayload
      const original = structuredClone(payload)
      await openAIResponsesCompatibleAdapter.createResponses?.({
        target: buildTarget({ upstreamModelId: model }),
        connection: buildConnection({ baseUrl, stripPreviousResponseId: true }),
        credential: buildCredential(),
        payload,
      })
      const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
        string,
        unknown
      >
      expect(sent.input).toEqual(
        replay ?
          [
            {
              type: "reasoning",
              summary: [],
              content: [{ type: "reasoning_text", text: "summary A" }],
            },
            input[1],
            input[2],
            {
              type: "reasoning",
              summary: [],
              content: [{ type: "reasoning_text", text: "full thought B" }],
            },
            input[4],
            input[5],
          ]
        : input,
      )
      expect(payload).toEqual(original)
      const cached = getStatelessTranscript(SCOPE, "resp_done")
      expect(cached?.input).toEqual(
        replay ?
          [
            {
              type: "reasoning",
              id: "r1",
              summary: [],
              content: [{ type: "reasoning_text", text: "summary A" }],
            },
            input[1],
            input[2],
            {
              type: "reasoning",
              summary: [],
              content: [{ type: "reasoning_text", text: "full thought B" }],
            },
            input[4],
            input[5],
          ]
        : input,
      )
    },
  )

  test("accepts a first turn when stripping is enabled", async () => {
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_new", model: "Atria-Dawn-Preview" }],
      captured,
    )

    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: "what did I just say?",
        stream: false,
      },
    })

    expect(captured[0]?.url).toBe("https://api.atria-asi.ai/v1/responses")
    const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
      string,
      unknown
    >
    expect(sent["model"]).toBe("Atria-Dawn-Preview")
    expect("previous_response_id" in sent).toBe(false)
  })

  test("passes previous_response_id through by default", async () => {
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_new", model: "Atria-Dawn-Preview" }],
      captured,
    )

    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ baseUrl: "https://api.openai.com/v1" }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: "what did I just say?",
        previous_response_id: "resp_prev123",
        stream: false,
      },
    })

    const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
      string,
      unknown
    >
    expect(sent["previous_response_id"]).toBe("resp_prev123")
  })

  test("a relay cache miss rejects instead of passing an id it cannot resolve", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(new Response("{}", { status: 200 })),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    await expect(
      openAIResponsesCompatibleAdapter.createResponses?.({
        target: buildTarget(),
        connection: buildConnection({
          baseUrl: "https://third-party.test/v1",
        }),
        credential: buildCredential(),
        payload: {
          model: "Atria-Dawn-Preview",
          input: "follow up",
          previous_response_id: "resp_missing",
          stream: false,
        },
      }),
    ).rejects.toMatchObject({
      response: { status: 400 },
      responseBody: expect.stringContaining("previous_response_not_found"),
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("flag persists through create/update", async () => {
    await createConnection({
      id: "atria-asi",
      name: "atria-asi",
      protocol: "openai-responses-compatible",
      baseUrl: "https://api.atria-asi.ai/v1",
      stripPreviousResponseId: true,
    })
    expect(getProviderConnection("atria-asi")?.stripPreviousResponseId).toBe(
      true,
    )

    await updateConnection("atria-asi", { stripPreviousResponseId: false })
    expect(getProviderConnection("atria-asi")?.stripPreviousResponseId).toBe(
      false,
    )
  })

  test("rewrites output_text history to input_text when enabled", async () => {
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_new", model: "Atria-Dawn-Preview" }],
      captured,
    )

    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [{ type: "output_text", text: "hello" }],
          } as unknown as ResponsesInputItem,
          { role: "user", content: "and more" },
        ],
        stream: false,
      },
    })

    const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
      string,
      unknown
    >
    expect(sent["input"]).toEqual([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "input_text", text: "hello" }],
      },
      { role: "user", content: "and more" },
    ])
  })

  test("leaves input_text and string input untouched", () => {
    expect(
      sanitizeStatelessInputItems([
        { role: "user", content: "hi" },
        {
          role: "user",
          content: [{ type: "input_text", text: "hey" }],
        } as unknown as ResponsesInputItem,
      ]),
    ).toEqual([
      { role: "user", content: "hi" },
      {
        role: "user",
        content: [{ type: "input_text", text: "hey" }],
      },
    ])
    expect(sanitizeStatelessInputItems("hi")).toBe("hi")
  })
})

describe("openai-responses transcript replay", () => {
  const turn1Input: Array<ResponsesInputItem> = [
    { role: "user", content: "hi" },
  ]
  const turn1Output = [
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "ok" }],
    },
  ]
  // 发往无状态中转的形态:output_text 已清洗为 input_text(文本保留)。
  const turn1OutputSanitized = [
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [{ type: "input_text", text: "ok" }],
    },
  ]

  async function runTurn1(params?: {
    input?: ResponsesPayload["input"]
    instructions?: string
  }) {
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_1", model: "Atria-Dawn-Preview", output: turn1Output }],
      captured,
    )
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: params?.input ?? turn1Input,
        instructions: params?.instructions,
        stream: false,
      },
    })
    return captured
  }

  async function runTurn2(
    payload: ResponsesPayload,
    connectionId = "atria-asi",
  ) {
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_2", model: "Atria-Dawn-Preview", output: [] }],
      captured,
    )
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget({ connectionId, connectionName: connectionId }),
      connection: buildConnection({
        id: connectionId,
        name: connectionId,
        stripPreviousResponseId: true,
      }),
      credential: buildCredential(),
      payload,
    })
    return JSON.parse(captured[0]?.body ?? "{}") as Record<string, unknown>
  }

  test("second turn replays history as self-contained input", async () => {
    await runTurn1()
    const sent = await runTurn2({
      model: "Atria-Dawn-Preview",
      input: [{ role: "user", content: "and more" }],
      previous_response_id: "resp_1",
      stream: false,
    })

    expect("previous_response_id" in sent).toBe(false)
    expect(sent["input"]).toEqual([
      ...turn1Input,
      ...turn1OutputSanitized,
      { role: "user", content: "and more" },
    ])
  })

  test("string input is normalized for replay", async () => {
    await runTurn1({ input: "hi" })
    const sent = await runTurn2({
      model: "Atria-Dawn-Preview",
      input: "and more",
      previous_response_id: "resp_1",
      stream: false,
    })

    expect(sent["input"]).toEqual([
      { role: "user", content: "hi" },
      ...turn1OutputSanitized,
      { role: "user", content: "and more" },
    ])
  })

  test.each([
    { stream: false, terminalOutput: true },
    { stream: true, terminalOutput: true },
    { stream: true, terminalOutput: false },
  ])(
    "DeepSeek overlapping replay keeps distinct reasoning once across three turns (stream=$stream terminalOutput=$terminalOutput)",
    async ({ stream, terminalOutput }) => {
      const captured: Array<Record<string, unknown>> = []
      const user = { id: "u1", type: "message", role: "user", content: "hi" }
      // Equal text in different items is legitimate; dedupe must use identity.
      const thoughts = [1, 2].map((round) => ({
        id: `r${round}`,
        type: "reasoning",
        summary: [{ type: "summary_text", text: "short summary" }],
        content: [{ type: "reasoning_text", text: "same readable thought" }],
        encrypted_content: "unused ciphertext".repeat(1024),
      }))
      const calls = [1, 2].map((round) => ({
        type: "function_call",
        call_id: `c${round}`,
        name: "read",
        arguments: JSON.stringify({ path: `file-${round}` }),
      }))
      const results = [1, 2].map((round) => ({
        type: "function_call_output",
        call_id: `c${round}`,
        output: `data-${round}`,
      }))
      const outputs = [[thoughts[0], calls[0]], [thoughts[1], calls[1]], []]
      globalThis.fetch = mock((_url: unknown, init?: RequestInit) => {
        const round = captured.length
        captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        const response = {
          id: `resp_${round}`,
          model: "deepseek-flash",
          status: "completed",
          output: outputs[round],
        }
        const events = [
          ...(!terminalOutput ?
            (outputs[round] ?? []).map((item, output_index) => ({
              type: "response.output_item.done",
              output_index,
              item,
            }))
          : []),
          {
            type: "response.completed",
            response: {
              ...response,
              output: terminalOutput ? response.output : [],
            },
          },
        ]
        return Promise.resolve(
          stream ?
            new Response(
              events
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            )
          : Response.json(response),
        )
      }) as unknown as typeof fetch
      const inputs = [
        [user],
        [results[0]],
        [thoughts[0], calls[0], results[0], thoughts[1], calls[1], results[1]],
      ]
      for (const [round, input] of inputs.entries()) {
        const payload = {
          model: "deepseek-flash",
          input,
          stream,
          ...(round > 0 ? { previous_response_id: `resp_${round - 1}` } : {}),
        } as ResponsesPayload
        const original = structuredClone(payload)
        const result = await openAIResponsesCompatibleAdapter.createResponses?.(
          {
            target: buildTarget({ upstreamModelId: "deepseek-flash" }),
            connection: buildConnection({ stripPreviousResponseId: true }),
            credential: buildCredential(),
            payload,
          },
        )
        if (stream)
          await drain(
            (result as { response: AsyncIterable<CopilotStreamEventLike> })
              .response,
          )
        expect(payload).toEqual(original)
        const cached = getStatelessTranscript(SCOPE, `resp_${round}`)
        const cachedThoughts = cached?.input.filter(
          (item) => (item as { type?: string }).type === "reasoning",
        )
        expect(cachedThoughts).toEqual(
          thoughts.slice(0, Math.min(round + 1, 2)).map(({ id }) => ({
            type: "reasoning",
            id,
            summary: [],
            content: [
              { type: "reasoning_text", text: "same readable thought" },
            ],
          })),
        )
      }
      const reasoning = {
        type: "reasoning",
        summary: [],
        content: [{ type: "reasoning_text", text: "same readable thought" }],
      }
      expect(captured[2]?.input).toEqual([
        user,
        reasoning,
        calls[0],
        results[0],
        reasoning,
        calls[1],
        results[1],
      ])
      expect(captured[2]).not.toHaveProperty("previous_response_id")
    },
  )

  test.each([false, true])(
    "cache miss rejects instead of silently losing history (stream=%s)",
    async (stream) => {
      await expect(
        runTurn2({
          model: "Atria-Dawn-Preview",
          input: "standalone?",
          previous_response_id: "resp_unknown",
          stream,
        }),
      ).rejects.toMatchObject({
        response: { status: 400 },
        responseBody: expect.stringContaining("previous_response_not_found"),
      })
      expect(globalThis.fetch).toHaveBeenCalledTimes(0)
    },
  )

  test("another account gets the history whole, its foreign ids dropped; another caller misses", async () => {
    await runTurn1()
    const sent = await runTurn2(
      {
        model: "Atria-Dawn-Preview",
        input: "standalone?",
        previous_response_id: "resp_1",
        stream: false,
      },
      "other-conn",
    )
    expect(sent["input"]).toEqual([
      ...turn1Input,
      {
        type: "message",
        role: "assistant",
        content: [{ type: "input_text", text: "ok" }],
      },
      { role: "user", content: "standalone?" },
    ])
    await expect(
      openAIResponsesCompatibleAdapter.createResponses?.({
        target: buildTarget(),
        connection: buildConnection({ stripPreviousResponseId: true }),
        credential: buildCredential(),
        ctx: { transcriptScopeId: "someone-else" },
        payload: {
          model: "Atria-Dawn-Preview",
          input: "steal",
          previous_response_id: "resp_1",
          stream: false,
        },
      }),
    ).rejects.toMatchObject({ response: { status: 400 } })
  })

  test("instructions carry forward unless the turn sets its own", async () => {
    await runTurn1({ instructions: "sys1" })

    const carried = await runTurn2({
      model: "Atria-Dawn-Preview",
      input: [{ role: "user", content: "and more" }],
      previous_response_id: "resp_1",
      stream: false,
    })
    expect(carried["instructions"]).toBe("sys1")

    const overridden = await runTurn2({
      model: "Atria-Dawn-Preview",
      input: [{ role: "user", content: "and more" }],
      instructions: "sys2",
      previous_response_id: "resp_1",
      stream: false,
    })
    expect(overridden["instructions"]).toBe("sys2")
  })

  test("streaming turn records transcript on completed", async () => {
    const sse =
      [
        `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_s1", output: [] } })}`,
        `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: turn1Output[0] })}`,
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_s1", output: turn1Output } })}`,
        "",
      ].join("\n\n") + "\n"
    const captured: Array<{ url: string; body: string }> = []
    const fetchMock = mock((url: unknown, init?: { body?: unknown }) => {
      captured.push({ url: String(url), body: String(init?.body ?? "") })
      return Promise.resolve(
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      )
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const result = await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: turn1Input,
        stream: true,
      },
    })
    const stream = (
      result as { response: AsyncIterable<CopilotStreamEventLike> }
    ).response
    await drain(stream)

    expect(getStatelessTranscript(SCOPE, "resp_s1")?.input).toEqual([
      ...turn1Input,
      ...turn1Output,
    ])

    const sent = await runTurn2({
      model: "Atria-Dawn-Preview",
      input: [{ role: "user", content: "and more" }],
      previous_response_id: "resp_s1",
      stream: false,
    })
    expect(sent["input"]).toEqual([
      ...turn1Input,
      ...turn1OutputSanitized,
      { role: "user", content: "and more" },
    ])
  })

  // The registry boundary pins response.id to the first id seen and the
  // client chains continuations with that pinned id. The transcript must be
  // keyed by the same id, or a renamed/omitted terminal id strands the turn
  // and the next previous_response_id falsely misses (a hard 400 in strip
  // mode).
  test.each([
    ["A renamed", "resp_renamed"],
    ["An omitted", ""],
  ])(
    "%s terminal id still records under the id the client saw",
    async (_mode, terminalId) => {
      const completed: Record<string, unknown> = { output: turn1Output }
      if (terminalId) completed.id = terminalId
      await drain(
        snoopResponsesStreamForTranscript(
          toEvents([
            {
              type: "response.created",
              response: { id: "resp_pin", output: [] },
            },
            {
              type: "response.output_item.done",
              output_index: 0,
              item: turn1Output[0],
            },
            { type: "response.completed", response: completed },
          ]),
          { connectionId: SCOPE, input: turn1Input },
        ),
      )
      expect(getStatelessTranscript(SCOPE, "resp_pin")?.input).toEqual([
        ...turn1Input,
        ...turn1Output,
      ])
      if (terminalId)
        expect(getStatelessTranscript(SCOPE, terminalId)).toBeUndefined()
    },
  )

  test("a WebSocket turn keeps store:false and stays scoped to its socket", async () => {
    const ctx = {
      transcriptScopeId: "ws-caller",
      downstreamWebsocket: true,
      executionSessionId: "socket-a",
    } as const
    const first: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_ws1", model: "Atria-Dawn-Preview", output: turn1Output }],
      first,
    )
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      ctx,
      payload: {
        model: "Atria-Dawn-Preview",
        input: turn1Input,
        store: false,
        stream: false,
      },
    })
    expect(
      getStatelessTranscript("responses:ws-caller:ws:socket-a", "resp_ws1")
        ?.input,
    ).toEqual([...turn1Input, ...turn1Output])

    const second: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_ws2", model: "Atria-Dawn-Preview", output: [] }],
      second,
    )
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      ctx,
      payload: {
        model: "Atria-Dawn-Preview",
        input: "and more",
        store: false,
        previous_response_id: "resp_ws1",
        stream: false,
      },
    })
    const sent = JSON.parse(second[0]?.body ?? "{}") as Record<string, unknown>
    expect(sent["input"]).toEqual([
      ...turn1Input,
      ...turn1OutputSanitized,
      { role: "user", content: "and more" },
    ])

    await expect(
      openAIResponsesCompatibleAdapter.createResponses?.({
        target: buildTarget(),
        connection: buildConnection({ stripPreviousResponseId: true }),
        credential: buildCredential(),
        ctx: { ...ctx, executionSessionId: "socket-b" },
        payload: {
          model: "Atria-Dawn-Preview",
          input: "steal",
          store: false,
          previous_response_id: "resp_ws1",
          stream: false,
        },
      }),
    ).rejects.toMatchObject({
      response: { status: 400 },
      responseBody: expect.stringContaining("previous_response_not_found"),
    })
  })

  test("closing a socket drops its stateless Responses transcripts", async () => {
    const ctx = {
      transcriptScopeId: "ws-caller",
      downstreamWebsocket: true,
      executionSessionId: "socket-close",
    } as const
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_close", model: "Atria-Dawn-Preview", output: turn1Output }],
      captured,
    )
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      ctx,
      payload: {
        model: "Atria-Dawn-Preview",
        input: turn1Input,
        store: false,
        stream: false,
      },
    })
    expect(
      getStatelessTranscript(
        "responses:ws-caller:ws:socket-close",
        "resp_close",
      ),
    ).toBeDefined()
    expect(clearStatelessTranscriptsByExecutionId("socket-close")).toBe(1)
    await expect(
      openAIResponsesCompatibleAdapter.createResponses?.({
        target: buildTarget(),
        connection: buildConnection({ stripPreviousResponseId: true }),
        credential: buildCredential(),
        ctx,
        payload: {
          model: "Atria-Dawn-Preview",
          input: "after close",
          store: false,
          previous_response_id: "resp_close",
          stream: false,
        },
      }),
    ).rejects.toMatchObject({ response: { status: 400 } })
  })
})

describe("openai-responses translated targets", () => {
  test("translated chat targets are stripped but never replayed or recorded", async () => {
    // 原生路径先记一笔,证明翻译链路即使命中也不重放。
    const first: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [
        {
          id: "resp_1",
          model: "Atria-Dawn-Preview",
          output: [
            {
              id: "msg_1",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "ok" }],
            },
          ],
        },
      ],
      first,
    )
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget(),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: [{ role: "user", content: "hi" }],
        stream: false,
      },
    })

    // 翻译链路(chat 客户端经 createChatViaResponses 进来,翻译器不产生
    // previous_response_id;这里带一个防御性的脏 id):只 strip,不重放不记账。
    const captured: Array<{ url: string; body: string }> = []
    mockFetchSequence(
      [{ id: "resp_t", model: "Atria-Dawn-Preview", output: [] }],
      captured,
    )
    const delta: Array<ResponsesInputItem> = [
      { role: "user", content: "chat turn" },
    ]
    await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget({ isTranslated: true }),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: delta,
        previous_response_id: "resp_1",
        stream: false,
      },
    })

    const sent = JSON.parse(captured[0]?.body ?? "{}") as Record<
      string,
      unknown
    >
    expect("previous_response_id" in sent).toBe(false)
    expect(sent["input"]).toEqual(delta)
    expect(getStatelessTranscript(SCOPE, "resp_t")).toBeUndefined()
  })

  test("translated streaming targets are not recorded", async () => {
    const sse =
      [
        `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_ts", output: [] } })}`,
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ts", output: [] } })}`,
        "",
      ].join("\n\n") + "\n"
    const fetchMock = mock(() =>
      Promise.resolve(
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const result = await openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget({ isTranslated: true }),
      connection: buildConnection({ stripPreviousResponseId: true }),
      credential: buildCredential(),
      payload: {
        model: "Atria-Dawn-Preview",
        input: [{ role: "user", content: "chat turn" }],
        stream: true,
      },
    })
    const stream = (
      result as { response: AsyncIterable<CopilotStreamEventLike> }
    ).response
    await drain(stream)

    expect(getStatelessTranscript(SCOPE, "resp_ts")).toBeUndefined()
  })
})

describe("snoopResponsesStreamForTranscript", () => {
  test("passes events through and records on completed", async () => {
    const item = { id: "msg_1", type: "message", role: "assistant" }
    const seen: Array<CopilotStreamEventLike> = []
    for await (const event of snoopResponsesStreamForTranscript(
      toEvents([
        { type: "response.created", response: { id: "resp_x" } },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { id: "resp_x", output: [item] },
        },
      ]),
      { connectionId: "c1", input: [{ role: "user", content: "hi" }] },
    )) {
      seen.push(event)
    }

    expect(seen).toHaveLength(3)
    expect(getStatelessTranscript("c1", "resp_x")?.input).toEqual([
      { role: "user", content: "hi" },
      item,
    ])
  })

  test("failed streams are not recorded", async () => {
    const seen: Array<CopilotStreamEventLike> = []
    for await (const event of snoopResponsesStreamForTranscript(
      toEvents([
        { type: "response.created", response: { id: "resp_bad" } },
        { type: "response.failed", response: { error: { message: "boom" } } },
      ]),
      { connectionId: "c1", input: [{ role: "user", content: "hi" }] },
    )) {
      seen.push(event)
    }

    expect(seen).toHaveLength(2)
    expect(getStatelessTranscript("c1", "resp_bad")).toBeUndefined()
  })

  test("overflowing streams pass through but are not recorded", async () => {
    const payloads: Array<Record<string, unknown>> = [
      { type: "response.created", response: { id: "resp_big" } },
    ]
    for (let index = 0; index < 4001; index += 1) {
      payloads.push({
        type: "response.output_item.done",
        output_index: index,
        item: { id: `msg_${index}`, type: "message", role: "assistant" },
      })
    }
    payloads.push({
      type: "response.completed",
      response: { id: "resp_big", output: [] },
    })

    const seen: Array<CopilotStreamEventLike> = []
    for await (const event of snoopResponsesStreamForTranscript(
      toEvents(payloads),
      { connectionId: "c1", input: [{ role: "user", content: "hi" }] },
    )) {
      seen.push(event)
    }

    expect(seen).toHaveLength(payloads.length)
    expect(getStatelessTranscript("c1", "resp_big")).toBeUndefined()
  })
})

describe("native continuation (Magpie's prev_response)", () => {
  const hi = [{ role: "user" as const, content: "hi" }]
  const answer = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "ok" }],
  }
  function reply(status: number, body: Record<string, unknown>): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  }
  function sequence(replies: Array<() => Response>, sent: Array<unknown>) {
    let i = 0
    globalThis.fetch = mock((_url: unknown, init?: { body?: unknown }) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")))
      return Promise.resolve(replies[Math.min(i++, replies.length - 1)]!())
    }) as unknown as typeof fetch
  }
  const run = (
    baseUrl: string,
    input: unknown,
    extra = {},
    id = "c1",
    ctx?: Record<string, unknown>,
  ) =>
    openAIResponsesCompatibleAdapter.createResponses?.({
      target: buildTarget({ connectionId: id }),
      connection: buildConnection({ id, baseUrl }),
      credential: buildCredential(),
      ...(ctx ? { ctx: ctx as never } : {}),
      payload: { model: "m", input, stream: false, ...extra } as never,
    })

  beforeEach(() => clearResponsesDeltaLapsesForTest())

  test("OpenAI gets the delta; another account gets the whole conversation", async () => {
    const sent: Array<Record<string, unknown>> = []
    sequence(
      [
        () => reply(200, { id: "resp_1", output: [answer] }),
        () => reply(200, { id: "resp_2", output: [] }),
      ],
      sent,
    )
    await run("https://api.openai.com/v1", hi)
    await run("https://api.openai.com/v1", "next", {
      previous_response_id: "resp_1",
    })
    expect(sent[1]).toMatchObject({
      previous_response_id: "resp_1",
      input: "next",
    })
    await run(
      "https://api.openai.com/v1",
      "elsewhere",
      { previous_response_id: "resp_1" },
      "c2",
    )
    expect(sent[2]?.previous_response_id).toBeUndefined()
    expect(sent[2]?.input).toEqual([
      ...hi,
      { type: "message", role: "assistant", content: answer.content },
      { role: "user", content: "elsewhere" },
    ])
  })

  test("a store:false WebSocket turn replays whole when the vendor was told not to store", async () => {
    const sent: Array<Record<string, unknown>> = []
    sequence(
      [
        () => reply(200, { id: "resp_ws_openai_1", output: [answer] }),
        () => reply(200, { id: "resp_ws_openai_2", output: [] }),
      ],
      sent,
    )
    const ctx = {
      transcriptScopeId: "ws-openai",
      downstreamWebsocket: true,
      executionSessionId: "sock-openai",
    }
    await run("https://api.openai.com/v1", hi, { store: false }, "c1", ctx)
    expect(
      getStatelessTranscript(
        "responses:ws-openai:ws:sock-openai",
        "resp_ws_openai_1",
      ),
    ).toBeDefined()
    await run(
      "https://api.openai.com/v1",
      "next",
      { store: false, previous_response_id: "resp_ws_openai_1" },
      "c1",
      ctx,
    )
    expect(sent[1]?.previous_response_id).toBeUndefined()
    expect(JSON.stringify(sent[1]?.input)).toContain("hi")
  })

  test.each([false, true])(
    "a relay-refused delta is resent whole exactly once (stream=%s)",
    async (stream) => {
      const sent: Array<Record<string, unknown>> = []
      const whole = {
        id: "resp_2",
        model: "m",
        status: "completed",
        output: [],
      }
      const sse = () =>
        new Response(
          [
            `data: ${JSON.stringify({ type: "response.created", response: { ...whole, status: "in_progress" } })}`,
            `data: ${JSON.stringify({ type: "response.completed", response: whole })}`,
            "",
          ].join("\n\n") + "\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      sequence(
        [
          () => reply(200, { id: "resp_1", output: [answer] }),
          () =>
            reply(400, {
              error: {
                code: "previous_response_not_found",
                message: "gone",
              },
            }),
          () => (stream ? sse() : reply(200, whole)),
        ],
        sent,
      )
      await run("https://relay.test/v1", hi)
      const result = await run("https://relay.test/v1", "next", {
        previous_response_id: "resp_1",
        stream,
      })
      if (stream)
        await drain(
          (result as { response: AsyncIterable<CopilotStreamEventLike> })
            .response,
        )
      expect(sent).toHaveLength(3)
      expect(sent[1]?.previous_response_id).toBe("resp_1")
      expect(sent[2]?.previous_response_id).toBeUndefined()
      expect(JSON.stringify(sent[2]?.input)).toContain("hi")
    },
  )

  test("a refused delta is sent again whole", async () => {
    const sent: Array<Record<string, unknown>> = []
    sequence(
      [
        () => reply(200, { id: "resp_1", output: [answer] }),
        () =>
          reply(400, {
            error: { code: "previous_response_not_found", message: "gone" },
          }),
        () => reply(200, { id: "resp_2", output: [] }),
      ],
      sent,
    )
    await run("https://api.openai.com/v1", hi)
    const result = await run("https://api.openai.com/v1", "next", {
      previous_response_id: "resp_1",
    })
    expect((result?.response as { id: string }).id).toBe("resp_2")
    expect(sent[2]?.previous_response_id).toBeUndefined()
    expect(JSON.stringify(sent[2]?.input)).toContain('"hi"')
  })

  test("a relay that does not echo the id is sent whole, then whole for a day", async () => {
    const sent: Array<Record<string, unknown>> = []
    sequence(
      [
        () => reply(200, { id: "resp_1", output: [answer] }),
        () => reply(200, { id: "resp_2", output: [] }),
        () => reply(200, { id: "resp_3", output: [] }),
        () => reply(200, { id: "resp_4", output: [] }),
      ],
      sent,
    )
    await run("https://relay.test/v1", hi)
    await run("https://relay.test/v1", "next", {
      previous_response_id: "resp_1",
    })
    expect(sent[1]?.previous_response_id).toBe("resp_1")
    expect(sent[2]?.previous_response_id).toBeUndefined()
    expect(JSON.stringify(sent[2]?.input)).toContain('"hi"')
    await run("https://relay.test/v1", "again", {
      previous_response_id: "resp_3",
    })
    expect(sent[3]?.previous_response_id).toBeUndefined()
    expect(sent).toHaveLength(4)
  })

  test("an early break cancels an echoing relay's SSE body", async () => {
    const sent: Array<unknown> = []
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const created = {
          type: "response.created",
          response: { id: "resp_2", previous_response_id: "resp_1" },
        }
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(created)}\n\n`),
        )
      },
      cancel() {
        cancelled = true
      },
    })
    sequence(
      [
        () => reply(200, { id: "resp_1", output: [answer] }),
        () =>
          new Response(body, {
            headers: { "content-type": "text/event-stream" },
          }),
      ],
      sent,
    )
    await run("https://relay.test/v1", hi)
    const result = (await run("https://relay.test/v1", "next", {
      stream: true,
      previous_response_id: "resp_1",
    })) as { response: AsyncIterable<CopilotStreamEventLike> }
    for await (const event of result.response) {
      expect(event.data).toContain("response.created")
      break
    }
    // The reader's cancel callback can run on a later event-loop turn.
    for (let waited = 0; waited < 100 && !cancelled; waited++)
      await Bun.sleep(1)
    expect(sent).toHaveLength(2)
    expect(cancelled).toBe(true)
  })

  test("a relay that echoes the id keeps getting deltas", async () => {
    const sent: Array<Record<string, unknown>> = []
    sequence(
      [
        () => reply(200, { id: "resp_1", output: [answer] }),
        () =>
          reply(200, {
            id: "resp_2",
            previous_response_id: "resp_1",
            output: [],
          }),
      ],
      sent,
    )
    await run("https://relay.test/v1", hi)
    await run("https://relay.test/v1", "next", {
      previous_response_id: "resp_1",
    })
    expect(sent).toHaveLength(2)
    expect(sent[1]?.input).toBe("next")
  })
})
