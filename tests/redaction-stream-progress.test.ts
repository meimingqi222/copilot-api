import { expect, test } from "bun:test"
import { createHmac, randomUUID } from "node:crypto"

import { RedactionScope } from "~/lib/redaction/context"
import { redactionConfigSchema } from "~/lib/redaction/rules"
import { restoreRedactionStream } from "~/lib/redaction/stream"

interface Packet {
  [key: string]: unknown
  choices?: Array<{
    index?: number
    delta: Packet
    finish_reason?: string | null
  }>
  delta?: Packet | string
  candidates?: Array<{
    index?: number
    content: { role?: string; parts: Array<Packet> }
    finishReason?: string
  }>
  tool_calls?: Array<{ index?: number; function: { arguments: string } }>
  function?: { arguments: string }
}
interface Output {
  /** Upstream frames consumed when this output was produced. */
  pulled: number
  raw: Packet
  packet?: Packet
}

const config = redactionConfigSchema.parse({ enabled: true })
const createScope = () => new RedactionScope(config, randomUUID())
const sign = (text: string) =>
  createHmac("sha256", "test-issuer").update(text).digest("hex")
const sse = (packet: unknown, extra: Packet = {}) => ({
  ...extra,
  data: JSON.stringify(packet),
})
const DONE = { data: "[DONE]" }

async function run(
  frames: Array<unknown>,
  scope: RedactionScope,
): Promise<Array<Output>> {
  let pulled = 0
  async function* upstream() {
    for (const frame of frames) {
      pulled++
      yield frame
    }
  }
  const outputs: Array<Output> = []
  for await (const value of restoreRedactionStream(
    upstream(),
    scope,
    "issuer",
  )) {
    const raw = value as Packet
    const packet =
      typeof raw.data !== "string" ? raw
      : raw.data === "[DONE]" ? undefined
      : (JSON.parse(raw.data) as Packet)
    outputs.push({ pulled, raw, packet })
  }
  return outputs
}

const chat = (delta: Packet, finish: string | null = null, index = 0) => ({
  id: "chat_1",
  object: "chat.completion.chunk",
  model: "m",
  choices: [{ index, delta, finish_reason: finish }],
})
const chatDeltas = (outputs: Array<Output>) =>
  outputs.flatMap((output) =>
    ((output.packet?.choices ?? []) as Array<Packet>).map(
      (choice): Packet => ({
        ...(choice.delta as Packet),
        finish: choice.finish_reason as string | null | undefined,
      }),
    ),
  )
const joinField = (deltas: Array<Packet>, key: string) =>
  deltas.map((delta) => (delta[key] as string | undefined) ?? "").join("")

test.each(["completed", "incomplete"])(
  "Responses restores a terminal-only placeholder (%s)",
  async (status) => {
    const scope = createScope()
    const path = ["", "home", "terminal-user"].join("/")
    const token = scope.maskText(path)
    expect(token).not.toBe(path)
    const output = [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: token }],
      },
    ]
    const frames = await run(
      [sse({ type: "response." + status, response: { status, output } })],
      scope,
    )
    expect(frames[0]?.packet?.response).toEqual({
      status,
      output: [
        { ...output[0], content: [{ type: "output_text", text: path }] },
      ],
    })
  },
)

test("empty reasoning details do not discard a fragmented Chat signature", async () => {
  const scope = createScope()
  const path = ["", "home", "empty-details-user"].join("/")
  const token = scope.maskText(path)
  const signature = sign(token)
  const outputs = await run(
    [
      sse(chat({ reasoning: token.slice(0, 16), reasoning_details: [] })),
      sse(
        chat(
          { reasoning: token.slice(16), reasoning_details: [], signature },
          "stop",
        ),
      ),
    ],
    scope,
  )
  const reasoning = joinField(chatDeltas(outputs), "reasoning")
  expect(reasoning).toBe(path)
  expect(
    scope.mask({ role: "assistant", reasoning, signature }, "issuer").reasoning,
  ).toBe(token)
})

