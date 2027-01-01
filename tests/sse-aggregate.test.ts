import { describe, expect, test } from "bun:test"

import type { CopilotStreamEvent } from "~/services/protocols/chat/types"

import {
  aggregateSseToResponse,
  aggregateAnthropicStream,
} from "~/services/protocols/sse-aggregate"
import { decodeMessagesStream } from "~/services/ir/codecs/messages-chat/stream"

// A missing start used to drop the delta in IR and emit an untyped block in
// unary Messages. Both consumers must infer the same block, at the same index.
describe("Messages block recovery", () => {
  async function* frames(events: Array<Record<string, unknown>>) {
    for (const event of events) yield { data: JSON.stringify(event) }
  }
  const delta = (index: number, value: Record<string, unknown>) => ({
    type: "content_block_delta",
    index,
    delta: value,
  })
  const text = delta(1, { type: "text_delta", text: "hello" })
  const thought = delta(0, { type: "thinking_delta", thinking: "plan" })
  const signature = delta(0, { type: "signature_delta", signature: "signed" })
  const orphan = delta(2, { type: "input_json_delta", partial_json: '{"x":1}' })

  test("recovers typed thinking, signature and text without phantom blocks", async () => {
    const result = await aggregateAnthropicStream(
      frames([
        thought,
        signature,
        text,
        delta(1, { type: "text_delta", text: "!" }),
        delta(7, { type: "unknown_delta" }),
      ]),
      "m",
    )
    expect(result.content).toEqual([
      { type: "thinking", thinking: "plan", signature: "signed" },
      { type: "text", text: "hello!" },
    ])
  })

  test("translated Messages recover one start per missing block", async () => {
    const parts: string[] = []
    for await (const event of decodeMessagesStream(
      frames([
        thought,
        signature,
        { type: "content_block_stop", index: 0 },
        delta(1, { text: "hello" }),
        { type: "content_block_stop", index: 1 },
        { type: "message_stop" },
      ]),
    )) {
      if (event.type === "part_start") parts.push("start:" + event.part.type)
      if (event.type === "part_delta" && "text" in event.delta)
        parts.push(event.delta.text)
    }
    expect(parts).toEqual([
      "start:thinking",
      "plan",
      "signed",
      "start:text",
      "hello",
    ])
  })

  test("tool arguments without identity cannot become an executable call", async () => {
    await expect(
      aggregateAnthropicStream(frames([orphan]), "m"),
    ).rejects.toThrow("tool")
  })

  test("the empty start input is not part of streamed tool JSON", async () => {
    const result = await aggregateAnthropicStream(
      frames([
        {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "t", name: "read", input: {} },
        },
        delta(2, { type: "input_json_delta", partial_json: '{"x":' }),
        delta(2, { type: "input_json_delta", partial_json: "1}" }),
      ]),
      "m",
    )
    expect(result.content).toEqual([
      { type: "tool_use", id: "t", name: "read", input: { x: 1 } },
    ])
  })
})

/**
 * 非流式聚合必须与流式 normalize 走同一条别名链：上游不用
 * `reasoning_content` 拼写时，聚合不能把思考弄丢，也不能复制出两份。
 */

function sseEvent(
  delta: Record<string, unknown>,
  finishReason: string | null = "",
): CopilotStreamEvent {
  return {
    data: JSON.stringify({
      id: "agg-test",
      model: "upstream-model",
      object: "chat.completion.chunk",
      created: 1789018553,
      choices: [
        { index: 0, delta, logprobs: null, finish_reason: finishReason },
      ],
      usage: null,
    }),
  }
}

async function* toolCallStream(
  toolCalls: Array<Record<string, unknown>>,
): AsyncGenerator<CopilotStreamEvent> {
  for (const toolCall of toolCalls) {
    yield sseEvent({ tool_calls: [toolCall] })
  }
  yield { data: "[DONE]" }
}

async function aggregate(
  deltas: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  async function* stream(): AsyncGenerator<CopilotStreamEvent> {
    for (const delta of deltas) yield sseEvent(delta)
    yield { data: "[DONE]" }
  }
  const response = await aggregateSseToResponse(stream(), "agg-model")
  return response.choices.map(
    (choice) => choice.message as unknown as Record<string, unknown>,
  )
}

