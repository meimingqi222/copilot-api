import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { EventEmitter } from "node:events"
import http2 from "node:http2"
import { Hono } from "hono"

import { HTTPError, LocalPayloadUnsupportedError } from "~/lib/error"
import {
  __resetProviderConnectionsForTest,
  upsertProviderConnection,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { prepareRequestAdmission } from "~/lib/request-admission"
import { state } from "~/lib/state"
import { initializeProtocolAdapters } from "~/services/protocols"
import { dispatchRequest } from "~/services/dispatch/shared"
import { classifyUpstreamError } from "~/lib/provider-connections/availability"
import {
  geminiAppUserAgent,
  openGeminiAppTurn,
} from "~/services/gemini-app/transport"
import { discoverGeminiAppModels } from "~/services/providers/modules/gemini-app"
import { aggregateSseToResponse } from "~/services/protocols/sse-aggregate"
import { geminiAppQuotaWindows } from "~/lib/quota/fetchers/gemini-app"
import {
  clearGeminiAppHeads,
  planGeminiAppPrefix,
  putGeminiAppHead,
  takeGeminiAppHead,
} from "~/services/gemini-app/continuation"
import {
  buildGeminiAppTurn,
  decodeGeminiAppFrame,
  decodeGeminiAppUsage,
} from "~/services/gemini-app/wire"
import {
  buildGeminiAppDeltaPrompt,
  buildGeminiAppPrompt,
  GeminiAppToolSplitter,
} from "~/services/gemini-app/prompt"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import {
  clearGeminiAppBlobs,
  uploadGeminiAppImages,
} from "~/services/gemini-app/upload"
import { getOAuthStrategy } from "~/services/oauth/provider-strategies"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import {
  continuedGeminiAppFrames,
  geminiAppChatEvents,
  geminiAppDeltas,
} from "~/services/protocols/gemini-app-native"
import type { GeminiAppFrame } from "~/services/gemini-app/wire"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  clearGeminiAppHeads()
  clearGeminiAppBlobs()
})

const png = (bytes: string) =>
  `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`
const withImage = (text: string, url: string) => ({
  role: "user" as const,
  content: [
    { type: "text" as const, text },
    { type: "image_url" as const, image_url: { url } },
  ],
})

const field = (n: number, b: Buffer) =>
  Buffer.concat([Buffer.from([...varint(n * 8 + 2), ...varint(b.length)]), b])
const float = (n: number, v: number) => {
  const b = Buffer.alloc(4)
  b.writeFloatLE(v)
  return Buffer.concat([Buffer.from(varint(n * 8 + 5)), b])
}