test("Gemini accepts a thought signature alias when the other alias is empty", async () => {
  const scope = createScope()
  const path = ["", "home", "gemini-alias-user"].join("/")
  const token = scope.maskText(path)
  const signature = sign(token)
  const frame = (part: Packet, finish = false) => ({
    candidates: [
      {
        content: { parts: [part] },
        ...(finish ? { finishReason: "STOP" } : {}),
      },
    ],
  })
  const outputs = await run(
    [
      frame({ thought: true, text: token.slice(0, 16) }),
      frame(
        {
          thought: true,
          text: token.slice(16),
          thoughtSignature: "",
          thought_signature: signature,
        },
        true,
      ),
    ],
    scope,
  )
  const text = outputs
    .flatMap((o) => o.packet?.candidates?.[0].content.parts ?? [])
    .map((p) => p.text ?? "")
    .join("")
  expect(text).toBe(path)
  expect(
    scope.mask({ text, thought_signature: signature }, "issuer").text,
  ).toBe(token)
})

test("a held chat tail never blocks other channels and is sent before the finish chunk", async () => {
  for (const [held, other] of [
    ["content", "tool"],
    ["reasoning_text", "content"],
  ] as const) {
    const scope = createScope()
    const otherDelta = (text: string) =>
      other === "tool" ?
        { tool_calls: [{ index: 0, function: { arguments: text } }] }
      : { content: text }
    const frames = [
      sse(chat({ role: "assistant", [held]: "function f() {" })),
      ...Array.from({ length: 200 }, () => sse(chat(otherDelta("abc")))),
      sse(chat({}, "stop")),
      DONE,
    ]
    const outputs = await run(frames, scope)
    // Every upstream frame is answered before the next one is read.
    for (let index = 0; index <= 200; index++)
      expect(outputs[index].pulled).toBe(index + 1)
    const deltas = chatDeltas(outputs)
    expect(joinField(deltas, held)).toBe("function f() {")
    const otherText =
      other === "tool" ?
        deltas
          .flatMap((delta) => (delta.tool_calls ?? []) as Array<Packet>)
          .map((call) => call.function!.arguments)
          .join("")
      : joinField(deltas, "content")
    expect(otherText).toBe("abc".repeat(200))
    // The tail is a normal delta frame placed before the finish-only chunk and [DONE].
    const tail = outputs.at(-3)!
    expect(tail.packet?.choices).toEqual([{ index: 0, delta: { [held]: "{" } }])
    expect(tail.packet?.id).toBe("chat_1")
    expect(outputs.at(-2)!.packet?.choices![0]).toEqual({
      index: 0,
      delta: {},
      finish_reason: "stop",
    })
    expect(outputs.at(-1)!.raw).toBe(DONE)
  }
})

test("trailing braces and fragmented placeholders restore across chat frames, including JSON escaping", async () => {
  const scope = new RedactionScope(
    redactionConfigSchema.parse({
      enabled: true,
      homePrefixes: ["C:\\Users\\Alice"],
    }),
    randomUUID(),
  )
  const value = 'C:\\Users\\Alice\\a"quoted'
  const token = scope.maskText("C:\\Users\\Alice")
  const toolArgs = (text: string) => ({
    tool_calls: [{ index: 2, id: "call_1", function: { arguments: text } }],
  })
  const outputs = await run(
    [
      sse(chat({ content: "x {", ...toolArgs('{"path":"{') })),
      sse(chat({ content: token.slice(1, 9), ...toolArgs(token.slice(1, 9)) })),
      sse(
        chat({
          content: token.slice(9) + " {",
          ...toolArgs(token.slice(9) + String.raw`\\a\"quoted"}`),
        }),
      ),
      sse(chat({ content: "}" })),
      sse(chat({}, "tool_calls")),
    ],
    scope,
  )
  const deltas = chatDeltas(outputs)
  // The trailing "{" becomes the first brace of a placeholder split across frames.
  expect(joinField(deltas, "content")).toBe("x C:\\Users\\Alice {}")
  const args = deltas
    .flatMap((delta) => (delta.tool_calls ?? []) as Array<Packet>)
    .map((call) => call.function!.arguments)
    .join("")
  expect(JSON.parse(args)).toEqual({ path: value })
  expect(JSON.stringify(outputs)).not.toContain("{{HOME_")
})

