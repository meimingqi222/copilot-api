import { describe, expect, test } from "bun:test"

import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import type {
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"

import {
  decodeChatRequest,
  encodeChatRequest,
} from "~/services/ir/codecs/messages-chat/request"
import { decodeChatResponse } from "~/services/ir/codecs/messages-chat/response"
import { decodeChatStream } from "~/services/ir/codecs/messages-chat/stream"
import {
  decodeResponsesRequest,
  encodeResponsesRequest,
} from "~/services/ir/codecs/responses/request"
import { encodeResponsesResult } from "~/services/ir/codecs/responses/result"
import { encodeResponsesStream } from "~/services/ir/codecs/responses/stream"
import { planTranslation } from "~/services/ir"
import { lossReasonCode } from "~/services/ir/loss-reasons"

// These codecs replaced the Copilot-private Chat↔Responses translators.
// Mapping of the old entry points to the surviving IR codec pipeline:
//   translateToResponsesPayload            → toResponsesRequest
//   translateChatCompletionToResponses     → toResponsesResult
//   translateChatCompletionsStreamTo…      → chatStreamToResponses
//   translateResponsesToChatPayload        → responsesToChatRequest

/** chat → responses request (was `translateToResponsesPayload`). */
function toResponsesRequest(payload: ChatCompletionsPayload): ResponsesPayload {
  return encodeResponsesRequest(decodeChatRequest(payload))
}

/** chat → responses result (was `translateChatCompletionToResponses`). */
function toResponsesResult(
  response: ChatCompletionResponse,
  request: ResponsesPayload,
): ResponsesResponse {
  return encodeResponsesResult(
    decodeChatResponse(response),
    decodeResponsesRequest(request),
  )
}

/** chat → responses stream (was `translateChatCompletionsStreamToResponses`). */
function chatStreamToResponses(
  stream: AsyncIterable<CopilotStreamEvent>,
  request: ResponsesPayload,
): AsyncIterable<{ data?: string }> {
  return encodeResponsesStream(
    decodeChatStream(stream),
    decodeResponsesRequest(request),
  )
}

/** responses → chat request (was `translateResponsesToChatPayload`). */
function responsesToChatRequest(
  payload: ResponsesPayload,
  options: { preserveHistoricalReasoning?: boolean } = {},
): ChatCompletionsPayload {
  return encodeChatRequest(decodeResponsesRequest(payload), options)
}

async function collectStreamEvents(
  stream: AsyncIterable<{ data?: string }>,
): Promise<Array<Record<string, unknown>>> {
  const events: Array<Record<string, unknown>> = []
  for await (const frame of stream) {
    events.push(JSON.parse(frame.data ?? "{}") as Record<string, unknown>)
  }
  return events
}

function toStream(
  chunks: Array<ChatCompletionChunk>,
): AsyncIterable<CopilotStreamEvent> {
  return (async function* () {
    for (const chunk of chunks) yield { data: JSON.stringify(chunk) }
  })()
}

/** Joined text of every reasoning summary across a Responses output. */
function reasoningSummaries(response: ResponsesResponse): string {
  return (response.output ?? [])
    .flatMap((item) =>
      item.type === "reasoning" ?
        (item.summary ?? []).map((part) => part.text ?? "")
      : [],
    )
    .join("")
}

describe("chat → responses streaming reasoning", () => {
  test("picks up delta.reasoning_content (DeepSeek/Kimi/xAI style)", async () => {
    const chunk: ChatCompletionChunk = {
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "gpt-5",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", reasoning_content: "thinking step" },
          finish_reason: null,
          logprobs: null,
        },
      ],
    }

    const events = await collectStreamEvents(
      chatStreamToResponses(toStream([chunk]), {
        model: "gpt-5",
        input: "hi",
      }),
    )

    const reasoningEvents = events.filter(
      (e) => e.type === "response.reasoning_summary_text.delta",
    )
    expect(reasoningEvents).toHaveLength(1)
    expect(reasoningEvents[0]).toMatchObject({ delta: "thinking step" })
  })

  test("picks up delta.reasoning_details when no top-level alias is set", async () => {
    // OpenRouter-style upstreams put the reasoning only here. Each entry is
    // an independent block, so every non-empty detail streams its own delta
    // instead of silently keeping only the first one.
    const chunk: ChatCompletionChunk = {
      id: "cmpl-3",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "gpt-5",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning_details: [
              { type: "reasoning.text", text: "step " },
              { type: "reasoning.text", text: "one" },
            ],
          },
          finish_reason: null,
          logprobs: null,
        },
      ],
    }

    const events = await collectStreamEvents(
      chatStreamToResponses(toStream([chunk]), {
        model: "gpt-5",
        input: "hi",
      }),
    )

    const reasoningEvents = events.filter(
      (e) => e.type === "response.reasoning_summary_text.delta",
    )
    expect(reasoningEvents.map((e) => e.delta)).toEqual(["step ", "one"])
  })

  test("an empty top-level alias does not shadow delta.reasoning_details", async () => {
    const chunk: ChatCompletionChunk = {
      id: "cmpl-4",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "gpt-5",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning_content: "",
            reasoning_details: [{ type: "reasoning.text", text: "step one" }],
          },
          finish_reason: null,
          logprobs: null,
        },
      ],
    }

    const events = await collectStreamEvents(
      chatStreamToResponses(toStream([chunk]), {
        model: "gpt-5",
        input: "hi",
      }),
    )

    expect(
      events.filter((e) => e.type === "response.reasoning_summary_text.delta"),
    ).toMatchObject([{ delta: "step one" }])
  })

  test("does not duplicate reasoning echoed under both an alias and details", async () => {
    const chunk: ChatCompletionChunk = {
      id: "cmpl-5",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "gpt-5",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            reasoning: "step one",
            reasoning_details: [{ type: "reasoning.text", text: "step one" }],
          },
          finish_reason: null,
          logprobs: null,
        },
      ],
    }

    const events = await collectStreamEvents(
      chatStreamToResponses(toStream([chunk]), {
        model: "gpt-5",
        input: "hi",
      }),
    )

    expect(
      events.filter((e) => e.type === "response.reasoning_summary_text.delta"),
    ).toMatchObject([{ delta: "step one" }])
  })

  test("emits no reasoning event when only content is present", async () => {
    const chunk: ChatCompletionChunk = {
      id: "cmpl-2",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "gpt-5",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "plain" },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    }

    const events = await collectStreamEvents(
      chatStreamToResponses(toStream([chunk]), {
        model: "gpt-5",
        input: "hi",
      }),
    )

    expect(
      events.some((e) => e.type === "response.reasoning_summary_text.delta"),
    ).toBe(false)
  })
})

