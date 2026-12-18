import { describe, expect, test } from "bun:test"

import type { ProviderConnection } from "~/lib/provider-connections"
import type { WindsurfStreamEvent } from "~/services/windsurf/collect-response"

import { clearDevinUserJwtCacheForTest } from "~/services/windsurf/auth"
import {
  chunkFromText,
  chunkFromToolCallArgs,
  chunkFromToolCallInit,
  doneChunk,
} from "~/services/windsurf/chunk-builders"
import { collectChatCompletion } from "~/services/windsurf/collect-response"
import { createWindsurfChatCompletionsOnce } from "~/services/windsurf/create-chat-completions"
import {
  encodeConnectFrame,
  ProtobufEncoder,
} from "~/services/windsurf/protobuf"
import {
  getWindsurfSignatureType,
  rememberWindsurfSignature,
} from "~/services/windsurf/thinking-signatures"

/**
 * The non-streaming collector reads the structured `collected` twin that
 * `streamToOpenAI` attaches, instead of re-parsing the SSE JSON it had just
 * serialized. The two must stay interchangeable — this feeds the identical
 * event sequence both ways and requires byte-identical results.
 */
const REQ = "chatcmpl-test"
const MODEL = "swe-1-7"

function buildEvents(): Array<WindsurfStreamEvent> {
  const usage = {
    prompt_tokens: 120,
    completion_tokens: 34,
    total_tokens: 154,
    cached_tokens: 90,
    cache_read_tokens: 90,
    cache_write_tokens: 10,
  }
  return [
    {
      data: chunkFromText({
        requestId: REQ,
        model: MODEL,
        text: "thinking hard",
        field: "reasoning_text",
      }),
      collected: { reasoningText: "thinking hard" },
    },
    {
      data: chunkFromText({
        requestId: REQ,
        model: MODEL,
        text: "SIG",
        field: "reasoning_opaque",
      }),
      collected: { reasoningOpaque: "SIG" },
    },
    {
      data: chunkFromText({
        requestId: REQ,
        model: MODEL,
        text: "Hello ",
        field: "content",
      }),
      collected: { content: "Hello " },
    },
    {
      data: chunkFromText({
        requestId: REQ,
        model: MODEL,
        text: "世界🎉",
        field: "content",
      }),
      collected: { content: "世界🎉" },
    },
    {
      data: chunkFromToolCallInit({
        requestId: REQ,
        model: MODEL,
        toolIndex: 0,
        callId: "call_1",
        toolName: "bash",
      }),
      collected: {
        toolCalls: [
          { index: 0, id: "call_1", function: { name: "bash", arguments: "" } },
        ],
      },
    },
    {
      data: chunkFromToolCallArgs({
        requestId: REQ,
        model: MODEL,
        toolIndex: 0,
        args: '{"cmd":',
      }),
      collected: {
        toolCalls: [{ index: 0, function: { arguments: '{"cmd":' } }],
      },
    },
    {
      data: chunkFromToolCallArgs({
        requestId: REQ,
        model: MODEL,
        toolIndex: 0,
        args: '"ls"}',
      }),
      collected: {
        toolCalls: [{ index: 0, function: { arguments: '"ls"}' } }],
      },
    },
    {
      data: doneChunk({
        requestId: REQ,
        model: MODEL,
        finishReason: "tool_calls",
        usage,
      }),
      collected: {
        finishReason: "tool_calls",
        usage: {
          prompt_tokens: 120,
          completion_tokens: 34,
          total_tokens: 154,
          prompt_tokens_details: {
            cached_tokens: 90,
            cache_creation_input_tokens: 10,
          },
        },
      },
    },
    { data: "[DONE]" },
  ]
}

function toStream(
  events: Array<WindsurfStreamEvent>,
): AsyncIterable<WindsurfStreamEvent> {
  // Sync generator is sufficient (no upstream I/O); `for await` accepts it.
  return (function* () {
    for (const event of events) yield event
  })() as unknown as AsyncIterable<WindsurfStreamEvent>
}