const tools: NonNullable<ChatCompletionsPayload["tools"]> = [
  {
    type: "function",
    function: {
      name: "read_file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
]

async function collect<T>(items: AsyncIterable<T>): Promise<Array<T>> {
  const out: Array<T> = []
  for await (const item of items) out.push(item)
  return out
}

async function* from<T>(items: Array<T>): AsyncGenerator<T> {
  for (const item of items) yield item
}

describe("gemini-app wire", () => {
  test("a close without end or a partial gRPC frame cannot finish a turn", async () => {
    const stream = Object.assign(new EventEmitter(), {
      close() {},
      end(this: EventEmitter) {
        this.emit("response", { ":status": 200 })
      },
    })
    const client = Object.assign(new EventEmitter(), {
      request: () => stream,
      close() {},
    })
    const connect = spyOn(http2, "connect").mockReturnValue(
      client as unknown as http2.ClientHttp2Session,
    )
    try {
      const read = () =>
        collect(openGeminiAppTurn({ token: "fake", body: Buffer.alloc(0) }))
      const closed = read()
      stream.emit("close")
      await expect(closed).rejects.toMatchObject({ response: { status: 502 } })
      stream.removeAllListeners()
      const truncated = read()
      stream.emit("data", Buffer.from([0, 0, 0, 0, 2, 1]))
      stream.emit("end")
      await expect(truncated).rejects.toMatchObject({
        response: { status: 502 },
      })
      stream.removeAllListeners()
      const limited = read()
      stream.emit("trailers", { "grpc-status": "8" })
      stream.emit("end")
      await expect(limited).rejects.toMatchObject({
        response: { status: 429 },
        message: "Gemini App rate limit",
      })
      stream.removeAllListeners()
      const clean = read()
      stream.emit("end")
      stream.emit("close")
      expect(await clean).toEqual([])
    } finally {
      connect.mockRestore()
    }
  })

  test("a turn matches gemini-app2api's encoder byte for byte", () => {
    // Produced by gemini-app2api v1.14.1's native-wire for the same inputs.
    const expected =
      "AAAAANMIAcI+zQEKSQoCCAESBAoCZW4aDgoMMS4xMzUuMS4xMjkxIBU6AmVuKAG6ASQxMTExMTExMS0yMjIyLTMzMzMtNDQ0NC01NTU1NTU1NTU1NTXKPnwKegoaChhSZXBseSB3aXRoIGV4YWN0bHk6IHBvbmcoAWpJCgIIARIECgJlbhoOCgwxLjEzNS4xLjEyOTEgFToCZW4oAboBJDExMTExMTExLTIyMjItMzMzMy00NDQ0LTU1NTU1NTU1NTU1NXgB+AEBuAMAwAMA+AIDgAMC4j4AAAAAAB8IAfo+GgoYUmVwbHkgd2l0aCBleGFjdGx5OiBwb25nAAAAAAcIAfo+AhIA"
    expect(
      buildGeminiAppTurn(
        "Reply with exactly: pong",
        3,
        "11111111-2222-3333-4444-555555555555",
      ).toString("base64"),
    ).toBe(expected)
  })

  test("decodes the reply text, completion and downgrade reason", () => {
    const field = (n: number, b: Buffer) =>
      Buffer.concat([
        Buffer.from([...varint(n * 8 + 2), ...varint(b.length)]),
        b,
      ])
    const reply = field(
      1,
      Buffer.concat([
        field(1, Buffer.from("r1")),
        field(2, field(1, Buffer.from("héllo"))),
      ]),
    )
    const frame = field(
      1003,
      field(
        1,
        Buffer.concat([
          reply,
          field(30, Buffer.from("Gemini Neon")),
          Buffer.from([
            ...varint(11 << 3),
            0,
            ...varint(41 << 3),
            3,
            ...varint(42 << 3),
            4,
          ]),
          Buffer.from([...varint(9 << 3), 1, ...varint(31 << 3), 2]),
        ]),
      ),
    )
    expect(decodeGeminiAppFrame(frame)).toEqual({
      text: "héllo",
      responseId: "r1",
      attribution: "Gemini Neon",
      resolvedModeCategory: 3,
      thinkingLevel: 4,
      fallback: 0,
      completed: true,
      downgradeReason: 2,
    })
  })
})

function varint(value: number): Array<number> {
  const out: Array<number> = []
  do {
    out.push((value & 127) | (value > 127 ? 128 : 0))
    value >>>= 7
  } while (value)
  return out
}

describe("gemini-app continuation wire", () => {
  test("a continued turn carries the handle as InitialRequest field 6", () => {
    const handle = field(1, Buffer.from("c_abc"))
    const plain = buildGeminiAppTurn("hi", 1, "id")
    const continued = buildGeminiAppTurn("hi", 1, "id", handle)
    // The handle adds exactly its own field to the first frame.
    expect(continued.length - plain.length).toBe(field(6, handle).length)
    expect(continued.includes(field(6, handle))).toBe(true)
  })

  test("images ride in the query as gemini-app2api attaches them", () => {
    // gemini-app2api v1.14.1 buildClientGenerate's query (field 1) for "Look"
    // with blobs blob-a (PNG) and blob-b (JPEG).
    const expected = Buffer.from(
      "ClcKBExvb2saJgoXCgZibG9iLWEQARoJaW1hZ2UvcG5nIAESC2ltYWdlLTEucG5nGicKGAoGYmxvYi1iEAEaCmltYWdlL2pwZWcgARILaW1hZ2UtMi5qcGc=",
      "base64",
    )
    const turn = buildGeminiAppTurn("Look", 3, "id", undefined, [
      { blobId: "blob-a", mimeType: "image/png", name: "image-1.png" },
      { blobId: "blob-b", mimeType: "image/jpeg", name: "image-2.jpg" },
    ])
    expect(turn.includes(expected)).toBe(true)
  })

  test("reads the 1014 handle and the reply's conversation id", () => {
    const ids = Buffer.concat([
      field(1, Buffer.from("c_abc")),
      field(2, Buffer.from("tok")),
    ])
    expect(decodeGeminiAppFrame(field(1014, field(1, ids)))).toEqual({
      completed: false,
      handle: { conversationId: "c_abc", bytes: ids },
    })
    const reply = Buffer.concat([
      field(1, field(2, field(1, Buffer.from("x")))),
      field(2, field(1, Buffer.from("c_abc"))),
    ])
    expect(decodeGeminiAppFrame(field(1003, field(1, reply)))).toMatchObject({
      text: "x",
      conversationId: "c_abc",
    })
  })

  test("GetUsageInfo rows map to the 5-hour and weekly windows", () => {
    const row = (title: string, used: number, seconds: number) =>
      field(
        2,
        Buffer.concat([
          field(1, Buffer.from([8, ...varint(seconds)])),
          float(2, used),
          field(3, Buffer.from(title)),
        ]),
      )
    const rows = decodeGeminiAppUsage(
      field(
        3,
        Buffer.concat([
          Buffer.from([8, 1]),
          row("Current usage", 0.75, 1_800_000_000),
          row("Weekly limit", 0.125, 1_800_100_000),
        ]),
      ),
    )
    expect(geminiAppQuotaWindows(rows)).toEqual([
      {
        id: "five-hour",
        used: 0.75,
        unit: "percent",
        resetsAtMs: 1_800_000_000_000,
      },
      {
        id: "weekly",
        used: 0.125,
        unit: "percent",
        resetsAtMs: 1_800_100_000_000,
      },
    ])
  })
})

describe("gemini-app prefix reuse", () => {
  const call = {
    id: "call_1",
    type: "function" as const,
    function: { name: "read_file", arguments: '{"path":"a.txt","n":1}' },
  }
  const turn1: ChatCompletionsPayload = {
    model: "gemini-neon",
    tools,
    messages: [
      { role: "system", content: "Be terse." },
      { role: "user", content: "Read a.txt" },
    ],
  }
  const handle = { conversationId: "c_1", bytes: Buffer.from("h1") }

  test("storage opt-out and owner quotas apply separately from session isolation", () => {
    expect(planGeminiAppPrefix("c", { ...turn1, store: false })).toBeUndefined()
    expect(
      planGeminiAppPrefix("c", turn1, { disableContinuation: true }),
    ).toBeUndefined()
    const seed = (owner: string, session: string) => {
      const plan = planGeminiAppPrefix("c", turn1, {
        transcriptScopeId: owner,
        conversationScopeId: session,
      })!
      const reply = { content: "ok", calls: [] }
      const key = plan.nextKey(reply)
      putGeminiAppHead(key, handle, undefined, plan.nextTrail(reply))
      return key
    }
    const other = seed("other", "1")
    const keys = Array.from({ length: 9 }, (_, i) => seed("owner", String(i)))
    expect(takeGeminiAppHead(keys[0]!)).toBeUndefined()
    expect(takeGeminiAppHead(other)).toBeDefined()
    for (const key of keys.slice(1))
      expect(takeGeminiAppHead(key)).toBeDefined()
  })

  test("the next request finds the handle the reply was stored under", () => {
    const first = planGeminiAppPrefix("conn", turn1)!
    expect(first.key).toBeUndefined() // nothing to continue yet
    putGeminiAppHead(
      first.nextKey({
        content: "",
        calls: [
          {
            id: "call_1",
            name: "read_file",
            arguments: '{"path":"a.txt","n":1}',
          },
        ],
      }),
      handle,
    )
    // The client echoes the call with its keys in another order.
    const turn2: ChatCompletionsPayload = {
      ...turn1,
      messages: [
        ...turn1.messages,
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              ...call,
              function: {
                ...call.function,
                arguments: '{"n":1,"path":"a.txt"}',
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "hello" },
      ],
    }
    const second = planGeminiAppPrefix("conn", turn2)!
    expect(second.from).toBe(3)
    expect(takeGeminiAppHead(second.key!)).toMatchObject(handle)
    // Taken heads are gone: a retry of the same turn replays in full.
    expect(takeGeminiAppHead(second.key!)).toBeUndefined()
    const delta = buildGeminiAppDeltaPrompt(turn2, second.from)
    expect(
      delta.startsWith(
        '[Caller tool result]\n{"tool_call_id":"call_1","name":"read_file"',
      ),
    ).toBe(true)
    expect(delta).not.toContain("Be terse.")
    expect(delta).toContain("[Tool Protocol Reminder]")
  })

  test("reordered parallel calls reuse the head and keep their original result indexes", async () => {
    // Like Maka's captured turn: four calls, two per tool, and results in
    // the same order as the replayed assistant array, not the provider order.
    const batch = [
      ["read_file", "a"],
      ["grep", "b"],
      ["read_file", "c"],
      ["grep", "d"],
    ]
    const first: ChatCompletionsPayload = {
      ...turn1,
      tools: [
        ...tools,
        {
          type: "function",
          function: { name: "grep", parameters: { type: "object" } },
        },
      ],
    }
    const raw = batch
      .map(
        ([name, path]) =>
          `\x60\x60\x60tool_call\n${JSON.stringify({ name, arguments: { path } })}\n\x60\x60\x60\n`,
      )
      .join("\n")
    const seed = planGeminiAppPrefix("conn", first)!
    const events = await collect(
      geminiAppChatEvents(from([raw]), first, {
        onReply: (reply) =>
          putGeminiAppHead(
            seed.nextKey(reply),
            handle,
            undefined,
            seed.nextTrail(reply),
          ),
      }),
    )
    const emitted = events.flatMap(({ data }) =>
      data === "[DONE]" ?
        []
      : ((JSON.parse(String(data)).choices[0].delta.tool_calls ?? []) as Array<
          typeof call
        >),
    )
    expect(emitted).toHaveLength(4)
    const reordered = [emitted[1]!, emitted[0]!, emitted[3]!, emitted[2]!]
    const next = (calls: Array<typeof call>): ChatCompletionsPayload => ({
      ...first,
      messages: [
        ...first.messages,
        { role: "assistant", content: null, tool_calls: calls },
        ...calls.map((c) => ({
          role: "tool" as const,
          tool_call_id: c.id,
          content: `result for ${c.function.arguments}`,
        })),
      ],
    })
    for (const changed of [
      reordered.slice(1),
      [{ ...reordered[0]!, id: "call_other" }, ...reordered.slice(1)],
      [
        {
          ...reordered[0]!,
          function: { name: "grep", arguments: '{"path":"changed"}' },
        },
        ...reordered.slice(1),
      ],
      [reordered[1]!, ...reordered.slice(1)],
    ]) {
      expect(
        takeGeminiAppHead(planGeminiAppPrefix("conn", next(changed))!.key!),
      ).toBeUndefined()
    }
    const replay = next(reordered)
    const plan = planGeminiAppPrefix("conn", replay)!
    const head = takeGeminiAppHead(plan.key!)
    expect(head).toMatchObject(handle)
    const delta = buildGeminiAppDeltaPrompt(
      replay,
      plan.from,
      [],
      head?.trail?.reply?.calls?.map((c) => c.id),
    )
    const results = delta
      .split("\n")
      .filter((line) => line.startsWith('{"tool_call_id":'))
      .map((line) => JSON.parse(line))
    expect(
      results.map(({ tool_call_id, call_index }) => [tool_call_id, call_index]),
    ).toEqual([
      [emitted[1]!.id, 1],
      [emitted[0]!.id, 0],
      [emitted[3]!.id, 3],
      [emitted[2]!.id, 2],
    ])
    expect(takeGeminiAppHead(plan.key!)).toBeUndefined()
  })

  test("another connection, model or edited history misses", () => {
    const first = planGeminiAppPrefix("conn", turn1)!
    putGeminiAppHead(first.nextKey({ content: "Done.", calls: [] }), handle)
    const next = (payload: ChatCompletionsPayload, connection = "conn") =>
      planGeminiAppPrefix(connection, {
        ...payload,
        messages: [
          ...payload.messages,
          { role: "assistant", content: "Done." },
          { role: "user", content: "Thanks" },
        ],
      })!.key!
    expect(takeGeminiAppHead(next(turn1, "other"))).toBeUndefined()
    expect(
      takeGeminiAppHead(next({ ...turn1, model: "gemini-hydrogen" })),
    ).toBeUndefined()
    expect(
      takeGeminiAppHead(
        next({ ...turn1, messages: [{ role: "user", content: "Read b.txt" }] }),
      ),
    ).toBeUndefined()
    expect(takeGeminiAppHead(next(turn1))).toMatchObject(handle)
  })

  test("parallel calls still continue when the client drops the blank lines between fences", () => {
    // Our reply text keeps the blank lines between tool_call fences; ai-sdk
    // echoes only the text before the first call.
    const first = planGeminiAppPrefix("conn", turn1)!
    putGeminiAppHead(
      first.nextKey({
        content: "Checking both.\n\n\n\n",
        calls: [
          { id: "call_a", name: "read_file", arguments: '{"path":"a"}' },
          { id: "call_b", name: "read_file", arguments: '{"path":"b"}' },
        ],
      }),
      handle,
    )
    const echoed = (id: string, path: string) => ({
      id,
      type: "function" as const,
      function: { name: "read_file", arguments: `{"path":"${path}"}` },
    })
    const next = planGeminiAppPrefix("conn", {
      ...turn1,
      messages: [
        ...turn1.messages,
        {
          role: "assistant",
          content: "Checking both.\n\n",
          tool_calls: [echoed("call_a", "a"), echoed("call_b", "b")],
        },
        { role: "tool", tool_call_id: "call_a", content: "A" },
        { role: "tool", tool_call_id: "call_b", content: "B" },
      ],
    })!
    expect(takeGeminiAppHead(next.key!)).toMatchObject(handle)
  })

  test("images continue the conversation; only new ones are sent, a swapped one misses", () => {
    const turn: ChatCompletionsPayload = {
      model: "gemini-neon",
      messages: [withImage("What is this?", png("cat"))],
    }
    putGeminiAppHead(
      planGeminiAppPrefix("conn", turn)!.nextKey({
        content: "A cat.",
        calls: [],
      }),
      handle,
    )
    const next = (first: string): ChatCompletionsPayload => ({
      ...turn,
      messages: [
        withImage("What is this?", png(first)),
        { role: "assistant", content: "A cat." },
        withImage("And this?", png("dog")),
      ],
    })
    // Same text, different picture: must not continue the cat conversation.
    expect(
      takeGeminiAppHead(planGeminiAppPrefix("conn", next("cow"))!.key!),
    ).toBeUndefined()
    const plan = planGeminiAppPrefix("conn", next("cat"))!
    expect(takeGeminiAppHead(plan.key!)).toMatchObject(handle)
    const images: Parameters<typeof buildGeminiAppDeltaPrompt>[2] = []
    const delta = buildGeminiAppDeltaPrompt(next("cat"), plan.from, images)
    expect(delta).toContain("[Attached user image 2: image-2.png]")
    expect(images.map((i) => [i.name, i.data.toString()])).toEqual([
      ["image-2.png", "dog"],
    ])
  })

  test("a miss names where the client's history left the stored one", () => {
    expect(
      planGeminiAppPrefix("conn", {
        ...turn1,
        messages: [
          ...turn1.messages,
          { role: "assistant", content: "Hi" },
          { role: "user", content: "Go" },
        ],
      })!.explainMiss(),
    ).toBe(
      "no stored conversation shares its start (new conversation, or state lost on restart)",
    )
    const reply = { content: "Reading.\n\nDone.", calls: [] }
    const first = planGeminiAppPrefix("conn", turn1)!
    putGeminiAppHead(
      first.nextKey(reply),
      handle,
      undefined,
      first.nextTrail(reply),
    )
    const next = (
      content: string,
      payload: ChatCompletionsPayload = turn1,
    ): string =>
      planGeminiAppPrefix("conn", {
        ...payload,
        messages: [
          ...payload.messages,
          { role: "assistant", content },
          { role: "user", content: "Thanks" },
        ],
      })!.explainMiss()
    // Our reply comes back altered: where, without quoting either text.
    expect(next("Reading.\nDone.")).toBe(
      "2 of 3 stored messages match; message 3 (assistant) differs in content (char 9 of 15 vs 14, whitespace only)",
    )
    expect(next("Reading. Later.")).toBe(
      "2 of 3 stored messages match; message 3 (assistant) differs in content (char 8 of 15 vs 15)",
    )
    expect(next(reply.content, { ...turn1, tools: [] })).toBe(
      "3 of 3 stored messages match, but the model or tools changed",
    )
    expect(
      planGeminiAppPrefix("conn", {
        ...turn1,
        messages: [
          turn1.messages[0]!,
          { role: "assistant", content: "x" },
          { role: "user", content: "y" },
        ],
      })!.explainMiss(),
    ).toBe(
      "1 of 3 stored messages match; message 2 (assistant) differs in role, content",
    )
  })

  test("a miss on our reply's tool calls says how the client changed them", () => {
    const call = (id: string, path: string) => ({
      id,
      name: "read_file",
      arguments: `{"path":"${path}"}`,
    })
    const reply = { content: "", calls: [call("a", "1"), call("b", "2")] }
    const first = planGeminiAppPrefix("conn", turn1)!
    putGeminiAppHead(
      first.nextKey(reply),
      handle,
      undefined,
      first.nextTrail(reply),
    )
    const echo = (calls: Array<ReturnType<typeof call>>) =>
      planGeminiAppPrefix("conn", {
        ...turn1,
        messages: [
          ...turn1.messages,
          {
            role: "assistant",
            content: null,
            tool_calls: calls.map((c) => ({
              id: c.id,
              type: "function" as const,
              function: { name: c.name, arguments: c.arguments },
            })),
          },
          ...calls.map((c) => ({
            role: "tool" as const,
            tool_call_id: c.id,
            content: "ok",
          })),
        ],
      })!.explainMiss()
    const head =
      "2 of 3 stored messages match; message 3 (assistant) differs in"
    expect(echo([call("b", "2"), call("a", "1")])).toBe(
      `${head} calls, ids (calls: ours 2, theirs 2, 0 dropped, 0 added, 0 changed, reordered)`,
    )
    expect(echo([call("a", "1")])).toBe(
      `${head} calls, ids (calls: ours 2, theirs 1, 1 dropped, 0 added, 0 changed)`,
    )
    expect(echo([call("a", "1"), call("b", "3")])).toBe(
      `${head} calls (calls: ours 2, theirs 2, 0 dropped, 0 added, 1 changed)`,
    )
  })

  test("a request ending in an assistant message neither continues nor seeds", () => {
    expect(
      planGeminiAppPrefix("conn", {
        ...turn1,
        messages: [...turn1.messages, { role: "assistant", content: "Sure" }],
      }),
    ).toBeUndefined()
  })
})

describe("gemini-app prompt", () => {
  test("replays the conversation and links tool results to their call", () => {
    const prompt = buildGeminiAppPrompt({
      model: "gemini-neon",
      tools,
      messages: [
        { role: "system", content: "Be terse." },
        { role: "user", content: "Read a.txt" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"a.txt"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "hello" },
      ],
    })
    expect(prompt.startsWith("[System Instructions]\nBe terse.")).toBe(true)
    expect(prompt).toContain(
      '[Caller tool result]\n{"tool_call_id":"call_1","name":"read_file","content":"hello"}',
    )
    expect(prompt).toContain('"arguments":{"path":"a.txt"}')
    expect(prompt.endsWith("never emit [Caller tool result] yourself.")).toBe(
      true,
    )
  })

  test("names each image where it appeared and refuses formats it cannot take", () => {
    const images: Parameters<typeof buildGeminiAppPrompt>[1] = []
    const prompt = buildGeminiAppPrompt(
      {
        model: "gemini-neon",
        messages: [
          withImage("What is this?", png("one")),
          { role: "assistant", content: "A cat." },
          withImage("And this?", "data:image/jpg;base64,dHdv"),
        ],
      },
      images,
    )
    expect(prompt).toContain(
      "What is this?\n[Attached user image 1: image-1.png]",
    )
    expect(prompt).toContain("And this?\n[Attached user image 2: image-2.jpg]")
    expect(images.map((i) => [i.name, i.mimeType, i.data.toString()])).toEqual([
      ["image-1.png", "image/png", "one"],
      ["image-2.jpg", "image/jpeg", "two"],
    ])
    expect(() =>
      buildGeminiAppPrompt({
        model: "gemini-neon",
        messages: [withImage("bmp", "data:image/bmp;base64,Qk0=")],
      }),
    ).toThrow(LocalPayloadUnsupportedError)
    // A JPEG labelled PNG is uploaded as the JPEG it is.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString(
      "base64",
    )
    const labelled: Parameters<typeof buildGeminiAppPrompt>[1] = []
    buildGeminiAppPrompt(
      {
        model: "gemini-neon",
        messages: [withImage("x", `data:image/png;base64,${jpeg}`)],
      },
      labelled,
    )
    expect([labelled[0]!.mimeType, labelled[0]!.name]).toEqual([
      "image/jpeg",
      "image-1.jpg",
    ])
  })
})

describe("gemini-app image upload", () => {
  test("uploads through the resumable protocol once per image and account", async () => {
    const calls: Array<{ url: string; method: string; body: string }> = []
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? Buffer.from(init.body as Buffer).toString() : "",
      })
      if (init?.method === "POST") {
        return new Response(null, {
          headers: {
            "x-goog-upload-status": "active",
            "x-goog-upload-url":
              "https://push.clients6.google.com/upload/?upload_id=u1",
          },
        })
      }
      return new Response(`blob-${calls.length}`, {
        headers: { "x-goog-upload-status": "final" },
      })
    }) as typeof globalThis.fetch
    const image = {
      name: "image-3.png",
      mimeType: "image/png",
      data: Buffer.from("px"),
      digest: "d1",
    }
    const options = { connectionId: "conn", token: "t", fetch }
    expect(await uploadGeminiAppImages([image], options)).toEqual([
      { blobId: "blob-2", mimeType: "image/png", name: "image-3.png" },
    ])
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ["POST", "https://push.clients6.google.com/upload/", ""],
      ["PUT", "https://push.clients6.google.com/upload/?upload_id=u1", "px"],
    ])
    // Resent with the next turn: the blob id is reused, nothing is uploaded.
    await uploadGeminiAppImages([{ ...image, name: "image-1.png" }], options)
    expect(calls).toHaveLength(2)
    // Another account cannot use that blob.
    await uploadGeminiAppImages([image], { ...options, connectionId: "other" })
    expect(calls).toHaveLength(4)
  })

  test("an upload URL off Google's host is refused before the image is sent", async () => {
    const fetch = (async () =>
      new Response(null, {
        headers: {
          "x-goog-upload-status": "active",
          "x-goog-upload-url": "https://evil.example/upload/",
        },
      })) as unknown as typeof globalThis.fetch
    const image = {
      name: "image-1.png",
      mimeType: "image/png",
      data: Buffer.from("px"),
      digest: "d",
    }
    await expect(
      uploadGeminiAppImages([image], { connectionId: "c", token: "t", fetch }),
    ).rejects.toBeInstanceOf(HTTPError)
  })
})