const chatResponse = (
  message: Record<string, unknown>,
): ChatCompletionResponse =>
  ({
    id: "cmpl-1",
    object: "chat.completion",
    created: 1,
    model: "deepseek-v4",
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: "tool_calls",
        message: { role: "assistant", ...message },
      },
    ],
  }) as ChatCompletionResponse

const requestPayload = { model: "deepseek-v4", input: [] } as ResponsesPayload

describe("chat → responses non-streaming reasoning", () => {
  test("picks up message.reasoning_content, not just reasoning_text", () => {
    const out = toResponsesResult(
      chatResponse({ content: "done", reasoning_content: "think first" }),
      requestPayload,
    )
    expect(reasoningSummaries(out)).toBe("think first")
  })

  test("picks up top-level message.thinking", () => {
    // The streaming twin (`extractReasoningTextAlias`) accepts this spelling,
    // and this path does not run through routes/chat-completions/normalize.ts,
    // so the alias has to be handled in the codec or it is dropped.
    const out = toResponsesResult(
      chatResponse({ content: "done", thinking: "think first" }),
      requestPayload,
    )
    expect(reasoningSummaries(out)).toBe("think first")
  })

  test("picks up a reasoning content part spelled with `thinking`", () => {
    const out = toResponsesResult(
      chatResponse({
        content: [
          { type: "reasoning", thinking: "think first" },
          { type: "output_text", text: "done" },
        ],
      }),
      requestPayload,
    )
    expect(reasoningSummaries(out)).toBe("think first")
  })

  test("an empty top-level alias does not shadow reasoning content parts", () => {
    // `reasoning_content: ""` is what upstreams emit on turns without thinking,
    // so it shows up on replayed history next to real part-carried reasoning.
    const out = toResponsesResult(
      chatResponse({
        reasoning_content: "",
        content: [
          { type: "reasoning", text: "think first" },
          { type: "output_text", text: "done" },
        ],
      }),
      requestPayload,
    )
    expect(reasoningSummaries(out)).toBe("think first")
  })

  test("picks up message.reasoning_details when no top-level alias is set", () => {
    // Mirrors the streaming twin: an OpenRouter-style upstream carries the
    // reasoning only here, and reading just the aliases dropped it. The IR
    // keeps each non-empty detail as a separate thinking part, so this now
    // emits two reasoning items ("think " and "first") instead of one joined
    // item — the joined text is unchanged.
    const out = toResponsesResult(
      chatResponse({
        content: "done",
        reasoning_details: [
          { type: "reasoning.text", text: "think " },
          { type: "reasoning.text", text: "first" },
        ],
      }),
      requestPayload,
    )
    expect(reasoningSummaries(out)).toBe("think first")
  })

  test("emits the reasoning item before the message and function_call", () => {
    const out = toResponsesResult(
      chatResponse({
        content: "doing it",
        reasoning_content: "think first",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "bash", arguments: "{}" },
          },
        ],
      }),
      requestPayload,
    )
    // Responses clients replay `output` in order; reasoning must precede the
    // item it explains.
    expect(out.output?.map((item) => item.type)).toEqual([
      "reasoning",
      "message",
      "function_call",
    ])
  })
})