describe("aggregateSseToResponse reasoning aliases", () => {
  test("assembles reasoning_text deltas into reasoning_content", async () => {
    const [message] = await aggregate([
      { reasoning_text: "9.", reasoning_content: "" },
      { reasoning_text: "11", reasoning_content: "" },
    ])
    expect(message?.reasoning_content).toBe("9.11")
    expect("reasoning_text" in (message ?? {})).toBe(false)
  })

  test("keeps assembling reasoning_content deltas", async () => {
    const [message] = await aggregate([
      { reasoning_content: "a" },
      { reasoning_content: "b" },
    ])
    expect(message?.reasoning_content).toBe("ab")
  })

  test("an empty reasoning_content does not shadow a populated alias", async () => {
    const [message] = await aggregate([
      { reasoning_content: "", thinking: "why" },
    ])
    expect(message?.reasoning_content).toBe("why")
  })

  test("canonical reasoning_content wins over a non-empty alias", async () => {
    // The streaming path (`routes/chat-completions/normalize.ts`) gives
    // `reasoning_content` precedence; the aggregator must agree, or the same
    // upstream chunk yields different text depending on `stream`.
    const [message] = await aggregate([
      { reasoning_content: "mine", reasoning_text: "theirs" },
    ])
    expect(message?.reasoning_content).toBe("mine")
  })

  test("omits reasoning_content when no delta carries thinking", async () => {
    const [message] = await aggregate([{ content: "plain" }])
    expect(message?.content).toBe("plain")
    expect("reasoning_content" in (message ?? {})).toBe(false)
  })

  test("keeps typed content arrays instead of flattening parts to a string", async () => {
    const [message] = await aggregate([
      {
        content: [
          { type: "thinking", thinking: "step", signature: "sig-step" },
          { type: "text", text: "hello" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
        ],
      },
      { content: " world" },
    ])
    expect(message?.reasoning_content).toBe("step")
    expect(message?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "step", signature: "sig-step" },
    ])
    expect(message?.content).toEqual([
      { type: "text", text: "hello world" },
      {
        type: "image_url",
        image_url: { url: "data:image/png;base64,AAAA" },
      },
    ])
  })

  test("keeps every reasoning_details block and its signature", async () => {
    const [message] = await aggregate([
      {
        reasoning_details: [
          { type: "reasoning.text", text: "first", signature: "sig-1" },
          { type: "reasoning.text", text: "second", signature: "sig-2" },
        ],
      },
      // A provider repeating the same signed block must not duplicate it.
      {
        reasoning_details: [
          { type: "reasoning.text", text: "second", signature: "sig-2" },
        ],
      },
    ])
    expect(message?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "first", signature: "sig-1" },
      { type: "reasoning.text", text: "second", signature: "sig-2" },
    ])
  })

  test("compacts holes from non-contiguous tool_call indexes", async () => {
    const response = await aggregateSseToResponse(
      toolCallStream([
        {
          index: 0,
          id: "call_0",
          type: "function",
          function: { name: "read", arguments: "{}" },
        },
        // A spec-violating upstream that skips index 1 must not leave a hole.
        {
          index: 2,
          id: "call_2",
          type: "function",
          function: { name: "bash", arguments: "{}" },
        },
      ]),
      "agg-model",
    )
    const message = response.choices[0]?.message as unknown as Record<
      string,
      unknown
    >
    const toolCalls = message.tool_calls as Array<unknown>
    expect(toolCalls).toHaveLength(2)
    expect(toolCalls.every((toolCall) => toolCall !== undefined)).toBe(true)
  })

  test("handles a very large tool_call index without allocating a sparse array", async () => {
    const response = await aggregateSseToResponse(
      toolCallStream([
        {
          index: 1_000_000_000,
          id: "call_large",
          type: "function",
          function: { name: "read", arguments: "{}" },
        },
      ]),
      "agg-model",
    )
    const toolCalls = response.choices[0]?.message
      .tool_calls as unknown as Array<Record<string, unknown>>
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]?.index).toBe(1_000_000_000)
    expect(toolCalls[0]?.id).toBe("call_large")
  })
})