function contentFrame(text: string): Uint8Array {
  const frame = new ProtobufEncoder()
  frame.writeString(3, text)
  return encodeConnectFrame(frame.toUint8Array(), false)
}

function stopFrame(reason: number): Uint8Array {
  const frame = new ProtobufEncoder()
  frame.writeVarint(5, reason)
  return encodeConnectFrame(frame.toUint8Array(), false)
}

function toolFrame(): Uint8Array {
  const call = new ProtobufEncoder()
  call.writeString(1, "call_stop")
  call.writeString(2, "read_file")
  call.writeString(3, "{}")
  const frame = new ProtobufEncoder()
  frame.writeMessage(6, call)
  return encodeConnectFrame(frame.toUint8Array(), false)
}

function eosFrame(): Uint8Array {
  const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
  eos[0] = 2
  return eos
}

function adapterConnection(id: string): ProviderConnection {
  return {
    id,
    name: id,
    protocol: "windsurf-native",
    baseUrl: "",
    enabled: true,
    priority: 0,
    createdAt: 0,
    metadata: {
      provider: "windsurf",
      settings: { baseUrl: "https://windsurf.test" },
    },
    credentials: [
      {
        id,
        authMode: "bearer",
        value: "test-key",
        enabled: true,
        status: "ready",
        createdAt: 0,
      },
    ],
  }
}

function mockWindsurfResponse(body: Uint8Array): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.includes("GetUserJwt")) return new Response(body)
    const auth = new ProtobufEncoder()
    auth.writeString(1, "test-jwt")
    return new Response(auth.toUint8Array())
  }) as typeof fetch
}