// `choices` is typed as required on both the chunk and the response, but
// upstreams omit it on usage-only / filter chunks and can return an empty list
// outright. Every reader on this path has to survive that.
describe("chat → responses tolerates upstream chunks without choices", () => {
  test("a usage-only chunk with no choices does not crash the stream", async () => {
    const usageOnly = {
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "deepseek-v4",
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    } as unknown as ChatCompletionChunk

    const events = await collectStreamEvents(
      chatStreamToResponses(toStream([usageOnly]), {
        model: "deepseek-v4",
        input: [],
      } as ResponsesPayload),
    )
    expect(events.length).toBeGreaterThan(0)
  })

  test("an empty choices array reports the upstream id, not a TypeError", () => {
    const empty = {
      id: "cmpl-empty",
      object: "chat.completion",
      created: 1,
      model: "deepseek-v4",
      choices: [],
    } as unknown as ChatCompletionResponse

    expect(() => toResponsesResult(empty, requestPayload)).toThrow(/cmpl-empty/)
  })
})

describe("responses → chat replayed reasoning items", () => {
  const input = [
    { role: "user", content: "list files" },
    {
      type: "reasoning",
      id: "rs_1",
      encrypted_content: "ENC",
      summary: [{ type: "summary_text", text: "I should ls" }],
    },
    {
      type: "function_call",
      call_id: "call_1",
      name: "bash",
      arguments: '{"cmd":"ls"}',
    },
    { type: "function_call_output", call_id: "call_1", output: "a.txt" },
  ] as ResponsesPayload["input"]

  test("never emits a tool message without tool_call_id", () => {
    const { messages } = responsesToChatRequest({
      model: "m",
      input,
    })
    // Regression: the reasoning item used to fall through to the
    // function_call_output branch and become `{ role: "tool" }` with
    // undefined tool_call_id/content — malformed, and it broke the upstream
    // prefix on every replayed turn.
    for (const message of messages) {
      if (message.role !== "tool") continue
      expect(message.tool_call_id).toBeTruthy()
      expect(message.content).toBeTruthy()
    }
    expect(messages).toHaveLength(3)
    expect(messages[1].reasoning_content).toBeUndefined()
  })

  test("attaches the summary to the following assistant turn when opted in", () => {
    const { messages } = responsesToChatRequest(
      { model: "m", input },
      { preserveHistoricalReasoning: true },
    )
    expect(messages).toHaveLength(3)
    expect(messages[1]).toMatchObject({
      role: "assistant",
      reasoning_content: "I should ls",
    })
  })

  test("does not carry a summary past an intervening tool result", () => {
    // A reasoning item whose assistant turn never materialized used to stay
    // pending and attach itself to whatever assistant turn came next — one
    // turn's chain of thought reported as another's.
    const orphaned = [
      { role: "user", content: "list files" },
      {
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: "orphaned thought" }],
      },
      { type: "function_call_output", call_id: "call_1", output: "a.txt" },
      { role: "assistant", content: "here they are" },
    ] as ResponsesPayload["input"]

    const { messages } = responsesToChatRequest(
      { model: "m", input: orphaned },
      { preserveHistoricalReasoning: true },
    )

    const assistant = messages.find((message) => message.role === "assistant")
    expect(assistant?.reasoning_content).toBeUndefined()
  })

  test("does not carry a summary past an intervening user turn", () => {
    const orphaned = [
      {
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: "orphaned thought" }],
      },
      { role: "user", content: "actually, never mind" },
      { role: "assistant", content: "ok" },
    ] as ResponsesPayload["input"]

    const { messages } = responsesToChatRequest(
      { model: "m", input: orphaned },
      { preserveHistoricalReasoning: true },
    )

    const assistant = messages.find((message) => message.role === "assistant")
    expect(assistant?.reasoning_content).toBeUndefined()
  })
})