describe("gemini-app GIF and PDF input", () => {
  const pdf = (body: string) =>
    `data:application/pdf;base64,${Buffer.from(body).toString("base64")}`
  const withFile = (text: string, file_data: string) => ({
    role: "user" as const,
    content: [
      { type: "text" as const, text },
      { type: "file" as const, file: { file_data, filename: "x.pdf" } },
    ],
  })

  test("a PDF shares the image numbering and is attached as a document", () => {
    const gif = `data:image/gif;base64,${Buffer.from("GIF89a\x01\x00").toString("base64")}`
    const files: Parameters<typeof buildGeminiAppPrompt>[1] = []
    const prompt = buildGeminiAppPrompt(
      {
        model: "gemini-neon",
        messages: [
          withImage("Look", gif),
          withFile("Read", pdf("%PDF-1.7\nbody\n%%EOF")),
        ],
      },
      files,
    )
    expect(prompt).toContain("Look\n[Attached user image 1: image-1.gif]")
    expect(prompt).toContain("Read\n[Attached user document 2: document-2.pdf]")
    expect(files.map((f) => [f.name, f.mimeType])).toEqual([
      ["image-1.gif", "image/gif"],
      ["document-2.pdf", "application/pdf"],
    ])
    const body = buildGeminiAppTurn("x", 3, "id", undefined, [
      { blobId: "b1", mimeType: "image/gif", name: "image-1.gif" },
      { blobId: "b2", mimeType: "application/pdf", name: "document-2.pdf" },
    ])
    const blob = (type: number, mime: string) =>
      Buffer.concat([
        Buffer.from([0x10, type, 0x1a, mime.length]),
        Buffer.from(mime),
      ])
    // Blob.FileType: IMAGE 1, PDF 11.
    expect(body.includes(blob(1, "image/gif"))).toBe(true)
    expect(body.includes(blob(11, "application/pdf"))).toBe(true)
  })

  test("refuses files that are not a whole PDF", () => {
    for (const data of [
      pdf("%PDF-1.7\ncut off"),
      `data:text/plain;base64,${Buffer.from("hi").toString("base64")}`,
    ]) {
      expect(() =>
        buildGeminiAppPrompt({
          model: "gemini-neon",
          messages: [withFile("Read", data)],
        }),
      ).toThrow(LocalPayloadUnsupportedError)
    }
  })
})