test.each(["chat", "legacy-chat", "messages", "responses", "custom"])(
  "%s tool streams restore a missing closing brace across every split",
  async (wire) => {
    const original = 'fixture"quoted\\path\nnext'
    const scope = new RedactionScope(
      redactionConfigSchema.parse({ enabled: true, words: [original] }),
      randomUUID(),
    )
    const token = scope.maskText(original)
    const foreignScope = createScope()
    const unknown = foreignScope
      .maskText(["/Users", "foreign-brace-fixture"].join("/"))
      .slice(0, -1)
    const frame = (fragment: string) => {
      if (wire === "chat")
        return chat({
          tool_calls: [{ index: 0, function: { arguments: fragment } }],
        })
      if (wire === "legacy-chat")
        return chat({ function_call: { arguments: fragment } })
      if (wire === "messages")
        return {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: fragment },
        }
      return {
        type:
          wire === "custom" ?
            "response.custom_tool_call_input.delta"
          : "response.function_call_arguments.delta",
        item_id: "call_fixture",
        delta: fragment,
      }
    }
    const read = (packet: Packet): string => {
      if (wire === "chat")
        return (
          packet.choices?.[0]?.delta.tool_calls?.[0]?.function.arguments ?? ""
        )
      if (wire === "legacy-chat") {
        const call = packet.choices?.[0]?.delta.function_call as
          | Packet
          | undefined
        return (call?.arguments as string | undefined) ?? ""
      }
      if (typeof packet.delta === "string") return packet.delta
      return (packet.delta?.partial_json as string | undefined) ?? ""
    }
    for (const [echoed, value] of [
      [token, original],
      [token.slice(0, -1), original],
      [unknown, unknown],
    ]) {
      const command = `cd ${echoed}/work`
      const expected = `cd ${value}/work`
      const args = wire === "custom" ? command : JSON.stringify({ command })
      for (let split = 0; split <= args.length; split++) {
        const outputs = await run(
          [
            sse(frame(args.slice(0, split))),
            sse(frame(args.slice(split))),
            DONE,
          ],
          scope,
        )
        const restored = outputs
          .map(({ packet }) => (packet ? read(packet) : ""))
          .join("")
        if (wire === "custom") expect(restored).toBe(expected)
        else expect(JSON.parse(restored)).toEqual({ command: expected })
      }
    }
  },
)