/** The Responses effort a chat reasoning_effort translates to. */
function effortFor(
  effort: NonNullable<ChatCompletionsPayload["reasoning_effort"]>,
): string | undefined {
  return toResponsesRequest({
    model: "gpt-5",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: effort,
  }).reasoning?.effort
}

describe("chat → responses reasoning effort", () => {
  test("top tiers are preserved, never silently downgraded to medium", () => {
    // The IR now carries the requested tier verbatim instead of clamping to
    // the Responses API's three levels. "max"/"xhigh" therefore survive as
    // themselves rather than collapsing into `medium` (the old catch-all
    // downgrade); a Responses-wire target that cannot accept them is rejected
    // by preflight rather than silently downgraded.
    expect(effortFor("max")).toBe("max")
    expect(effortFor("xhigh")).toBe("xhigh")
    expect(effortFor("high")).toBe("high")
    expect(effortFor("low")).toBe("low")
    expect(effortFor("minimal")).toBe("minimal")
    expect(effortFor("medium")).toBe("medium")
  })
})

describe("chat → responses prompt_cache_key", () => {
  // Codex uses the body key as its session id; dropping it here made every
  // Chat-routed Codex request fall back to a content hash.
  test("carries the client's key to the Responses body", () => {
    const encoded = toResponsesRequest({
      model: "gpt-6.2-sol",
      messages: [{ role: "user", content: "hi" }],
      prompt_cache_key: " conv-42 ",
    })
    expect(encoded.prompt_cache_key).toBe("conv-42")
    expect(
      encodeResponsesRequest(decodeResponsesRequest(encoded)).prompt_cache_key,
    ).toBe("conv-42")
  })

  test("omits the key when the client sends none", () => {
    const encoded = toResponsesRequest({
      model: "gpt-6.2-sol",
      messages: [{ role: "user", content: "hi" }],
      prompt_cache_key: "  ",
    })
    expect("prompt_cache_key" in encoded).toBe(false)
  })
})