describe("gemini-app tool splitter", () => {
  test("strips grounding span markers from prose, even split across chunks", () => {
    const run = (chunks: Array<string>, options?: { stripSpans: boolean }) => {
      const splitter = new GeminiAppToolSplitter(tools, options)
      const out = chunks.flatMap((chunk) => splitter.feed(chunk))
      out.push(...splitter.flush())
      return out.map((f) => (f.kind === "text" ? f.text : "")).join("")
    }
    const chunks = [
      "Paris[span_0](sta",
      "rt_span) is the capital[span_",
      "12](end_span).\n```\n[span_1](start_span)\n```\nSee [span_2] and [x](y)",
    ]
    expect(run(chunks)).toBe(
      "Paris is the capital.\n```\n[span_1](start_span)\n```\nSee [span_2] and [x](y)",
    )
    // Structured output is returned exactly as written.
    expect(run(chunks, { stripSpans: false })).toBe(chunks.join(""))
    // A marker cut off by the end of the reply is ordinary text.
    expect(run(["Done [span_3](end_"])).toBe("Done [span_3](end_")
  })

  test("lifts a fence split across chunks and keeps the text around it", () => {
    const splitter = new GeminiAppToolSplitter(tools)
    const out = [
      "Reading it.\n``",
      "`tool_",
      'call\n{"name":"read_file","arguments":{"path":"a.txt"}}\n``',
      "`\n",
    ].flatMap((chunk) => splitter.feed(chunk))
    out.push(...splitter.flush())
    expect(out.map((f) => f.kind)).toEqual(["text", "call"])
    expect(out[0]).toEqual({ kind: "text", text: "Reading it.\n" })
    expect(out[1]).toMatchObject({
      call: { name: "read_file", arguments: '{"path":"a.txt"}' },
    })
  })

  test("a tool_call fence quoted inside another code block stays text", () => {
    const splitter = new GeminiAppToolSplitter(tools)
    const text =
      '```markdown\n```tool_call\n{"name":"read_file","arguments":{}}\n```\n'
    const out = [...splitter.feed(text), ...splitter.flush()]
    expect(out.every((f) => f.kind === "text")).toBe(true)
    expect(out.map((f) => (f.kind === "text" ? f.text : "")).join("")).toBe(
      text,
    )
  })

  test("a fence cut off before its closing line still yields the call", () => {
    const splitter = new GeminiAppToolSplitter(tools)
    splitter.feed('```tool_call\n{"name":"read_file","arguments":{"path":"b"}}')
    expect(splitter.flush()).toMatchObject([
      { kind: "call", call: { arguments: '{"path":"b"}' } },
    ])
  })

  test("an undeclared tool is a 502, not text", () => {
    const splitter = new GeminiAppToolSplitter(tools)
    expect(() =>
      splitter.feed('```tool_call\n{"name":"rm","arguments":{}}\n```\n'),
    ).toThrow(HTTPError)
  })
})