test.each(["chat", "legacy-chat", "messages", "responses", "custom"])(
  "%s tool streams restore path-shaped user0 HOME tokens across every split",
  async (wire) => {
    const scope = createScope()
    const original = "/Users/stream-user"
    const maskedHome = scope.maskText(original)
    expect(maskedHome).toMatch(/^\/Users\/user0_[a-z2-7]{8}$/)
    const foreignScope = createScope()
    const unknownHome = foreignScope.maskText("/Users/foreign-stream-user")
    const frame = (fragment: string) => {
      if (wire === "chat")
        return chat({
          tool_calls: [{ index: 0, function: { arguments: fragment } }],
        })
      if (wire === "legacy-chat")
        return chat({ function_call: { arguments: fragment } })
      if (wire === "messages")
        return {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: fragment },
        }
      return {
        type:
          wire === "custom" ?
            "response.custom_tool_call_input.delta"
          : "response.function_call_arguments.delta",
        item_id: "call_home_fixture",
        delta: fragment,
      }
    }
    const read = (packet: Packet): string => {
      if (wire === "chat")
        return (
          packet.choices?.[0]?.delta.tool_calls?.[0]?.function.arguments ?? ""
        )
      if (wire === "legacy-chat") {
        const call = packet.choices?.[0]?.delta.function_call as
          | Packet
          | undefined
        return (call?.arguments as string | undefined) ?? ""
      }
      if (typeof packet.delta === "string") return packet.delta
      return (packet.delta?.partial_json as string | undefined) ?? ""
    }
    const check = async (chunks: string[], expected: string) => {
      const outputs = await run(
        [...chunks.map((chunk) => sse(frame(chunk))), DONE],
        scope,
      )
      const restored = outputs
        .map(({ packet }) => (packet ? read(packet) : ""))
        .join("")
      expect(restored).toBe(expected)
    }
    const encode = (command: string) =>
      wire === "custom" ? command : JSON.stringify({ command })
    for (const [echoed, value] of [
      [maskedHome, original],
      [unknownHome, unknownHome],
    ]) {
      const args = encode(`cd ${echoed}/work`)
      const expected = encode(`cd ${value}/work`)
      for (let split = 0; split <= args.length; split++)
        await check([args.slice(0, split), args.slice(split)], expected)

      // Include a cut just after the slash and every pair of cuts in the token.
      const start = args.indexOf("user0_")
      const end = args.indexOf("/work")
      for (let a = start; a < end; a++)
        for (let b = a + 1; b <= end; b++)
          await check(
            [args.slice(0, a), args.slice(a, b), args.slice(b)],
            expected,
          )
      await check([...args], expected)
    }

    const path = "C:\\Users\\stream-user\\.seqstone\\sample.txt"
    const call = (file: string) =>
      encode(`return callTool("read", ${JSON.stringify({ path: file })})`)
    const windows = call(scope.maskText(path))
    expect(windows).toContain("user0_")
    await check([...windows], call(path))

    // A frame boundary must not turn a substring of an identifier into a token.
    const token = maskedHome.slice("/Users/".length)
    const input = encode(
      `prefix_${token} ${token}_suffix ${token.toUpperCase()}`,
    )
    const expected = encode(`prefix_${token} ${token}_suffix stream-user`)
    const start = input.indexOf(token)
    await check([input.slice(0, start), "", input.slice(start)], expected)
    await check([...input], expected)

    const eof = await run(
      [sse(frame(wire === "custom" ? maskedHome : `{"p":"${maskedHome}`))],
      scope,
    )
    const eofText = eof
      .map(({ packet }) => (packet ? read(packet) : ""))
      .join("")
    expect(eofText).toBe(wire === "custom" ? original : `{"p":"${original}`)
  },
)

test("interleaved Chat choices keep independent HOME boundaries in object and SSE frames", async () => {
  const scope = createScope()
  const token = scope.maskText("/home/alice").slice("/home/".length)
  const frames = [
    chat({ content: "prefix_" }, null, 0),
    chat({ content: "/home/" }, null, 1),
    ...[...token].flatMap((content) => [
      chat({ content }, null, 0),
      chat({ content }, null, 1),
    ]),
    chat({}, "stop", 0),
    chat({}, "stop", 1),
  ]
  for (const input of [frames.map((packet) => sse(packet)), frames]) {
    const outputs = await run(input, scope)
    const choices = outputs.flatMap(({ packet }) => packet?.choices ?? [])
    const content = (index: number) =>
      choices
        .filter((choice) => choice.index === index)
        .map((choice) => choice.delta.content)
        .join("")
    expect(content(0)).toBe(`prefix_${token}`)
    expect(content(1)).toBe("/home/alice")
  }
})

test("a missing closing brace at stream end restores without leaking a held token", async () => {
  const original = ["/Users", "terminal-brace-fixture"].join("/")
  const scope = new RedactionScope(
    redactionConfigSchema.parse({ enabled: true, homePrefixes: [original] }),
    randomUUID(),
  )
  const token = scope.maskText(original)
  for (const terminal of [undefined, DONE, sse(chat({}, "stop"))]) {
    const frames = [sse(chat({ content: `read ${token.slice(0, -1)}` }))]
    if (terminal) frames.push(terminal)
    const outputs = await run(frames, scope)
    expect(joinField(chatDeltas(outputs), "content")).toBe(`read ${original}`)
  }
  const outputs = await run(
    [
      sse({
        type: "response.custom_tool_call_input.delta",
        item_id: "call_fixture",
        delta: `cd ${token.slice(0, -1)}`,
      }),
      sse({
        type: "response.custom_tool_call_input.done",
        item_id: "call_fixture",
        input: `cd ${token.slice(0, -1)}`,
      }),
    ],
    scope,
  )
  expect(
    outputs
      .filter(
        ({ packet }) =>
          packet?.type === "response.custom_tool_call_input.delta",
      )
      .map(({ packet }) => packet?.delta)
      .join(""),
  ).toBe(`cd ${original}`)
  expect(outputs.at(-1)?.packet?.input).toBe(`cd ${original}`)
})