describe("windsurf non-streaming collector", () => {
  test.each(
    [false, true].flatMap((stream) =>
      ["text", "tool"].map((separator) => ({ stream, separator })),
    ),
  )(
    "actual adapter preserves per-block thinking signatures $stream $separator",
    async ({ stream, separator }) => {
      const originalFetch = globalThis.fetch
      const connection: ProviderConnection = {
        id: "thinking-response",
        name: "thinking-response",
        protocol: "windsurf-native",
        baseUrl: "",
        enabled: true,
        priority: 0,
        createdAt: 0,
        metadata: {
          provider: "windsurf",
          settings: { baseUrl: "https://windsurf.test" },
        },
        credentials: [
          {
            id: "thinking-response",
            authMode: "bearer",
            value: "test-key",
            enabled: true,
            status: "ready",
            createdAt: 0,
          },
        ],
      }
      const frame = (field: number, text: string) => {
        const encoded = new ProtobufEncoder()
        encoded.writeString(field, text)
        return encodeConnectFrame(encoded.toUint8Array(), false)
      }
      const tool = new ProtobufEncoder()
      tool.writeString(1, "call_sep")
      tool.writeString(2, "search")
      tool.writeString(3, "{}")
      const toolFrame = new ProtobufEncoder()
      toolFrame.writeMessage(6, tool)
      const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
      eos[0] = 2
      const firstSignature = `first-${stream}-${separator}-tail`
      const secondSignature = `second-${stream}-${separator}-longer-end`
      const body = Buffer.concat([
        frame(9, "first"),
        frame(10, `first-${stream}-${separator}-`),
        frame(10, "tail"),
        separator === "text" ?
          frame(3, "between")
        : encodeConnectFrame(toolFrame.toUint8Array(), false),
        frame(21, "type-first"),
        frame(9, "second"),
        frame(21, "type-second"),
        frame(10, `second-${stream}-${separator}-longer-`),
        frame(10, "end"),
        frame(3, "answer"),
        (() => {
          const stop = new ProtobufEncoder()
          stop.writeVarint(5, separator === "tool" ? 10 : 2)
          return encodeConnectFrame(stop.toUint8Array(), false)
        })(),
        eos,
      ])
      globalThis.fetch = (async (input: string | URL | Request) => {
        if (
          !String(input instanceof Request ? input.url : input).includes(
            "GetUserJwt",
          )
        )
          return new Response(body)
        const auth = new ProtobufEncoder()
        auth.writeString(1, "test-jwt")
        return new Response(auth.toUint8Array())
      }) as typeof fetch
      try {
        const result = await createWindsurfChatCompletionsOnce(
          { connection, credential: connection.credentials[0] },
          {
            model: MODEL,
            messages: [{ role: "user", content: "think" }],
            stream,
          },
        )
        let collected
        if (Symbol.asyncIterator in result) {
          const events: Array<WindsurfStreamEvent> = []
          for await (const event of result) events.push(event)
          expect(
            events.flatMap(({ data }) =>
              data && data !== "[DONE]" ?
                (JSON.parse(data).choices[0].delta.reasoning_opaque ?? [])
              : [],
            ),
          ).toEqual([
            `first-${stream}-${separator}-`,
            "tail",
            `second-${stream}-${separator}-longer-`,
            "end",
          ])
          collected = await collectChatCompletion(toStream(events), MODEL)
          const json = await collectChatCompletion(
            toStream(events.map(({ data }) => ({ data }))),
            MODEL,
          )
          expect({ ...collected, id: "", created: 0 }).toEqual({
            ...json,
            id: "",
            created: 0,
          })
        } else collected = result
        expect(collected.choices[0].message.content).toEqual([
          { type: "reasoning", text: "first", signature: firstSignature },
          ...(separator === "text" ?
            [{ type: "text" as const, text: "between" }]
          : []),
          { type: "reasoning", text: "second", signature: secondSignature },
          { type: "text", text: "answer" },
        ])
        expect(collected.choices[0].message.reasoning_opaque).toBeNull()
        expect(getWindsurfSignatureType(firstSignature)).toBe("type-first")
        expect(getWindsurfSignatureType(secondSignature)).toBe("type-second")
        expect(getWindsurfSignatureType("unknown-signature")).toBe("anthropic")
        expect(getWindsurfSignatureType("sealed.v1-signature")).toBe("sealed")
      } finally {
        globalThis.fetch = originalFetch
        clearDevinUserJwtCacheForTest()
      }
    },
  )

  test.each([false, true])(
    "actual adapter normalizes interleaved tool snapshots and incremental args (stream=%s)",
    async (stream) => {
      const originalFetch = globalThis.fetch
      const connection: ProviderConnection = {
        id: "windsurf-tool-deltas",
        name: "windsurf-tool-deltas",
        protocol: "windsurf-native",
        baseUrl: "",
        enabled: true,
        priority: 0,
        createdAt: 0,
        metadata: {
          provider: "windsurf",
          settings: { baseUrl: "https://windsurf.test" },
        },
        credentials: [
          {
            id: "windsurf-tool-deltas",
            authMode: "bearer",
            value: "test-key",
            enabled: true,
            status: "ready",
            createdAt: 0,
          },
        ],
      }
      const toolFrame = (id?: string, name?: string, args?: string) => {
        const call = new ProtobufEncoder()
        if (id !== undefined) call.writeString(1, id)
        if (name !== undefined) call.writeString(2, name)
        if (args !== undefined) call.writeString(3, args)
        const frame = new ProtobufEncoder()
        frame.writeMessage(6, call)
        return encodeConnectFrame(frame.toUint8Array(), false)
      }
      const finish = new ProtobufEncoder()
      finish.writeVarint(5, 10)
      const eos = encodeConnectFrame(new TextEncoder().encode("{}"), false)
      eos[0] = 2
      const body = Buffer.concat([
        toolFrame("call_a", "search", '{"query":'),
        toolFrame("call_b", "read", '{"path":'),
        toolFrame("call_a", "search", '{"query":"hel'),
        toolFrame("call_a", "search", '{"query":"hel'),
        toolFrame("call_a", undefined, '{"query":"hello"}'),
        toolFrame("call_b", undefined, '"x'),
        toolFrame(undefined, undefined, 'y"}'),
        toolFrame("call_a", "search", '{"query":"hello"}'),
        toolFrame("call_c", "empty", "{}"),
        encodeConnectFrame(finish.toUint8Array(), false),
        eos,
      ])
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input)
        if (!url.includes("GetUserJwt")) return new Response(body)
        const auth = new ProtobufEncoder()
        auth.writeString(1, "test-jwt")
        return new Response(auth.toUint8Array())
      }) as typeof fetch
      try {
        const result = await createWindsurfChatCompletionsOnce(
          { connection, credential: connection.credentials[0] },
          {
            model: MODEL,
            messages: [{ role: "user", content: "use tools" }],
            tools: ["search", "read", "empty"].map((name) => ({
              type: "function" as const,
              function: { name, parameters: { type: "object" } },
            })),
            stream,
          },
        )
        let collected
        if (Symbol.asyncIterator in result) {
          const events: Array<WindsurfStreamEvent> = []
          for await (const event of result) events.push(event)
          const calls = events.flatMap((event) => {
            if (!event.data || event.data === "[DONE]") return []
            const chunk = JSON.parse(event.data) as {
              choices: Array<{
                delta: {
                  tool_calls?: Array<{
                    index: number
                    id?: string
                    function: { arguments: string }
                  }>
                }
              }>
            }
            return chunk.choices[0].delta.tool_calls ?? []
          })
          expect(
            calls
              .filter((call) => call.id)
              .map(({ index, id }) => ({ index, id })),
          ).toEqual([
            { index: 0, id: "call_a" },
            { index: 1, id: "call_b" },
            { index: 2, id: "call_c" },
          ])
          expect(
            calls
              .filter((call) => !call.id)
              .map((call) => [call.index, call.function.arguments]),
          ).toEqual([
            [0, '{"query":'],
            [1, '{"path":'],
            [0, '"hel'],
            [0, 'lo"}'],
            [1, '"x'],
            [1, 'y"}'],
            [2, "{}"],
          ])
          collected = await collectChatCompletion(toStream(events), MODEL)
        } else collected = result
        expect(collected.choices[0].finish_reason).toBe("tool_calls")
        expect(collected.choices[0].message.tool_calls).toEqual([
          {
            id: "call_a",
            type: "function",
            function: { name: "search", arguments: '{"query":"hello"}' },
          },
          {
            id: "call_b",
            type: "function",
            function: { name: "read", arguments: '{"path":"xy"}' },
          },
          {
            id: "call_c",
            type: "function",
            function: { name: "empty", arguments: "{}" },
          },
        ])
      } finally {
        globalThis.fetch = originalFetch
        clearDevinUserJwtCacheForTest()
      }
    },
  )

  test("structured `collected` path matches the JSON fallback exactly", async () => {
    const events = buildEvents()

    const structured = await collectChatCompletion(toStream(events), MODEL)
    // Strip the twin so the collector is forced through JSON.parse(event.data).
    const stripped = events.map(({ data }) => ({ data }))
    const viaJson = await collectChatCompletion(toStream(stripped), MODEL)

    // `created` is a wall-clock second and may straddle a tick.
    const normalize = (r: typeof structured) => ({ ...r, created: 0, id: "" })
    expect(normalize(structured)).toEqual(normalize(viaJson))

    // And the collected content itself is correct, not just self-consistent.
    expect(structured.choices[0].message.content).toBe("Hello 世界🎉")
    expect(structured.choices[0].message.reasoning_opaque).toBe("SIG")
    expect(structured.choices[0].finish_reason).toBe("tool_calls")
    expect(structured.choices[0].message.tool_calls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: "bash", arguments: '{"cmd":"ls"}' },
      },
    ])
    expect(structured.usage).toMatchObject({
      prompt_tokens: 120,
      completion_tokens: 34,
      prompt_tokens_details: { cached_tokens: 90 },
    })
  })
  test("signature replay metadata is bounded and refreshes existing keys", () => {
    rememberWindsurfSignature("old-entry", "old-type")
    for (let i = 0; i < 512; i++)
      rememberWindsurfSignature(`bounded-${i}`, "type")
    expect(getWindsurfSignatureType("old-entry")).toBe("anthropic")
    rememberWindsurfSignature("bounded-0", "updated")
    rememberWindsurfSignature("new-entry", "new-type")
    expect(getWindsurfSignatureType("bounded-0")).toBe("updated")
    expect(getWindsurfSignatureType("bounded-1")).toBe("anthropic")
    const oversized = "x".repeat(4 * 1024 * 1024)
    rememberWindsurfSignature(oversized, "oversized")
    expect(getWindsurfSignatureType(oversized)).toBe("anthropic")
  })

  test.each(["tools", "mixed"])(
    "enforces one response budget across %s",
    async (mode) => {
      const chunk = "x".repeat(64 * 1024)
      async function* events(): AsyncIterable<WindsurfStreamEvent> {
        for (let index = 0; index < 2; index++) {
          yield {
            data: "{}",
            collected: {
              toolCalls: [
                {
                  index,
                  id: `call_${index}`,
                  function: { name: "write", arguments: "" },
                },
              ],
            },
          }
          for (let i = 0; i < 257; i++) {
            yield {
              data: "{}",
              collected:
                mode === "mixed" && index === 0 ?
                  { content: chunk }
                : { toolCalls: [{ index, function: { arguments: chunk } }] },
            }
          }
        }
      }
      const outcome = await collectChatCompletion(events(), MODEL).then(
        () => "accepted",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      )
      expect(outcome).toBe("Windsurf response exceeds the maximum size")
    },
  )
  test("bounds empty tool calls as well as their byte budget", async () => {
    let closed = false
    async function* events(): AsyncIterable<WindsurfStreamEvent> {
      try {
        for (let index = 0; index <= 8192; index++)
          yield {
            data: "{}",
            collected: {
              toolCalls: [
                {
                  index,
                  id: `c${index}`,
                  function: { name: "t", arguments: "" },
                },
              ],
            },
          }
      } finally {
        closed = true
      }
    }
    await expect(collectChatCompletion(events(), MODEL)).rejects.toThrow(
      "maximum tool count",
    )
    expect(closed).toBe(true)
  })

  for (const stream of [false, true]) {
    test(`maps INCOMPLETE and PARTIAL stop reasons to length (stream=${stream})`, async () => {
      const originalFetch = globalThis.fetch
      globalThis.fetch = mockWindsurfResponse(
        Buffer.concat([
          contentFrame("half answer："),
          stopFrame(1),
          eosFrame(),
        ]),
      )
      try {
        const connection = adapterConnection("stop-length")
        const result = await createWindsurfChatCompletionsOnce(
          { connection, credential: connection.credentials[0]! },
          {
            model: MODEL,
            messages: [{ role: "user", content: "hi" }],
            stream,
          },
        )
        if (Symbol.asyncIterator in result) {
          const finishReasons: Array<string | null> = []
          const contents: Array<string> = []
          for await (const event of result) {
            if (!event.data || event.data === "[DONE]") continue
            const chunk = JSON.parse(event.data) as {
              choices?: Array<{
                finish_reason?: string | null
                delta?: { content?: string }
              }>
            }
            const choice = chunk.choices?.[0]
            if (choice?.finish_reason) finishReasons.push(choice.finish_reason)
            if (choice?.delta?.content) contents.push(choice.delta.content)
          }
          expect(contents.join("")).toBe("half answer：")
          expect(finishReasons).toEqual(["length"])
        } else {
          expect(result.choices[0]?.finish_reason).toBe("length")
          expect(result.choices[0]?.message.content).toBe("half answer：")
        }
      } finally {
        globalThis.fetch = originalFetch
        clearDevinUserJwtCacheForTest()
      }
    })

    test(`rejects a payload stream without a stop reason (stream=${stream})`, async () => {
      const originalFetch = globalThis.fetch
      globalThis.fetch = mockWindsurfResponse(
        Buffer.concat([contentFrame("half answer："), eosFrame()]),
      )
      try {
        const connection = adapterConnection("stop-missing")
        const credential = connection.credentials[0]!
        if (!stream) {
          await expect(
            createWindsurfChatCompletionsOnce(
              { connection, credential },
              {
                model: MODEL,
                messages: [{ role: "user", content: "hi" }],
                stream: false,
              },
            ),
          ).rejects.toThrow("without a stop reason")
        } else {
          const result = await createWindsurfChatCompletionsOnce(
            { connection, credential },
            {
              model: MODEL,
              messages: [{ role: "user", content: "hi" }],
              stream: true,
            },
          )
          if (!(Symbol.asyncIterator in result))
            throw new Error("expected a streaming response")
          const seen: Array<string> = []
          let failure: unknown
          try {
            for await (const event of result) {
              if (event.data) seen.push(event.data)
            }
          } catch (error) {
            failure = error
          }
          expect(failure).toBeInstanceOf(Error)
          expect((failure as Error).message).toContain("without a stop reason")
          expect(seen).not.toContain("[DONE]")
          const chunks = seen
            .filter((data) => data !== "[DONE]")
            .map(
              (data) =>
                JSON.parse(data) as {
                  choices?: Array<{
                    finish_reason?: string | null
                    delta?: { content?: string }
                  }>
                },
            )
          expect(
            chunks
              .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
              .join(""),
          ).toBe("half answer：")
          expect(
            chunks.some(
              (chunk) => chunk.choices?.[0]?.finish_reason === "stop",
            ),
          ).toBe(false)
        }
      } finally {
        globalThis.fetch = originalFetch
        clearDevinUserJwtCacheForTest()
      }
    })

    test(`rejects STOP_REASON_ERROR instead of completing (stream=${stream})`, async () => {
      const originalFetch = globalThis.fetch
      globalThis.fetch = mockWindsurfResponse(
        Buffer.concat([contentFrame("partial"), stopFrame(13), eosFrame()]),
      )
      try {
        const connection = adapterConnection("stop-error")
        const run = async () => {
          const result = await createWindsurfChatCompletionsOnce(
            { connection, credential: connection.credentials[0]! },
            {
              model: MODEL,
              messages: [{ role: "user", content: "hi" }],
              stream,
            },
          )
          if (Symbol.asyncIterator in result) {
            for await (const _event of result) {
              // drain until the error frame surfaces
            }
          }
          return result
        }
        await expect(run()).rejects.toThrow("STOP_REASON_ERROR")
      } finally {
        globalThis.fetch = originalFetch
        clearDevinUserJwtCacheForTest()
      }
    })

    test(`maps FUNCTION_CALL stop reason to tool_calls (stream=${stream})`, async () => {
      const originalFetch = globalThis.fetch
      globalThis.fetch = mockWindsurfResponse(
        Buffer.concat([toolFrame(), stopFrame(10), eosFrame()]),
      )
      try {
        const connection = adapterConnection("stop-tool")
        const result = await createWindsurfChatCompletionsOnce(
          { connection, credential: connection.credentials[0]! },
          {
            model: MODEL,
            messages: [{ role: "user", content: "hi" }],
            stream,
          },
        )
        if (Symbol.asyncIterator in result) {
          const finishReasons: Array<string | null> = []
          for await (const event of result) {
            if (!event.data || event.data === "[DONE]") continue
            const chunk = JSON.parse(event.data) as {
              choices?: Array<{ finish_reason?: string | null }>
            }
            const finish = chunk.choices?.[0]?.finish_reason
            if (finish) finishReasons.push(finish)
          }
          expect(finishReasons).toEqual(["tool_calls"])
        } else {
          expect(result.choices[0]?.finish_reason).toBe("tool_calls")
          expect(result.choices[0]?.message.tool_calls?.[0]?.id).toBe(
            "call_stop",
          )
        }
      } finally {
        globalThis.fetch = originalFetch
        clearDevinUserJwtCacheForTest()
      }
    })
  }
})