describe("gemini-app continued turn", () => {
  const run = async (delta: Array<GeminiAppFrame>) => {
    let fellBack = false
    const frames = await collect(
      continuedGeminiAppFrames({
        open: (body) =>
          (async function* () {
            yield* from(
              (await body()).toString() === "delta" ?
                delta
              : [{ text: "full", completed: true }],
            )
          })(),
        delta: async () => Buffer.from("delta"),
        full: async () => Buffer.from("full"),
        conversationId: "c_1",
        onFallback: () => {
          fellBack = true
        },
      }),
    )
    return { fellBack, texts: frames.map((f) => f.text).filter(Boolean) }
  }
  const confirmed: GeminiAppFrame = {
    completed: false,
    handle: { conversationId: "c_1", bytes: Buffer.from("h") },
  }

  test("a reply that follows the conversation's confirmation is kept", async () => {
    expect(await run([confirmed, { text: "Hi", completed: true }])).toEqual({
      fellBack: false,
      texts: ["Hi"],
    })
  })

  test("a downgrade before conversation confirmation never resends history", async () => {
    for (const completed of [false, true]) {
      await expect(
        run([{ completed, downgradeReason: 8 }]),
      ).rejects.toMatchObject({ response: { status: 429 } })
    }
  })

  test("an EOF without a reply does not trigger a full replay", async () => {
    expect(await run([])).toEqual({ fellBack: false, texts: [] })
  })

  test("a reply the App never tied to the conversation replays the history", async () => {
    // Without the confirmation the reply may lack every earlier turn.
    expect(await run([{ text: "Hi", completed: true }])).toEqual({
      fellBack: true,
      texts: ["full"],
    })
    expect(await run([{ completed: true }])).toEqual({
      fellBack: true,
      texts: ["full"],
    })
    expect(
      await run([
        { ...confirmed, conversationId: "c_other" },
        { text: "Hi", completed: true },
      ]),
    ).toEqual({ fellBack: true, texts: ["full"] })
  })
})