test("EOF and [DONE] flush every pending tail before ending, in emission order", async () => {
  const scope = new RedactionScope(
    redactionConfigSchema.parse({
      enabled: true,
      homePrefixes: ["/home/alice"],
    }),
    randomUUID(),
  )
  const token = scope.maskText("/home/alice")
  const eof = await run(
    [sse(chat({ content: "a {" })), sse(chat({ content: token.slice(0, 10) }))],
    scope,
  )
  expect(joinField(chatDeltas(eof), "content")).toBe("a {" + token.slice(0, 10))
  expect(eof.at(-1)!.packet?.choices![0].delta.content).toBe(token.slice(0, 10))
  const done = await run(
    [
      sse(chat({ content: "first {" }, null, 0)),
      sse(chat({ content: "second {" }, null, 1)),
      DONE,
    ],
    scope,
  )
  expect(done.map((output) => output.raw.data === "[DONE]")).toEqual([
    false,
    false,
    false,
    false,
    true,
  ])
  expect(done.slice(2, 4).map((output) => output.packet?.choices![0])).toEqual([
    { index: 0, delta: { content: "{" } },
    { index: 1, delta: { content: "{" } },
  ])
})

test("signed chat reasoning with a held tail still restores and replays its signature", async () => {
  const scope = createScope()
  const raw = scope.maskText("check /home/alice/project") + " {"
  const signature = sign(raw)
  const outputs = await run(
    [
      sse(chat({ reasoning_content: raw.slice(0, 20) })),
      sse(chat({ reasoning_content: raw.slice(20), signature })),
      sse(chat({ content: "done" })),
      sse(chat({}, "stop")),
    ],
    scope,
  )
  const thinking = joinField(chatDeltas(outputs), "reasoning_content")
  expect(thinking).toBe("check /home/alice/project {")
  const replay = scope.mask(
    { role: "assistant", reasoning_content: thinking, signature },
    "issuer",
  )
  expect(replay.reasoning_content).toBe(raw)
})