describe("chat → responses input translation (historical reasoning)", () => {
  test("uses output_text for assistant history and input_text for user and tool content", () => {
    const out = toResponsesRequest({
      model: "gpt-6.1-sol",
      messages: [
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: "I will check",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "bash", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [
            { type: "text", text: "a.txt" },
            {
              type: "image_url",
              image_url: {
                url: "https://example.com/image.png",
                detail: "auto",
              },
            },
          ],
        },
        { role: "assistant", content: "Found a.txt" },
        { role: "user", content: "continue" },
      ],
    })

    expect(out.input as unknown).toEqual([
      { role: "user", content: [{ type: "input_text", text: "list files" }] },
      {
        role: "assistant",
        content: [{ type: "output_text", text: "I will check" }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "bash",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "a.txt" },
          {
            type: "input_image",
            image_url: "https://example.com/image.png",
            detail: "auto",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "output_text", text: "Found a.txt" }],
      },
      { role: "user", content: [{ type: "input_text", text: "continue" }] },
    ])
  })

  test("does not turn historical reasoning into prose when aliases and parts agree", () => {
    // The proxy's own responses→chat output carries reasoning both as
    // top-level reasoning_content and as content parts. Neither copy belongs
    // in the Responses assistant's published text.
    const out = toResponsesRequest({
      model: "gpt-5",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "answer" },
            { type: "reasoning", text: "step one" },
          ],
          reasoning_content: "step one",
        },
      ],
    } satisfies ChatCompletionsPayload)

    const input = Array.isArray(out.input) ? out.input : []
    const assistant = input.find(
      (item) => "role" in item && item.role === "assistant",
    )
    const texts =
      assistant && "role" in assistant && Array.isArray(assistant.content) ?
        assistant.content.map((part) => ("text" in part ? part.text : ""))
      : []
    expect(texts).toEqual(["answer"])
    expect(assistant).toMatchObject({
      content: [{ type: "output_text", text: "answer" }],
    })
    expect(JSON.stringify(input)).not.toContain("step one")
  })

  test("does not inject historical reasoning into assistant turns with tool calls", () => {
    const out = toResponsesRequest({
      model: "gpt-5",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "answer" },
            { type: "thinking", text: "step one" },
          ],
          reasoning_content: "step one",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "bash", arguments: "{}" },
            },
          ],
        },
      ],
    } satisfies ChatCompletionsPayload)

    const input = Array.isArray(out.input) ? out.input : []
    const assistant = input.find(
      (item) => "role" in item && item.role === "assistant",
    )
    const texts =
      assistant && "role" in assistant && Array.isArray(assistant.content) ?
        assistant.content.map((part) => ("text" in part ? part.text : ""))
      : []
    expect(texts).toEqual(["answer"])
    expect(assistant).toMatchObject({
      content: [{ type: "output_text", text: "answer" }],
    })
    expect(
      input.filter((item) => "type" in item && item.type === "function_call"),
    ).toHaveLength(1)
    expect(JSON.stringify(input)).not.toContain("step one")
  })

  test("drops foreign reasoning with telemetry while preserving multi-round tool history and direct Chat replay", () => {
    const chat: ChatCompletionsPayload = {
      model: "grok-4.6",
      tools: [
        {
          type: "function",
          function: { name: "read", parameters: { type: "object" } },
        },
      ],
      messages: [
        { role: "user", content: "inspect" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "private plan A",
          tool_calls: [
            {
              id: "call_a",
              type: "function",
              function: { name: "read", arguments: '{"path":"a"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_a", content: "alpha data" },
        {
          role: "assistant",
          content: "Alpha checked.",
          reasoning_content: "private plan B",
          tool_calls: [
            {
              id: "call_b",
              type: "function",
              function: { name: "read", arguments: '{"path":"b"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_b", content: "beta data" },
        {
          role: "assistant",
          content: "Both checked.",
          reasoning_content: "private final thought",
        },
        { role: "user", content: "continue" },
      ],
    }
    const ir = decodeChatRequest(chat)
    const out = encodeResponsesRequest(ir)
    expect(out.input as unknown).toEqual([
      { role: "user", content: [{ type: "input_text", text: "inspect" }] },
      {
        type: "function_call",
        call_id: "call_a",
        name: "read",
        arguments: '{"path":"a"}',
      },
      { type: "function_call_output", call_id: "call_a", output: "alpha data" },
      {
        role: "assistant",
        content: [{ type: "output_text", text: "Alpha checked." }],
      },
      {
        type: "function_call",
        call_id: "call_b",
        name: "read",
        arguments: '{"path":"b"}',
      },
      { type: "function_call_output", call_id: "call_b", output: "beta data" },
      {
        role: "assistant",
        content: [{ type: "output_text", text: "Both checked." }],
      },
      { role: "user", content: [{ type: "input_text", text: "continue" }] },
    ])
    expect(out.tools).toEqual([
      {
        type: "function",
        name: "read",
        parameters: { type: "object" },
        // Chat defaults to non-strict; the Responses request must say so
        // explicitly or the upstream would attempt strict normalization.
        strict: false,
      },
    ])
    const plan = planTranslation(ir, { wire: "responses", issuer: "target" })
    expect(plan.accepted).toBe(true)
    expect(
      plan.losses.records.map((loss) => [
        loss.feature,
        loss.action,
        lossReasonCode(loss.reason),
      ]),
    ).toEqual([
      ["unsigned_thinking", "drop", "foreign_reasoning_dropped"],
      ["unsigned_thinking", "drop", "foreign_reasoning_dropped"],
      ["unsigned_thinking", "drop", "foreign_reasoning_dropped"],
    ])
    expect(JSON.stringify(plan.losses)).not.toContain("private")
    // This policy is target-specific: a Chat target still receives its own
    // historical reasoning extensions rather than losing them globally.
    const replay = encodeChatRequest(ir, { preserveHistoricalReasoning: true })
    expect(
      replay.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.reasoning_content),
    ).toEqual(["private plan A", "private plan B", "private final thought"])
  })
})