describe("gemini-app reply stream", () => {
  const payload: ChatCompletionsPayload = {
    model: "gemini-neon",
    tools,
    messages: [{ role: "user", content: "hi" }],
  }

  test("cumulative snapshots become deltas ending in tool_calls", async () => {
    const frames = from([
      { completed: false },
      { text: "Sure.\n", completed: false },
      { text: 'Sure.\n```tool_call\n{"name":"read_file",', completed: false },
      {
        text: 'Sure.\n```tool_call\n{"name":"read_file","arguments":{"path":"x"}}\n```',
        completed: true,
      },
      {
        text: 'Sure.\n```tool_call\n{"name":"read_file","arguments":{"path":"x"}}\n```',
        completed: true,
      },
    ])
    const events = await collect(
      geminiAppChatEvents(geminiAppDeltas(frames), payload),
    )
    expect(events.at(-1)).toEqual({ data: "[DONE]" })
    const chunks = events
      .slice(0, -1)
      .map((e) => JSON.parse(e.data!).choices[0])
    expect(chunks[0].delta).toEqual({ role: "assistant", content: "Sure.\n" })
    expect(chunks[1].delta.tool_calls[0]).toMatchObject({
      index: 0,
      function: { name: "read_file", arguments: '{"path":"x"}' },
    })
    expect(chunks.at(-1).finish_reason).toBe("tool_calls")
  })

  test("partial replies never finish or seed continuation, including non-streaming", async () => {
    let saved = false
    const events = () =>
      geminiAppChatEvents(
        geminiAppDeltas(from([{ text: "partial\n", completed: false }])),
        payload,
        {
          onReply: () => {
            saved = true
          },
        },
      )
    const stream = events()
    expect((await stream.next()).value?.data).toContain("partial")
    await expect(stream.next()).rejects.toMatchObject({
      response: { status: 502 },
    })
    await expect(
      aggregateSseToResponse(events(), payload.model),
    ).rejects.toMatchObject({ response: { status: 502 } })
    expect(saved).toBe(false)
  })

  test("a changed snapshot cannot inherit completion or another reply's identity", async () => {
    const start = {
      text: "abc",
      completed: true,
      responseId: "r",
      conversationId: "c",
    }
    for (const next of [
      { text: "xyz" },
      { text: "ab" },
      { text: "abcdef", completed: false },
      { responseId: "other" },
      { conversationId: "other" },
    ]) {
      await expect(
        collect(geminiAppDeltas(from([start, { ...start, ...next }]))),
      ).rejects.toMatchObject({ response: { status: 502 } })
    }
    expect(
      await collect(
        geminiAppDeltas(
          from([
            start,
            { ...start, text: "abcdef", completed: false },
            { completed: true },
          ]),
        ),
      ),
    ).toEqual(["abc", "def"])
  })

  test("rejects positive downgrade evidence, not absent or tentative setup metadata", async () => {
    const reply = {
      text: "ok",
      completed: true,
      resolvedModeCategory: 3,
      attribution: "Gemini Neon",
    }
    for (const evidence of [
      { resolvedModeCategory: 8 },
      { fallback: 1 },
      { thinkingLevel: 5 },
      { downgradeReason: 9 },
      { attribution: "Gemini Carbon" },
    ]) {
      await expect(
        geminiAppDeltas(from([{ ...reply, ...evidence }]), 3).next(),
      ).rejects.toMatchObject({ response: { status: 502 } })
      await expect(
        collect(geminiAppDeltas(from([reply, { ...reply, ...evidence }]), 3)),
      ).rejects.toMatchObject({ response: { status: 502 } })
    }
    expect(
      await collect(
        geminiAppDeltas(
          from([
            { completed: false, resolvedModeCategory: 0, attribution: "setup" },
            reply,
          ]),
          3,
        ),
      ),
    ).toEqual(["ok"])
    expect(
      await collect(
        geminiAppDeltas(from([{ text: "ok", completed: true }]), 3),
      ),
    ).toEqual(["ok"])
  })

  test("completion may arrive alone but cannot hide a late failure or empty reply", async () => {
    const frames = [
      { text: "ok", completed: false },
      { completed: true },
      { completed: false },
    ]
    expect(await collect(geminiAppDeltas(from(frames)))).toEqual(["ok"])
    const failure = new Error("bad trailer")
    async function* broken() {
      yield* frames
      throw failure
    }
    await expect(collect(geminiAppDeltas(broken()))).rejects.toBe(failure)
    for (const text of [undefined, "  \n"]) {
      await expect(
        collect(geminiAppDeltas(from([{ text, completed: true }]))),
      ).rejects.toMatchObject({ response: { status: 502 } })
    }
  })

  test("downgrade 8 is transient; only 2, 3 and 6 exhaust quota", async () => {
    for (const downgradeReason of [2, 3, 6, 8]) {
      const error = await collect(
        geminiAppDeltas(from([{ completed: false, downgradeReason }])),
      ).catch((e: unknown) => e)
      if (!(error instanceof HTTPError)) throw new Error("expected HTTPError")
      const status = error.response.status
      expect(status).toBe(429)
      expect(JSON.parse(error.responseBody!).error.downgradeReason).toBe(
        downgradeReason,
      )
      expect(
        classifyUpstreamError({ status, body: error.responseBody }).kind,
      ).toBe(downgradeReason === 8 ? "rate_limited" : "quota_exhausted")
    }
  })
})