test("Messages streams keep other blocks moving and emit the held tail before content_block_stop", async () => {
  const scope = createScope()
  const raw = scope.maskText("check /home/alice/project") + " {"
  const signature = sign(raw)
  const event = (packet: Packet) => sse(packet, { event: packet.type })
  const block = (index: number, delta: Packet) =>
    event({ type: "content_block_delta", index, delta })
  const outputs = await run(
    [
      event({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      block(0, { type: "thinking_delta", thinking: raw.slice(0, 12) }),
      block(0, { type: "thinking_delta", thinking: raw.slice(12) }),
      block(0, { type: "signature_delta", signature }),
      ...Array.from({ length: 150 }, () =>
        block(1, { type: "input_json_delta", partial_json: "a" }),
      ),
      event({ type: "content_block_stop", index: 0 }),
      event({ type: "message_stop" }),
    ],
    scope,
  )
  for (let index = 0; index < 154; index++)
    expect(outputs[index].pulled).toBe(index + 1)
  const thinking = outputs
    .map((output) => {
      const delta = output.packet?.delta
      return typeof delta === "object" ? (delta.thinking ?? "") : ""
    })
    .join("")
  expect(thinking).toBe("check /home/alice/project {")
  const tail = outputs.at(-3)!
  expect(tail.packet).toEqual({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "{" },
  })
  expect(tail.raw.event).toBe("content_block_delta")
  expect(outputs.at(-2)!.packet?.type).toBe("content_block_stop")
  const replay = scope.mask({ type: "thinking", thinking, signature }, "issuer")
  expect(replay.thinking).toBe(raw)
})

test("a Responses item .done flushes only its own pending fragment", async () => {
  const scope = createScope()
  const token = scope.maskText("/home/alice")
  let sequence = 0
  const delta = (item: string, text: string) =>
    sse(
      {
        type: "response.output_text.delta",
        sequence_number: sequence++,
        item_id: item,
        output_index: item === "a" ? 0 : 1,
        content_index: 0,
        delta: text,
      },
      { event: "response.output_text.delta" },
    )
  const done = (item: string) =>
    sse(
      {
        type: "response.output_item.done",
        sequence_number: sequence++,
        output_index: item === "a" ? 0 : 1,
        item: { id: item, type: "message" },
      },
      { event: "response.output_item.done" },
    )
  const outputs = await run(
    [
      delta("a", "see " + token.slice(0, 11)),
      delta("b", "other {"),
      done("b"),
      delta("a", token.slice(11) + " end {"),
      done("a"),
      sse({
        type: "response.completed",
        sequence_number: sequence++,
        response: { id: "resp" },
      }),
    ],
    scope,
  )
  const types = outputs.map(
    (output) => `${output.packet?.type}:${output.packet?.item_id ?? ""}`,
  )
  expect(types).toEqual([
    "response.output_text.delta:a",
    "response.output_text.delta:b",
    "response.output_text.delta:b",
    "response.output_item.done:",
    "response.output_text.delta:a",
    "response.output_text.delta:a",
    "response.output_item.done:",
    "response.completed:",
  ])
  const text = (item: string) =>
    outputs
      .filter((output) => output.packet?.item_id === item)
      .map((output) => output.packet?.delta as string)
      .join("")
  expect(text("a")).toBe("see /home/alice end {")
  expect(text("b")).toBe("other {")
  expect(outputs.map((output) => output.packet?.sequence_number)).toEqual([
    0, 1, 2, 3, 4, 5, 6, 7,
  ])
  expect(outputs[2].raw.event).toBe("response.output_text.delta")
  expect(outputs[2].packet).toMatchObject({ output_index: 1, delta: "{" })
})

test("Gemini object streams emit the held tail before a finish-only chunk", async () => {
  const scope = createScope()
  const token = scope.maskText("/home/alice")
  const chunk = (parts: Array<Packet>, finishReason?: string) => ({
    responseId: "g1",
    candidates: [{ index: 0, content: { role: "model", parts }, finishReason }],
    ...(finishReason ? { usageMetadata: { totalTokenCount: 3 } } : {}),
  })
  const outputs = await run(
    [
      ...[...("path " + token)].map((text) => chunk([{ text }])),
      chunk([{ text: " {" }]),
      chunk([], "STOP"),
    ],
    scope,
  )
  const text = outputs
    .flatMap((output) => output.packet?.candidates![0].content.parts ?? [])
    .map((part) => part.text)
    .join("")
  expect(text).toBe("path /home/alice {")
  expect(outputs.at(-2)!.packet).toEqual({
    responseId: "g1",
    candidates: [
      { index: 0, content: { role: "model", parts: [{ text: "{" }] } },
    ],
  })
  expect(outputs.at(-1)!.packet?.candidates![0].finishReason).toBe("STOP")

  const independent = await run(
    [
      chunk([{ thought: true, text: "thinking {" }]),
      chunk([{ text: "content {" }]),
      chunk([], "STOP"),
    ],
    scope,
  )
  const parts = independent.flatMap(
    (output) => output.packet?.candidates![0].content.parts ?? [],
  )
  expect(
    parts
      .filter((part) => part.thought)
      .map((part) => part.text)
      .join(""),
  ).toBe("thinking {")
  expect(
    parts
      .filter((part) => !part.thought)
      .map((part) => part.text)
      .join(""),
  ).toBe("content {")
})

test("all Chat reasoning and signature aliases restore split tokens and preserve signed replay", async () => {
  const path = ["", "home", "stream-alias-user"].join("/")
  for (const field of [
    "reasoning_text",
    "reasoning_content",
    "reasoning",
    "thinking",
  ])
    for (const signatureField of [
      "signature",
      "reasoning_opaque",
      "thinking_signature",
      "reasoning_signature",
    ]) {
      const scope = createScope()
      const token = scope.maskText(path)
      const signature = sign(token)
      for (let split = 1; split < token.length; split++) {
        const outputs = await run(
          [
            sse(chat({ [field]: token.slice(0, split) })),
            sse(chat({ [field]: token.slice(split) })),
            sse(chat({ signature: "", [signatureField]: signature })),
            sse(chat({}, "stop")),
          ],
          scope,
        )
        const restored = joinField(chatDeltas(outputs), field)
        expect(restored).toBe(path)
        expect(
          scope.mask(
            {
              role: "assistant",
              [field]: restored,
              [signatureField]: signature,
            },
            "issuer",
          )[field],
        ).toBe(token)
      }
    }
})

test("Chat content parts restore independently, including duplicated signed reasoning aliases", async () => {
  const scope = createScope()
  const path = ["", "home", "content-part-user"].join("/")
  const token = scope.maskText(path)
  const signature = sign(token)
  const outputs = await run(
    [
      sse(
        chat({
          content: [
            { type: "text", text: token.slice(0, 13) },
            { type: "thinking", thinking: token.slice(0, 27) },
          ],
        }),
      ),
      sse(
        chat({
          content: [
            { type: "text", text: token.slice(13) },
            { type: "thinking", thinking: token.slice(27), signature },
          ],
        }),
      ),
      sse(
        chat({
          reasoning_details: [
            {
              index: 0,
              type: "reasoning.text",
              text: token.slice(0, 19),
              thinking: token.slice(0, 19),
            },
          ],
        }),
      ),
      sse(
        chat({
          reasoning_details: [
            {
              index: 0,
              type: "reasoning.text",
              text: token.slice(19),
              thinking: token.slice(19),
              signature,
            },
          ],
        }),
      ),
      sse(chat({}, "stop")),
    ],
    scope,
  )
  const deltas = chatDeltas(outputs)
  const parts = deltas.flatMap((d) => (d.content ?? []) as Array<Packet>)
  expect(
    parts
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join(""),
  ).toBe(path)
  expect(
    parts
      .filter((p) => p.type === "thinking")
      .map((p) => p.thinking ?? "")
      .join(""),
  ).toBe(path)
  const details = deltas.flatMap(
    (d) => (d.reasoning_details ?? []) as Array<Packet>,
  )
  for (const field of ["text", "thinking"])
    expect(details.map((d) => d[field] ?? "").join("")).toBe(path)
  expect(
    scope.mask({ type: "thinking", thinking: path, signature }, "issuer")
      .thinking,
  ).toBe(token)
})

test("Messages block starts participate in text and signed thinking reassembly", async () => {
  const path = ["", "home", "block-start-user"].join("/")
  for (const field of ["text", "thinking"]) {
    const scope = createScope()
    const token = scope.maskText(path)
    const signature = sign(token)
    const outputs = await run(
      [
        sse(
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: field, [field]: token.slice(0, 15) },
          },
          { event: "content_block_start" },
        ),
        sse(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: field + "_delta", [field]: token.slice(15) },
          },
          { event: "content_block_delta" },
        ),
        ...(field === "thinking" ?
          [
            sse({
              type: "content_block_delta",
              index: 0,
              delta: { type: "signature_delta", signature },
            }),
          ]
        : []),
        sse({ type: "content_block_stop", index: 0 }),
      ],
      scope,
    )
    const text = outputs
      .map(
        (o) =>
          (
            (o.packet?.content_block ?? o.packet?.delta) as Packet | undefined
          )?.[field] ?? "",
      )
      .join("")
    expect(text).toBe(path)
    if (field === "thinking")
      expect(
        scope.mask({ type: "thinking", thinking: text, signature }, "issuer")
          .thinking,
      ).toBe(token)
    const tail = await run(
      [
        sse(
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: field, [field]: "literal {" },
          },
          { event: "content_block_start" },
        ),
        sse(
          { type: "content_block_stop", index: 0 },
          { event: "content_block_stop" },
        ),
      ],
      scope,
    )
    expect(tail[1].raw.event).toBe("content_block_delta")
    expect(tail[1].packet?.delta).toEqual({
      type: field + "_delta",
      [field]: "{",
    })
  }
})
