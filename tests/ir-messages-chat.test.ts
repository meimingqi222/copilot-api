import { describe, expect, test } from "bun:test"

import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/services/protocols/anthropic/types"
import {
  decodeChatRequest,
  decodeChatResponse,
  decodeChatStream,
  decodeMessagesRequest,
  decodeMessagesResponse,
  decodeMessagesStream,
  encodeChatRequest,
  encodeChatResponse,
  encodeChatStream,
  encodeMessagesRequest,
  encodeMessagesResponse,
  encodeMessagesStream,
} from "~/services/ir/codecs/messages-chat"
import { planTranslation } from "~/services/ir"
import { encodeResponsesRequest } from "~/services/ir/codecs/responses/request"
import { createMessagesViaChat } from "~/services/protocols/messages-via-chat"
import { LocalPayloadUnsupportedError } from "~/lib/error"

describe("Messages and Chat IR codecs", () => {
  test("a PDF never reaches a Chat executor as a malformed image", async () => {
    let called = false
    await expect(
      createMessagesViaChat({
        target: {
          upstreamModelId: "test-model",
          protocol: "openai-chat-compatible",
        },
        connection: { id: "chat", protocol: "openai-chat-compatible" },
        credential: { id: "cred" },
        payload: {
          model: "test-model",
          max_tokens: 100,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: "application/pdf",
                    data: "JVBERi0=",
                  },
                },
              ],
            },
          ],
        },
        executor: async () => {
          called = true
          throw new Error("must not dispatch")
        },
      } as unknown as Parameters<typeof createMessagesViaChat>[0]),
    ).rejects.toBeInstanceOf(LocalPayloadUnsupportedError)
    expect(called).toBe(false)
  })
  test("historical reasoning reaches Chat upstreams except those declaring they reject it", async () => {
    const sentTo = async (protocol: string) => {
      let sent: unknown
      await createMessagesViaChat({
        target: { upstreamModelId: "test-model", protocol },
        connection: { id: "chat", protocol },
        credential: { id: "cred" },
        payload: {
          model: "test-model",
          max_tokens: 100,
          messages: [
            { role: "user", content: "hi" },
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "deep thought", signature: "s" },
                { type: "text", text: "hello" },
              ],
            },
            { role: "user", content: "again" },
          ],
        },
        executor: (params: { payload: unknown }) => {
          sent = params.payload
          return Promise.resolve({
            credentialId: "cred",
            response: {
              id: "x",
              object: "chat.completion",
              created: 0,
              model: "test-model",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "ok" },
                  finish_reason: "stop",
                },
              ],
            },
          })
        },
      } as unknown as Parameters<typeof createMessagesViaChat>[0])
      return JSON.stringify(sent)
    }
    expect(await sentTo("openai-chat-compatible")).toContain("deep thought")
    // copilot-native's adapter declares `rejectsHistoricalReasoning`.
    const copilot = await sentTo("copilot-native")
    expect(copilot).toContain("hello")
    expect(copilot).not.toContain("deep thought")
  })

  test("Responses retains mixed text and tool-result order from a Messages user turn", () => {
    const request = decodeMessagesRequest({
      model: "test",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "before" },
            { type: "tool_result", tool_use_id: "a", content: "first" },
            { type: "text", text: "middle" },
            { type: "tool_result", tool_use_id: "b", content: "second" },
            { type: "text", text: "after" },
          ],
        },
      ],
    })
    expect(encodeResponsesRequest(request).input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "before" }] },
      { type: "function_call_output", call_id: "a", output: "first" },
      { role: "user", content: [{ type: "input_text", text: "middle" }] },
      { type: "function_call_output", call_id: "b", output: "second" },
      { role: "user", content: [{ type: "input_text", text: "after" }] },
    ])
  })
  test.each(["user", "tool"])(
    "PDF %s content remains a file and Chat rejects it before upstream",
    (where) => {
      const document = {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: "JVBERi0=",
        },
      }
      const request = decodeMessagesRequest({
        model: "test",
        max_tokens: 100,
        messages: [
          {
            role: "user",
            content:
              where === "user" ?
                [document]
              : [
                  {
                    type: "tool_result",
                    tool_use_id: "read",
                    content: [document],
                  },
                ],
          },
        ],
      } as unknown as AnthropicMessagesPayload)
      const chat = planTranslation(request, { wire: "chat" })
      expect(chat.accepted).toBe(false)
      expect(chat.losses.records).toContainEqual(
        expect.objectContaining({ feature: "file", action: "reject" }),
      )
      expect(planTranslation(request, { wire: "responses" }).accepted).toBe(
        true,
      )
      const wire = encodeResponsesRequest(request)
      expect(JSON.stringify(wire.input)).toContain('"type":"input_file"')
      expect(JSON.stringify(wire.input)).toContain(
        "data:application/pdf;base64,JVBERi0=",
      )
      expect(JSON.stringify(wire.input)).not.toContain("input_image")
    },
  )

  test("opaque thinking stays a sealed Messages block and unknown content never becomes empty tool calls or results", () => {
    const request = decodeMessagesRequest({
      model: "test",
      max_tokens: 100,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "redacted_thinking", data: "private-ciphertext" },
            { type: "text", text: "answer" },
          ],
        },
        {
          role: "user",
          content: [
            { type: "future_optional", data: "private-content" },
            { type: "text", text: "continue" },
          ],
        },
      ],
    } as unknown as AnthropicMessagesPayload)
    const chat = encodeChatRequest(request)
    expect(chat.messages.map((m) => m.content)).toEqual(["answer", "continue"])
    expect(JSON.stringify(chat)).not.toContain("tool_calls")
    expect(planTranslation(request, { wire: "chat" }).losses.records).toEqual([
      expect.objectContaining({
        stage: "decode",
        feature: "future_optional",
        action: "drop",
      }),
      expect.objectContaining({
        stage: "preflight",
        feature: "sealed_reasoning",
        action: "drop",
      }),
    ])
    expect(encodeMessagesRequest(request).messages[0]?.content).toEqual([
      { type: "redacted_thinking", data: "private-ciphertext" },
      { type: "text", text: "answer" },
    ])
    expect(JSON.stringify(request.decodeLosses)).not.toContain("private-")
  })

  test("document text and URLs decode, malformed documents are a local rejection", () => {
    const decode = (source: unknown) =>
      decodeMessagesRequest({
        model: "test",
        max_tokens: 100,
        messages: [{ role: "user", content: [{ type: "document", source }] }],
      } as unknown as AnthropicMessagesPayload)
    expect(
      decode({ type: "text", data: "document words" }).turns[0]?.parts,
    ).toEqual([{ type: "text", text: "document words" }])
    expect(
      decode({ type: "url", url: "https://example.com/file.pdf" }).turns[0]
        ?.parts,
    ).toEqual([
      {
        type: "file",
        source: { type: "url", url: "https://example.com/file.pdf" },
      },
    ])
    expect(() => decode({ type: "base64" })).toThrow("document")
  })
  test("Chat request decode carries max_completion_tokens, base64 files and parallel tool calls", () => {
    const request = decodeChatRequest({
      model: "gpt-test",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "read this" },
            {
              type: "file",
              file: {
                filename: "doc.pdf",
                file_data: "data:application/pdf;base64,QUJD",
              },
            },
            { type: "future_part" },
          ],
        },
      ],
      max_completion_tokens: 321,
      parallel_tool_calls: false,
      prompt_cache_key: "session-1",
    } as unknown as Parameters<typeof decodeChatRequest>[0])
    expect(request.generation?.maxOutputTokens).toBe(321)
    expect(request.generation?.parallelToolCalls).toBe(false)
    expect(request.generation?.promptCacheKey).toBe("session-1")
    expect(request.turns[0]?.parts).toEqual([
      { type: "text", text: "read this" },
      {
        type: "file",
        source: {
          type: "base64",
          mediaType: "application/pdf",
          data: "QUJD",
          name: "doc.pdf",
        },
      },
    ])
    expect(request.decodeLosses).toContainEqual(
      expect.objectContaining({
        feature: "future_part",
        action: "drop",
        reason: "content block has no equivalent on the target wire",
      }),
    )
    const encoded = encodeChatRequest(request)
    expect(encoded.max_tokens).toBe(321)
    expect(encoded.parallel_tool_calls).toBe(false)
    expect(encoded.prompt_cache_key).toBe("session-1")

    const urlFile = decodeChatRequest({
      model: "gpt-test",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "file",
              file: { file_data: "https://example.com/doc.pdf" },
            },
          ],
        },
      ],
    } as unknown as Parameters<typeof decodeChatRequest>[0])
    expect(urlFile.decodeLosses).toContainEqual(
      expect.objectContaining({
        feature: "file",
        action: "drop",
        reason: "Chat file part is not a base64 data URL",
      }),
    )
  })

  test("Messages decode records non-search server tools as decode losses", () => {
    const decode = (tool: Record<string, unknown>) =>
      decodeMessagesRequest({
        model: "claude-sonnet-4",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
        tools: [tool],
      } as unknown as AnthropicMessagesPayload)
    expect(
      decode({ type: "web_search_20250305", name: "web_search" }).decodeLosses,
    ).toBeUndefined()
    const webFetch = decode({
      type: "web_fetch_20250910",
      name: "web_fetch",
      max_uses: 2,
    })
    expect(webFetch.decodeLosses).toEqual([
      expect.objectContaining({
        path: "tools[0]",
        feature: "web_fetch_20250910_tool",
        action: "drop",
        reason: "hosted tool cannot be offered to a translated target",
      }),
    ])
    expect(
      planTranslation(webFetch, { wire: "messages" }).losses.records,
    ).toContainEqual(
      expect.objectContaining({
        stage: "decode",
        feature: "web_fetch_20250910_tool",
        action: "drop",
      }),
    )
  })

  test("forwards explicit Messages effort to Chat without a thinking block", () => {
    const payload: AnthropicMessagesPayload = {
      model: "step-5-preview",
      max_tokens: 1024,
      messages: [{ role: "user", content: "Solve the puzzle." }],
    }
    expect(
      encodeChatRequest(
        decodeMessagesRequest({
          ...payload,
          output_config: { effort: "high" },
        }),
      ).reasoning_effort,
    ).toBe("high")
    expect(
      encodeChatRequest(
        decodeMessagesRequest({
          ...payload,
          output_config: { effort: "high" },
          reasoning_effort: "low",
        }),
      ).reasoning_effort,
    ).toBe("low")
    expect(
      encodeChatRequest(decodeMessagesRequest(payload)).reasoning_effort,
    ).toBeUndefined()
  })

  test("preserves each signed thinking block independently", () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-4",
      max_tokens: 100,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "first", signature: "sig-1" },
            { type: "thinking", thinking: "second", signature: "sig-2" },
            { type: "text", text: "answer" },
          ],
        },
      ],
    }
    const ir = decodeMessagesRequest(payload)
    const chat = encodeChatRequest(ir, { preserveHistoricalReasoning: true })
    expect(chat.messages[0]?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "first", signature: "sig-1" },
      { type: "reasoning.text", text: "second", signature: "sig-2" },
    ])
    const replay = encodeMessagesRequest(decodeChatRequest(chat))
    expect(replay.messages[0]?.content).toEqual(payload.messages[0]?.content)
    delete chat.messages[0]!.reasoning_content
    const detailsOnly = encodeMessagesRequest(decodeChatRequest(chat))
    expect(detailsOnly.messages[0]?.content).toEqual(
      payload.messages[0]?.content,
    )
    const options = {
      preserveHistoricalReasoning: true,
      preserveReasoningOrder: true,
    }
    expect(encodeChatRequest(ir, options).messages[0]).toEqual({
      role: "assistant",
      content: [
        { type: "reasoning", text: "first", signature: "sig-1" },
        { type: "reasoning", text: "second", signature: "sig-2" },
        { type: "text", text: "answer" },
      ],
    })
    const part = ir.turns[0].parts[0]
    if (part.type !== "thinking") throw new Error("expected thinking fixture")
    // After editing, neither an ordered part nor a top-level alias may carry
    // the signature issued for the original text.
    ir.turns[0].parts = [
      { ...part, text: "edited" },
      { type: "text", text: "answer" },
    ]
    expect(encodeChatRequest(ir, options).messages[0]).toEqual({
      role: "assistant",
      content: [
        { type: "reasoning", text: "edited" },
        { type: "text", text: "answer" },
      ],
    })
  })

  test.each(["", " \n"])(
    "omits blank assistant text beside tools (%j)",
    (content) => {
      const messages = encodeMessagesRequest(
        decodeChatRequest({
          model: "claude",
          messages: [
            {
              role: "assistant",
              content,
              tool_calls: [
                {
                  id: "call_a",
                  type: "function",
                  function: { name: "read", arguments: '{"path":"a"}' },
                },
              ],
            },
          ],
        }),
      ).messages
      expect(messages[0]?.content).toEqual([
        { type: "tool_use", id: "call_a", name: "read", input: { path: "a" } },
      ])
      const empty = encodeMessagesRequest(
        decodeChatRequest({
          model: "claude",
          messages: [{ role: "assistant", content }],
        }),
      ).messages
      expect(empty[0]?.content).toEqual([
        { type: "text", text: "(no content)" },
      ])
    },
  )

  test("moves every tool_result image directly after its matching Chat tool message", () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-4",
      max_tokens: 100,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: [
                { type: "text", text: "first" },
                {
                  type: "image",
                  source: { type: "url", url: "https://example.test/1.png" },
                },
              ],
            },
            {
              type: "tool_result",
              tool_use_id: "call_2",
              content: [
                { type: "text", text: "second" },
                {
                  type: "image",
                  source: { type: "url", url: "https://example.test/2.png" },
                },
              ],
            },
            { type: "text", text: "compare" },
          ],
        },
      ],
    }
    const chat = encodeChatRequest(decodeMessagesRequest(payload))
    expect(chat.messages.map((message) => message.role)).toEqual([
      "tool",
      "user",
      "tool",
      "user",
      "user",
    ])
    expect(chat.messages[0]?.tool_call_id).toBe("call_1")
    expect(chat.messages[1]?.content).toEqual([
      { type: "image_url", image_url: { url: "https://example.test/1.png" } },
    ])
    expect(chat.messages[2]?.tool_call_id).toBe("call_2")
    expect(chat.messages[3]?.content).toEqual([
      { type: "image_url", image_url: { url: "https://example.test/2.png" } },
    ])
    expect(chat.messages[4]?.content).toBe("compare")
  })

  test("retains cache breakpoints and base64 images in Chat to Messages request", () => {
    const messages = encodeMessagesRequest(
      decodeChatRequest({
        model: "claude-sonnet-4",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "describe",
                cache_control: { type: "ephemeral", ttl: "1h" },
              },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,YQ==" },
              },
            ],
          },
        ],
      }),
    )
    expect(messages.messages[0]?.content).toEqual([
      {
        type: "text",
        text: "describe",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "YQ==" },
      },
    ])
  })

  test("keeps a system cache breakpoint in Messages blocks", () => {
    const messages = encodeMessagesRequest(
      decodeChatRequest({
        model: "claude-sonnet-4",
        messages: [
          {
            role: "system",
            content: [
              {
                type: "text",
                text: "instructions",
                cache_control: { type: "ephemeral", ttl: "1h" },
              },
            ],
          },
          { role: "user", content: "hi" },
        ],
      }),
    )
    expect(messages.system).toEqual([
      {
        type: "text",
        text: "instructions",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ])
  })

  test("substitutes empty input for malformed historical tool arguments", () => {
    // A truncated tool-call (finish_reason "length" mid-JSON) has no faithful
    // `tool_use.input` representation, but the replay must still go through —
    // matching encodeMessagesResponse on the response side.
    const request = decodeChatRequest({
      model: "claude-sonnet-4",
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "run", arguments: "{" },
            },
          ],
        },
      ],
    })
    const messages = encodeMessagesRequest(request).messages
    expect(messages[0]?.content).toEqual([
      { type: "tool_use", id: "call_1", name: "run", input: {} },
    ])
  })

  test("filters allowed tools and keeps named or required Chat tool choice", () => {
    const request = decodeChatRequest({
      model: "gpt-4o",
      messages: [{ role: "user", content: "run" }],
      tools: [
        { type: "function", function: { name: "one", parameters: {} } },
        { type: "function", function: { name: "two", parameters: {} } },
      ],
    })
    request.toolChoice = { type: "allowed", mode: "required", names: ["two"] }
    const required = encodeChatRequest(request)
    expect(required.tools?.map((tool) => tool.function.name)).toEqual(["two"])
    expect(required.tool_choice).toBe("required")
    request.toolChoice = { type: "tool", name: "two" }
    expect(encodeChatRequest(request).tool_choice).toEqual({
      type: "function",
      function: { name: "two" },
    })
    request.toolChoice = { type: "allowed", mode: "auto", names: [] }
    expect(encodeChatRequest(request).tools).toBeUndefined()
    expect(encodeChatRequest(request).tool_choice).toBe("none")
  })

  test("merges adjacent assistant turns and keeps signed thinking ahead of tool calls", () => {
    const messages = encodeMessagesRequest(
      decodeChatRequest({
        model: "claude-sonnet-4",
        messages: [
          {
            role: "assistant",
            content: null,
            reasoning_content: "reason",
            signature: "sig",
          },
          {
            role: "assistant",
            content: "answer",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "read", arguments: "{}" },
              },
            ],
          },
        ],
      }),
    )
    expect(messages.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "reason", signature: "sig" },
          { type: "text", text: "answer" },
          { type: "tool_use", id: "call_1", name: "read", input: {} },
        ],
      },
    ])
  })

  test("normalizes usage without counting cache twice", () => {
    const response: AnthropicResponse = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4",
      content: [
        { type: "thinking", thinking: "reason", signature: "sig" },
        { type: "text", text: "answer" },
      ],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: 5,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 2,
        output_tokens: 3,
      },
    }
    const chat = encodeChatResponse(decodeMessagesResponse(response))
    expect(chat.choices[0]?.message.reasoning_details).toBeUndefined()
    expect(chat.choices[0]?.message.signature).toBe("sig")
    expect(chat.usage).toEqual({
      prompt_tokens: 17,
      completion_tokens: 3,
      total_tokens: 20,
      prompt_tokens_details: {
        cached_tokens: 10,
        cache_creation_input_tokens: 2,
      },
    })
    const replay = encodeMessagesResponse(decodeChatResponse(chat))
    expect(replay.usage).toEqual(response.usage)
    expect(replay.content).toEqual(response.content)
  })

  test("does not duplicate details echoed by a joined reasoning alias", () => {
    const response: ChatCompletionResponse = {
      id: "chat_1",
      object: "chat.completion",
      created: 1,
      model: "claude",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "answer",
            reasoning_content: "first\n\nsecond",
            reasoning_details: [
              { text: "first", signature: "sig-1" },
              { text: "second", signature: "sig-2" },
            ],
          },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    }
    const ir = decodeChatResponse(response)
    expect(
      ir.parts
        .filter((part) => part.type === "thinking")
        .map((part) => part.text),
    ).toEqual(["first", "second"])
    expect(encodeMessagesResponse(ir).content).toEqual([
      { type: "thinking", thinking: "first", signature: "sig-1" },
      { type: "thinking", thinking: "second", signature: "sig-2" },
      { type: "text", text: "answer" },
    ])
  })

  test("preserves Chat image output and explicitly rejects unsupported Messages output", async () => {
    const ir = {
      id: "img",
      model: "gpt-5.4",
      source: { wire: "responses" as const },
      parts: [
        {
          type: "image" as const,
          source: {
            type: "base64" as const,
            mediaType: "image/png",
            data: "aGVsbG8=",
          },
        },
        { type: "text" as const, text: "here" },
        {
          type: "image" as const,
          source: {
            type: "base64" as const,
            mediaType: "image/webp",
            data: "c2Vjb25k",
          },
        },
      ],
      stop: { reason: "complete" as const },
    }
    expect(() => encodeMessagesResponse(ir)).toThrow(
      "Messages API cannot return generated images",
    )
    const chat = encodeChatResponse(ir)
    expect(chat.choices[0]?.message.content).toBe("here")
    expect(chat.choices[0]?.message.images).toEqual([
      {
        type: "image_url",
        image_url: { url: "data:image/png;base64,aGVsbG8=" },
      },
      {
        type: "image_url",
        image_url: { url: "data:image/webp;base64,c2Vjb25k" },
      },
    ])
    expect(decodeChatResponse(chat).parts).toEqual([
      ir.parts[1],
      ir.parts[0],
      ir.parts[2],
    ])
    expect(
      decodeChatRequest({
        model: ir.model,
        messages: [chat.choices[0]!.message],
      }).turns[0]?.parts,
    ).toEqual([ir.parts[1], ir.parts[0], ir.parts[2]])
    async function* source() {
      yield {
        data: JSON.stringify({
          ...chat,
          choices: [
            {
              index: 0,
              delta: chat.choices[0]!.message,
              finish_reason: "stop",
              logprobs: null,
            },
          ],
        }),
      }
    }
    const wire: Array<CopilotStreamEvent> = []
    for await (const item of encodeChatStream(decodeChatStream(source())))
      wire.push(item)
    expect(
      wire
        .filter((item) => item.data !== "[DONE]")
        .flatMap((item) =>
          (
            (JSON.parse(item.data ?? "{}").choices?.[0]?.delta.images
              ?? []) as Array<{ index: number }>
          ).map((image) => image.index),
        ),
    ).toEqual([0, 1])
    async function* replay() {
      yield* wire
    }
    const decoded = []
    for await (const item of decodeChatStream(replay())) decoded.push(item)
    expect(
      decoded.filter(
        (item) => item.type === "part_start" && item.part.type === "image",
      ),
    ).toHaveLength(2)
    expect(decoded.filter((item) => item.type === "part_delta")).toMatchObject([
      { delta: { type: "text", text: "here" } },
    ])
    const messages = []
    for await (const item of encodeMessagesStream(decodeChatStream(replay())))
      messages.push(item)
    expect(messages.at(-1)).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    })
    expect(messages.some((item) => item.type === "message_stop")).toBe(false)
  })

  test("keeps an OpenAI refusal as readable text in both response and stream", async () => {
    const response = {
      id: "chat_1",
      object: "chat.completion",
      created: 1,
      model: "gpt-test",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            refusal: "I cannot help",
          },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    } as unknown as ChatCompletionResponse
    expect(decodeChatResponse(response).parts).toEqual([
      { type: "text", text: "I cannot help" },
    ])
    async function* source() {
      yield {
        data: JSON.stringify({
          id: "chat_1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-test",
          choices: [
            { index: 0, delta: { refusal: "no" }, finish_reason: null },
          ],
        }),
      }
    }
    const events = []
    for await (const event of decodeChatStream(source())) events.push(event)
    expect(events.filter((event) => event.type === "part_delta")).toMatchObject(
      [{ delta: { type: "text", text: "no" } }],
    )
  })

  test("marks a missing Chat finish reason as unknown in IR", () => {
    const response = {
      id: "chat_1",
      object: "chat.completion",
      created: 1,
      model: "claude",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "answer" },
          finish_reason: null,
          logprobs: null,
        },
      ],
    } as unknown as ChatCompletionResponse
    expect(decodeChatResponse(response).stop?.reason).toBe("unknown")
  })

  test("streams thinking, signature, text and terminal usage through IR", async () => {
    const chunks: Array<ChatCompletionChunk> = [
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude-sonnet-4",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", reasoning_content: "thought" },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude-sonnet-4",
        choices: [
          {
            index: 0,
            delta: { signature: "sig", content: "answer" },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude-sonnet-4",
        choices: [
          { index: 0, delta: {}, finish_reason: "stop", logprobs: null },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ]
    async function* source() {
      for (const chunk of chunks) yield { data: JSON.stringify(chunk) }
      yield { data: "[DONE]" }
    }
    const events = []
    for await (const event of encodeMessagesStream(decodeChatStream(source())))
      events.push(event)
    expect(events.map((event) => event.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ])
    expect(
      events.find(
        (event) =>
          event.type === "content_block_delta"
          && event.delta.type === "signature_delta",
      ),
    ).toBeDefined()
    expect(
      events.find((event) => event.type === "message_delta")?.usage
        ?.output_tokens,
    ).toBe(2)
  })

  test("uses reasoning_details when streaming aliases are empty without echo duplication", async () => {
    const chunks: Array<ChatCompletionChunk> = [
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude",
        choices: [
          {
            index: 0,
            delta: {
              reasoning_content: "",
              reasoning_details: [{ text: "detail" }],
            },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude",
        choices: [
          {
            index: 0,
            delta: {
              reasoning_text: "alias",
              reasoning_details: [{ text: "alias" }],
            },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
      },
    ]
    async function* source() {
      for (const chunk of chunks) yield { data: JSON.stringify(chunk) }
      yield { data: "[DONE]" }
    }
    const reasoning: Array<string> = []
    for await (const event of decodeChatStream(source()))
      if (event.type === "part_delta" && event.delta.type === "thinking")
        reasoning.push(event.delta.text)
    expect(reasoning).toEqual(["detail", "alias"])
  })

  test("does not mark a truncated Chat stream as a successful Messages response", async () => {
    const chunk: ChatCompletionChunk = {
      id: "chat_1",
      object: "chat.completion.chunk",
      created: 1,
      model: "claude",
      choices: [
        {
          index: 0,
          delta: { content: "partial" },
          finish_reason: null,
          logprobs: null,
        },
      ],
    }
    async function* source() {
      yield { data: JSON.stringify(chunk) }
      yield { data: "[DONE]" }
    }
    const events = []
    for await (const event of encodeMessagesStream(decodeChatStream(source())))
      events.push(event)
    expect(events.at(-1)?.type).toBe("error")
    expect(events.some((event) => event.type === "message_stop")).toBe(false)
  })

  test("serializes interleaved Chat tool arguments into complete Messages blocks", async () => {
    let upstreamFinished = false
    async function* source() {
      const deltas = [
        {
          content: "Checking",
          tool_calls: [
            {
              index: 0,
              id: "call_a",
              type: "function",
              function: { name: "read", arguments: '{"path":' },
            },
            {
              index: 1,
              id: "call_b",
              type: "function",
              function: { name: "count", arguments: '{"limit":' },
            },
          ],
        },
        {
          tool_calls: [
            { index: 1, function: { arguments: "7}" } },
            { index: 0, function: { arguments: '"a"}' } },
          ],
        },
      ]
      for (const [i, delta] of deltas.entries())
        yield {
          data: JSON.stringify({
            id: "chat_tools",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [
              { index: 0, delta, finish_reason: i === 1 ? "tool_calls" : null },
            ],
          }),
        }
      upstreamFinished = true
    }
    const blocks: Array<{ name: string; json: string }> = []
    let current: number | undefined
    let sawEarlyArgument = false
    for await (const event of encodeMessagesStream(
      decodeChatStream(source()),
    )) {
      if (event.type === "content_block_start") {
        expect(current).toBeUndefined()
        current = event.index
        if (event.content_block.type === "tool_use")
          blocks[event.index] = { name: event.content_block.name, json: "" }
      } else if (event.type === "content_block_delta") {
        expect(current).toBe(event.index)
        if (event.delta.type === "input_json_delta") {
          blocks[event.index]!.json += event.delta.partial_json
          if (!upstreamFinished) sawEarlyArgument = true
        }
      } else if (event.type === "content_block_stop") {
        expect(current).toBe(event.index)
        current = undefined
      }
    }
    expect(current).toBeUndefined()
    expect(sawEarlyArgument).toBe(true)
    expect(
      blocks
        .filter(Boolean)
        .map((block) => ({ name: block.name, input: JSON.parse(block.json) })),
    ).toEqual([
      { name: "read", input: { path: "a" } },
      { name: "count", input: { limit: 7 } },
    ])
  })

  test("streams Mistral typed thinking chunks in order with their signature", async () => {
    const chunks: Array<ChatCompletionChunk> = [
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "mistral-large-4-0",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: [
                {
                  type: "thinking",
                  thinking: [{ type: "text", text: "deep " }],
                },
              ],
            },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "mistral-large-4-0",
        choices: [
          {
            index: 0,
            delta: {
              content: [
                {
                  type: "thinking",
                  thinking: [{ type: "text", text: "thought" }],
                  signature: "sig-m",
                },
                { type: "text", text: "answer" },
              ],
            },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "mistral-large-4-0",
        choices: [
          {
            index: 0,
            delta: { content: "!" },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
      },
    ]
    async function* source() {
      for (const chunk of chunks) yield { data: JSON.stringify(chunk) }
      yield { data: "[DONE]" }
    }
    const thinkingParts: Array<{ text: string; signature: string }> = []
    const text: Array<string> = []
    let current: { text: string; signature: string } | undefined
    for await (const event of decodeChatStream(source())) {
      if (event.type === "part_start" && event.part.type === "thinking")
        current = { text: "", signature: "" }
      else if (
        event.type === "part_delta"
        && event.delta.type === "thinking"
        && current
      )
        current.text += event.delta.text
      else if (
        event.type === "part_delta"
        && event.delta.type === "signature"
        && current
      )
        current.signature += event.delta.text
      else if (event.type === "part_delta" && event.delta.type === "text")
        text.push(event.delta.text)
      else if (event.type === "part_end" && current) {
        thinkingParts.push(current)
        current = undefined
      }
    }
    expect(thinkingParts).toEqual([
      { text: "deep thought", signature: "sig-m" },
    ])
    expect(text.join("")).toBe("answer!")
  })

  test("streams each signed reasoning_details block with its own signature", async () => {
    const chunks: Array<ChatCompletionChunk> = [
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude",
        choices: [
          {
            index: 0,
            delta: {
              reasoning_details: [
                { type: "reasoning.text", text: "first", signature: "sig-1" },
                { type: "reasoning.text", text: "second", signature: "sig-2" },
              ],
            },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_1",
        object: "chat.completion.chunk",
        created: 1,
        model: "claude",
        choices: [
          {
            index: 0,
            delta: { content: "answer" },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
      },
    ]
    async function* source() {
      for (const chunk of chunks) yield { data: JSON.stringify(chunk) }
      yield { data: "[DONE]" }
    }
    const thinkingParts: Array<{ text: string; signature: string }> = []
    let current: { text: string; signature: string } | undefined
    for await (const event of decodeChatStream(source())) {
      if (event.type === "part_start" && event.part.type === "thinking")
        current = { text: "", signature: "" }
      else if (
        event.type === "part_delta"
        && event.delta.type === "thinking"
        && current
      )
        current.text += event.delta.text
      else if (
        event.type === "part_delta"
        && event.delta.type === "signature"
        && current
      )
        current.signature += event.delta.text
      else if (event.type === "part_end" && current) {
        thinkingParts.push(current)
        current = undefined
      }
    }
    expect(thinkingParts).toEqual([
      { text: "first", signature: "sig-1" },
      { text: "second", signature: "sig-2" },
    ])
  })

  test("decodes Mistral ThinkChunk content parts in a whole Chat response", () => {
    const response = {
      id: "chat_1",
      object: "chat.completion",
      created: 1,
      model: "mistral-large-4-0",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          logprobs: null,
          message: {
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking: [
                  { type: "text", text: "deep " },
                  { type: "text", text: "thought" },
                ],
                signature: "sig-m",
              },
              { type: "text", text: "answer" },
            ],
          },
        },
      ],
    } as unknown as ChatCompletionResponse
    expect(decodeChatResponse(response).parts).toEqual([
      {
        type: "thinking",
        text: "deep thought",
        signature: "sig-m",
        signedText: "deep thought",
        source: { wire: "chat" },
      },
      { type: "text", text: "answer" },
    ])
  })

  test("preserves opaque Messages blocks without fabricating tool calls", async () => {
    const response = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 2 },
      content: [
        { type: "thinking", thinking: "hmm", signature: "sig" },
        { type: "redacted_thinking", data: "cipher" },
        { type: "future_optional", data: "x" },
        { type: "text", text: "hi" },
      ],
    } as unknown as AnthropicResponse
    const decoded = decodeMessagesResponse(response)
    expect(decoded.parts).toEqual([
      {
        type: "thinking",
        text: "hmm",
        signature: "sig",
        signedText: "hmm",
        source: { wire: "messages" },
      },
      {
        type: "thinking",
        text: "",
        sealed: {
          by: "messages",
          payload: { type: "redacted_thinking", data: "cipher" },
        },
        source: { wire: "messages" },
      },
      { type: "text", text: "hi" },
    ])
    expect(encodeMessagesResponse(decoded).content).toEqual([
      { type: "thinking", thinking: "hmm", signature: "sig" },
      { type: "redacted_thinking", data: "cipher" },
      { type: "text", text: "hi" },
    ])

    const raw = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          model: "claude",
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "redacted_thinking", data: "cipher" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "future_optional", data: "x" },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "text_delta", text: "hi" },
      },
      { type: "content_block_stop", index: 2 },
      { type: "message_stop" },
    ]
    async function* source() {
      for (const item of raw) yield { data: JSON.stringify(item) }
    }
    const parts: Array<unknown> = []
    for await (const event of decodeMessagesStream(source())) {
      if (event.type === "part_start") parts.push(event.part)
      if (event.type === "part_delta" && event.delta.type === "text")
        parts.push(event.delta.text)
    }
    expect(parts).toEqual([
      {
        type: "thinking",
        text: "",
        sealed: {
          by: "messages",
          payload: { type: "redacted_thinking", data: "cipher" },
        },
        source: { wire: "messages" },
      },
      { type: "text", text: "" },
      "hi",
    ])
  })

  test("round-trips Messages redacted_thinking only to the Messages wire and issuer", async () => {
    const response = {
      id: "msg_redacted",
      type: "message",
      role: "assistant",
      model: "claude",
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 2 },
      content: [
        { type: "redacted_thinking", data: "messages-cipher-1" },
        { type: "text", text: "visible" },
      ],
    } as unknown as AnthropicResponse
    const decoded = decodeMessagesResponse(response, { issuer: "messages-a" })
    expect(decoded.parts[0]).toEqual({
      type: "thinking",
      text: "",
      sealed: {
        by: "messages",
        issuer: "messages-a",
        payload: { type: "redacted_thinking", data: "messages-cipher-1" },
      },
      source: { wire: "messages", issuer: "messages-a" },
    })
    const request = decodeMessagesRequest({
      model: "claude",
      max_tokens: 256,
      messages: [
        { role: "user", content: "next" },
        {
          role: "assistant",
          content: [
            { type: "redacted_thinking", data: "messages-cipher-1" },
            { type: "text", text: "visible" },
          ],
        },
      ],
    } as AnthropicMessagesPayload)
    expect(request.turns[1]?.parts).toEqual(decoded.parts)
    expect(
      encodeMessagesRequest(request, { issuer: "messages-a" }).messages[1]
        ?.content,
    ).toEqual([
      { type: "redacted_thinking", data: "messages-cipher-1" },
      { type: "text", text: "visible" },
    ])
    expect(
      encodeMessagesRequest(request, { issuer: "messages-b" }).messages[1]
        ?.content,
    ).toEqual([{ type: "text", text: "visible" }])
    expect(
      planTranslation(request, { wire: "messages", issuer: "messages-b" })
        .losses.records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "sealed_reasoning",
        action: "drop",
        reason: "sealed reasoning belongs to another issuer",
      }),
    )
    expect(
      planTranslation(request, { wire: "chat", issuer: "chat-b" }).losses
        .records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "sealed_reasoning",
        action: "drop",
        reason: "sealed reasoning belongs to another wire",
      }),
    )
  })

  test("round-trips Chat encrypted reasoning only to the Chat wire and issuer", async () => {
    const sealedDetail = {
      type: "reasoning.encrypted",
      data: "chat-sealed-cipher-1",
    }
    const response = {
      id: "chat_encrypted",
      object: "chat.completion",
      created: 1,
      model: "chat-model",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          logprobs: null,
          message: {
            role: "assistant",
            content: "answer",
            reasoning_details: [sealedDetail],
          },
        },
      ],
    } as unknown as ChatCompletionResponse
    const decoded = decodeChatResponse(response, { issuer: "chat-a" })
    expect(decoded.parts).toEqual([
      {
        type: "thinking",
        text: "",
        sealed: {
          by: "chat",
          issuer: "chat-a",
          payload: sealedDetail,
        },
        source: { wire: "chat", issuer: "chat-a" },
      },
      { type: "text", text: "answer" },
    ])
    expect(encodeMessagesResponse(decoded).content).toEqual([
      { type: "text", text: "answer" },
    ])
    const chat = encodeChatResponse(decoded)
    expect(chat.choices[0]?.message.reasoning_details).toEqual([sealedDetail])
    expect(chat.choices[0]?.message).not.toHaveProperty("reasoning_content")
    const request = decodeChatRequest({
      model: "chat-model",
      messages: [chat.choices[0]!.message],
    })
    expect(request.turns[0]?.parts[0]).toEqual(decoded.parts[0])
    expect(
      encodeChatRequest(request, {
        issuer: "chat-a",
        preserveHistoricalReasoning: true,
      }).messages[0]?.reasoning_details,
    ).toEqual([sealedDetail])
    expect(
      encodeChatRequest(request, {
        issuer: "chat-b",
        preserveHistoricalReasoning: true,
      }).messages[0],
    ).not.toHaveProperty("reasoning_details")
    expect(
      planTranslation(request, { wire: "chat", issuer: "chat-b" }).losses
        .records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "sealed_reasoning",
        action: "drop",
        reason: "sealed reasoning belongs to another issuer",
      }),
    )
  })

  test("streams Chat encrypted reasoning sealed and hides it from Messages clients", async () => {
    const sealedDetail = {
      type: "reasoning.encrypted",
      data: "chat-stream-cipher-1",
    }
    const chunks = [
      {
        id: "chat_sealed",
        object: "chat.completion.chunk",
        created: 1,
        model: "chat-model",
        choices: [
          {
            index: 0,
            delta: { reasoning_details: [sealedDetail] },
            finish_reason: null,
            logprobs: null,
          },
        ],
      },
      {
        id: "chat_sealed",
        object: "chat.completion.chunk",
        created: 1,
        model: "chat-model",
        choices: [
          {
            index: 0,
            delta: { content: "answer" },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
      },
    ] as unknown as Array<ChatCompletionChunk>
    async function* source() {
      for (const chunk of chunks) yield { data: JSON.stringify(chunk) }
      yield { data: "[DONE]" }
    }
    const events = []
    for await (const event of decodeChatStream(source(), {
      issuer: "chat-stream-a",
    }))
      events.push(event)
    expect(
      events.find(
        (event) =>
          event.type === "part_start" && event.part.type === "thinking",
      ),
    ).toMatchObject({
      part: {
        type: "thinking",
        text: "",
        sealed: {
          by: "chat",
          issuer: "chat-stream-a",
          payload: sealedDetail,
        },
      },
    })
    const chatFrames = []
    for await (const frame of encodeChatStream(
      (async function* () {
        yield* events
      })(),
    ))
      chatFrames.push(frame)
    expect(
      chatFrames.flatMap((frame) => {
        if (frame.data === "[DONE]") return []
        const parsed = JSON.parse(frame.data ?? "{}") as {
          choices?: Array<{
            delta?: { reasoning_details?: Array<unknown> }
          }>
        }
        return parsed.choices?.[0]?.delta?.reasoning_details ?? []
      }),
    ).toEqual([sealedDetail])
    const messages = []
    for await (const frame of encodeMessagesStream(
      (async function* () {
        yield* events
      })(),
    ))
      messages.push(frame)
    expect(
      messages
        .filter((frame) => frame.type === "content_block_start")
        .map(
          (frame) =>
            (frame.content_block as { type?: string } | undefined)?.type,
        ),
    ).toEqual(["text"])
  })

  test("streams Messages tool call to Chat chunks with stable tool index", async () => {
    const raw = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          model: "claude",
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "call_1",
          name: "read",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '"x"}' },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 4 },
      },
      { type: "message_stop" },
    ]
    async function* source() {
      for (const item of raw) yield { data: JSON.stringify(item) }
    }
    const frames = []
    for await (const frame of encodeChatStream(decodeMessagesStream(source())))
      frames.push(frame.data)
    const chunks = frames
      .slice(0, -1)
      .map((frame) => JSON.parse(frame ?? "") as ChatCompletionChunk)
    expect(
      chunks
        .flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? [])
        .map((call) => call.index),
    ).toEqual([0, 0, 0])
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe("tool_calls")
    expect(frames.at(-1)).toBe("[DONE]")
  })

  test("keeps Chat tool strict, store, metadata and reasoning in the IR", () => {
    const request = decodeChatRequest({
      model: "gpt-test",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            parameters: { type: "object" },
            strict: false,
          },
        },
        {
          type: "function",
          function: { name: "other", parameters: { type: "object" } },
        },
      ],
      store: false,
      metadata: { trace: "t1" },
      thinking: { type: "enabled", budget_tokens: 1024 },
      reasoning: { effort: "high" },
    } as unknown as Parameters<typeof decodeChatRequest>[0])
    expect(request.tools?.[0]).toMatchObject({ name: "lookup", strict: false })
    // Chat's omitted strict defaults to non-strict; carry that explicitly.
    expect(request.tools?.[1]).toMatchObject({ name: "other", strict: false })
    expect(request.generation).toMatchObject({
      store: false,
      metadata: { trace: "t1" },
      reasoning: { mode: "enabled", budgetTokens: 1024, effort: "high" },
    })
    const chat = encodeChatRequest(request)
    expect(chat.tools?.[0]?.function.strict).toBe(false)
    expect(chat.store).toBe(false)
    expect(chat.metadata).toEqual({ trace: "t1" })
    expect(chat.reasoning_effort).toBe("high")
    const responses = encodeResponsesRequest(request)
    expect(responses.tools?.[0]).toMatchObject({
      name: "lookup",
      strict: false,
    })
    expect(responses.store).toBe(false)
    expect(responses.metadata).toEqual({ trace: "t1" })
  })
})