test("Chat admission prefers a live continuation only for its caller, session and eligible account", async () => {
  const model = "gemini-neon"
  const account = (id: string): ProviderConnection => ({
    id,
    name: id,
    baseUrl: "https://example.invalid",
    protocol: "gemini-app-native",
    enabled: true,
    priority: 10,
    weight: 1,
    createdAt: 1,
    credentials: [
      {
        id,
        authMode: "bearer",
        value: "fake",
        enabled: true,
        status: "ready",
        createdAt: 1,
        context: { oauthAccountId: id },
      },
    ],
    models: [
      {
        publicId: model,
        upstreamId: model,
        enabled: true,
        endpoints: ["chat"],
      },
    ],
  })
  const a = account("a"),
    b = account("b")
  const handle = field(1, Buffer.from("c_1"))
  const reply = Buffer.concat([
    field(1, field(2, field(1, Buffer.from("ok")))),
    field(2, handle),
    Buffer.from([72, 1]),
  ])
  const response = Buffer.concat([
    field(1003, field(1, reply)),
    field(1014, field(1, handle)),
  ])
  const bodies: Buffer[] = []
  const client = Object.assign(new EventEmitter(), {
    close() {},
    request: () =>
      Object.assign(new EventEmitter(), {
        close() {},
        end(this: EventEmitter, body: Buffer) {
          bodies.push(body)
          this.emit("response", { ":status": 200 })
          this.emit(
            "data",
            Buffer.concat([
              Buffer.from([0, 0, 0, 0, response.length]),
              response,
            ]),
          )
          this.emit("end")
        },
      }),
  })
  const connect = spyOn(http2, "connect").mockReturnValue(
    client as unknown as http2.ClientHttp2Session,
  )
  const routing = state.routing
  __resetProviderConnectionsForTest()
  try {
    initializeProtocolAdapters()
    state.routing = {
      ...routing,
      strategy: "fill-first",
      affinity: "off",
      sessionAffinity: false,
    }
    upsertProviderConnection(b)
    const app = new Hono()
    app.post("/", async (c) => {
      const payload = await c.req.json<ChatCompletionsPayload>()
      const admission = await prepareRequestAdmission(c, {
        model,
        endpoint: "chat",
        sessionPayload: payload,
        sessionHeaders: { session_id: c.req.header("session_id") },
      })
      if (c.req.query("send"))
        await dispatchRequest({ routeKind: "chat", payload, c }, admission)
      return c.text(admission.target.connectionId)
    })
    const first = [{ role: "user", content: "start" }]
    const next = [
      ...first,
      { role: "assistant", content: "ok" },
      { role: "user", content: "continue" },
    ]
    const route = async (
      send = false,
      owner = "one",
      session = "s",
      store = true,
    ) =>
      (
        await app.request(send ? "/?send=1" : "/", {
          method: "POST",
          headers: {
            authorization: owner,
            session_id: session,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model,
            store,
            messages: bodies.length ? next : first,
          }),
        })
      ).text()
    expect(await route(true)).toBe("b")
    upsertProviderConnection(a)
    expect(await route(false, "other")).toBe("a")
    expect(await route(false, "one", "different")).toBe("a")
    expect(await route(false, "one", "s", false)).toBe("a")
    b.priority = 20
    expect(await route()).toBe("a")
    b.priority = 10
    b.credentials[0]!.context = { oauthAccountId: "replaced" }
    expect(await route()).toBe("a")
    b.credentials[0]!.context = { oauthAccountId: "b" }
    expect(await route()).toBe("b")
    expect(await route(true)).toBe("b")
    expect(bodies).toHaveLength(2)
    expect(bodies[1]!.includes(field(6, handle))).toBe(true)
    expect(bodies[1]!.includes("start")).toBe(false)
    expect(await route()).toBe("a")
  } finally {
    connect.mockRestore()
    state.routing = routing
    __resetProviderConnectionsForTest()
  }
})

test("an account Google confirms as Free or Plus is not offered Neon or Carbon", async () => {
  let tier: number | undefined
  const headers: Array<Record<string, string>> = []
  const bodies: Array<Buffer> = []
  const client = Object.assign(new EventEmitter(), {
    close() {},
    request: (sent: Record<string, string>) => {
      headers.push(sent)
      return Object.assign(new EventEmitter(), {
        close() {},
        end(this: EventEmitter, body: Buffer) {
          bodies.push(body)
          this.emit("response", { ":status": 200 })
          // GetUserStatusResponse.user_subscription_tier is field 21.
          const reply =
            tier === undefined ? Buffer.alloc(0) : Buffer.from([0xa8, 1, tier])
          this.emit(
            "data",
            Buffer.concat([Buffer.from([0, 0, 0, 0, reply.length]), reply]),
          )
          this.emit("end")
        },
      })
    },
  })
  const connect = spyOn(http2, "connect").mockReturnValue(
    client as unknown as http2.ClientHttp2Session,
  )
  const connection: ProviderConnection = {
    id: "tier",
    name: "tier",
    baseUrl: "https://example.invalid",
    protocol: "gemini-app-native",
    enabled: true,
    priority: 10,
    weight: 1,
    createdAt: 1,
    credentials: [
      {
        id: "tier",
        authMode: "bearer",
        value: "fake",
        enabled: true,
        status: "ready",
        createdAt: 1,
      },
    ],
  }
  const models = async (value: number | undefined) => {
    tier = value
    return (await discoverGeminiAppModels(connection)).map((m) => m.publicId)
  }
  const all = [
    "gemini-neon",
    "gemini-carbon",
    "gemini-hydrogen",
    "gemini-flash-lite",
  ]
  const light = ["gemini-hydrogen", "gemini-flash-lite"]
  try {
    expect(await models(1)).toEqual(light) // free
    expect(await models(4)).toEqual(light) // plus
    expect(await models(2)).toEqual(all) // pro
    expect(await models(undefined)).toEqual(all) // not said
  } finally {
    connect.mockRestore()
  }
  expect(headers[0]).toMatchObject({
    ":path": "/assistant.mobile.robin.RobinService/GetUserStatus",
    "user-agent": "node",
  })
  // RequestMetadata.client_capabilities asks for the tier (529).
  expect(bodies[0]!.includes(Buffer.from([0x32, 4, 0x12, 2, 0x91, 4]))).toBe(
    true,
  )
})

test("the User-Agent names no project unless the operator sets one", () => {
  const saved = process.env.GEMINI_USER_AGENT
  try {
    delete process.env.GEMINI_USER_AGENT
    expect(geminiAppUserAgent()).toBe("node")
    process.env.GEMINI_USER_AGENT = " Custom/1.0 (x) "
    expect(geminiAppUserAgent()).toBe("Custom/1.0 (x)")
    process.env.GEMINI_USER_AGENT = "bad\nvalue"
    expect(geminiAppUserAgent()).toBe("node")
  } finally {
    if (saved === undefined) delete process.env.GEMINI_USER_AGENT
    else process.env.GEMINI_USER_AGENT = saved
  }
})

describe("gemini-app sign-in", () => {
  test("exchanges the code, then refreshes for the App's full scopes", async () => {
    const bodies: Array<URLSearchParams> = []
    const agents: Array<string | null> = []
    globalThis.fetch = Object.assign(
      (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url)
        if (u.includes("userinfo"))
          return Promise.resolve(
            Response.json({ id: "42", email: "bot@example.com" }),
          )
        agents.push(new Headers(init?.headers).get("user-agent"))
        const body = new URLSearchParams(String(init?.body))
        bodies.push(body)
        return Promise.resolve(
          Response.json(
            body.get("grant_type") === "authorization_code" ?
              { access_token: "narrow", refresh_token: "r1", expires_in: 3600 }
            : { access_token: "full", expires_in: 3600 },
          ),
        )
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch

    const connection = await getOAuthStrategy("gemini-app")!.exchange({
      flow: {
        label: "Gemini App",
        pkce: { codeVerifier: "v", codeChallenge: "c" },
      } as OAuthPendingFlow,
      code: "code-1",
    })

    expect(bodies.map((b) => b.get("grant_type"))).toEqual([
      "authorization_code",
      "refresh_token",
    ])
    expect(agents).toEqual(["node", "node"])
    expect(bodies[1]?.get("refresh_token")).toBe("r1")
    expect(bodies[1]?.get("scope")).toContain("auth/gemini")
    const credential = connection.credentials[0]!
    expect(credential.value).toBe("full")
    expect(credential.context?.refreshToken).toBe("r1")
    expect(credential.context?.email).toBe("bot@example.com")
  })
})
