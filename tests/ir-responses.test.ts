import { describe, expect, spyOn, test } from "bun:test"

import type { ChatCompletionChunk } from "~/services/protocols/chat/types"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"
import type { RequestExecutionContext } from "~/services/providers/runtime"
import { chunkFromText, doneChunk } from "~/services/windsurf/chunk-builders"
import type { WindsurfStreamEvent } from "~/services/windsurf/collect-response"
import type { RequestIR, StreamEvent } from "~/services/ir/types"

import { planTranslation } from "~/services/ir"
import {
  encodeChatRequest,
  encodeMessagesRequest,
} from "~/services/ir/codecs/messages-chat/request"
import { encodeChatStream } from "~/services/ir/codecs/messages-chat/stream"
import {
  decodeResponsesRequest,
  encodeResponsesRequest,
} from "~/services/ir/codecs/responses/request"
import {
  decodeResponsesResult,
  encodeResponsesResult,
} from "~/services/ir/codecs/responses/result"
import {
  decodeResponsesStream,
  encodeResponsesStream,
} from "~/services/ir/codecs/responses/stream"
import { createResponsesViaChat } from "~/services/protocols/responses-via-chat"
import { CustomToolInputDecoder } from "~/services/ir/codecs/responses/custom-tool-input"
import { customToolInputPrefix } from "~/services/ir/codecs/responses/custom-tool"
import { planResponsesContinuation } from "~/services/protocols/openai-responses-continuation"
import { createTranslatedCall } from "~/services/protocols/wire-pairs"
import { clearStatelessTranscriptsByExecutionId } from "~/services/protocols/openai-responses-transcript"
import { encodeMessagesResponse } from "~/services/ir/codecs/messages-chat/response"
import {
  decodeMessagesStream,
  encodeMessagesStream,
} from "~/services/ir/codecs/messages-chat/stream"

function payload(
  input: unknown,
  extra: Record<string, unknown> = {},
): ResponsesPayload {
  return { model: "test-model", input, ...extra } as ResponsesPayload
}

test("Responses encoded terminal type agrees with status, including quiet truncation", async () => {
  for (const ending of [
    "eof",
    "incomplete",
    "failed",
    "completed",
    "max_tokens",
  ] as const) {
    const events: StreamEvent[] = [
      {
        type: "message_start",
        id: "terminal-test",
        model: "test-model",
        source: { wire: "chat" },
      },
    ]
    if (ending !== "eof")
      events.push({
        type: "message_end",
        status: ending === "max_tokens" ? undefined : ending,
        stop: {
          reason:
            ending === "max_tokens" ? "max_tokens"
            : ending === "completed" ? "complete"
            : "incomplete",
        },
      })
    const encoded = []
    for await (const frame of encodeResponsesStream(
      (async function* () {
        yield* events
      })(),
    ))
      encoded.push(
        JSON.parse(String(frame.data)) as {
          type: string
          response?: { status: string }
        },
      )
    const status =
      ending === "eof" || ending === "max_tokens" ? "incomplete" : ending
    expect(encoded.at(-1)?.response?.status).toBe(status)
    expect(encoded.at(-1)?.type).toBe(`response.${status}`)
  }
})

describe("Responses IR request codec", () => {
  test("consecutive reasoning blocks survive DeepSeek Messages replay without crossing boundaries", () => {
    const thought = (text: string) => ({
      type: "reasoning",
      summary: [],
      content: [{ type: "reasoning_text", text }],
    })
    const request = decodeResponsesRequest(
      payload([
        { role: "user", content: "inspect" },
        thought("first thought"),
        thought("second distinct thought"),
        thought(""),
        { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "data" },
        thought("discard before user"),
        thought("discard too"),
        { role: "user", content: "next" },
        thought("discard before tool output"),
        { type: "function_call_output", call_id: "c1", output: "later data" },
        thought("discard before instruction"),
        { role: "developer", content: "updated rules" },
        thought("third thought"),
        { type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
      ]),
    )
    const translated = encodeMessagesRequest(request, {
      replayReasoningText: true,
    })
    expect(
      translated.messages
        .filter((turn) => turn.role === "assistant")
        .map((turn) => turn.content),
    ).toEqual([
      [
        { type: "thinking", thinking: "first thought" },
        { type: "thinking", thinking: "second distinct thought" },
        { type: "tool_use", id: "c1", name: "read", input: {} },
      ],
      [
        { type: "thinking", thinking: "third thought" },
        { type: "tool_use", id: "c2", name: "read", input: {} },
      ],
    ])
    expect(JSON.stringify(translated)).not.toContain("discard")
    expect(
      encodeResponsesRequest(request, { replayReasoningText: true }).input,
    ).toEqual(
      expect.arrayContaining([
        thought("first thought"),
        thought("second distinct thought"),
        thought("third thought"),
      ]),
    )
  })

  test("native reasoning replay stays native; foreign signed thinking never becomes prose or ciphertext", () => {
    const input: ResponsesPayload["input"] = [
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "native summary" }],
        encrypted_content: "opaque-native-state",
      },
      {
        type: "function_call",
        call_id: "call_native",
        name: "read",
        arguments: "{}",
      },
      { type: "function_call_output", call_id: "call_native", output: "data" },
    ]
    const native = decodeResponsesRequest(payload(input))
    native.source.issuer = "native-connection"
    expect(encodeResponsesRequest(native).input as unknown).toEqual(input)
    expect(
      encodeResponsesRequest(native, { replayReasoningText: true }).input,
    ).toEqual([
      {
        type: "reasoning",
        summary: [],
        content: [{ type: "reasoning_text", text: "native summary" }],
      },
      ...input.slice(1),
    ])
    expect(
      planTranslation(native, {
        wire: "responses",
        issuer: "native-connection",
      }).losses.records,
    ).toEqual([])
    const foreign = structuredClone(native)
    const thinking = foreign.turns[0].parts[0]
    if (thinking.type !== "thinking")
      throw new Error("expected thinking fixture")
    thinking.source = { wire: "messages", issuer: "other-connection" }
    thinking.signature = "anthropic-signature"
    thinking.signedText = thinking.text
    expect(encodeResponsesRequest(foreign).input as unknown).toEqual(
      input.slice(1),
    )
    expect(
      planTranslation(foreign, {
        wire: "responses",
        issuer: "native-connection",
      }).losses.records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "signed_thinking",
        action: "drop",
        reason: "Responses cannot replay historical thinking from another wire",
      }),
    )
  })

  test("Responses encrypted reasoning replays only to the same Responses issuer", () => {
    const reasoning = {
      id: "rs_issuer_1",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "private thought" }],
      encrypted_content: "responses-cipher-issuer-1",
      status: "completed",
    }
    const result = decodeResponsesResult(
      {
        id: "resp_issuer",
        model: "gpt-responses",
        status: "completed",
        output: [
          reasoning,
          { type: "message", role: "assistant", content: [] },
        ],
      } as unknown as ResponsesResponse,
      { issuer: "responses-a" },
    )
    expect(result.parts[0]).toEqual({
      type: "thinking",
      text: "private thought",
      id: "rs_issuer_1",
      sealed: {
        by: "responses",
        issuer: "responses-a",
        payload: reasoning,
      },
      source: {
        wire: "responses",
        model: "gpt-responses",
        issuer: "responses-a",
      },
    })
    expect(encodeResponsesResult(result).output?.[0]).toEqual(
      reasoning as never,
    )
    const echoed = decodeResponsesRequest(
      payload([
        reasoning,
        {
          type: "function_call",
          call_id: "call_issuer_replay",
          name: "read",
          arguments: "{}",
        },
      ]),
    )
    expect(echoed.turns[0]?.parts[0]).toMatchObject({
      type: "thinking",
      sealed: {
        by: "responses",
        issuer: "responses-a",
        payload: reasoning,
      },
    })
    const request: RequestIR = {
      model: "gpt-responses",
      source: { wire: "responses" },
      instructions: [],
      turns: [
        { role: "user", parts: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          parts: result.parts,
          source: {
            wire: "responses",
            model: "gpt-responses",
            issuer: "responses-a",
          },
        },
      ],
    }
    expect(
      encodeResponsesRequest(request, { issuer: "responses-a" }).input,
    ).toContainEqual(reasoning as never)
    expect(
      encodeResponsesRequest(request, { issuer: "responses-b" }).input,
    ).not.toContainEqual(reasoning as never)
    expect(
      planTranslation(request, { wire: "responses", issuer: "responses-b" })
        .losses.records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "sealed_reasoning",
        action: "drop",
        reason: "sealed reasoning belongs to another issuer",
      }),
    )
  })

  test("hosted tool dropping cannot weaken a required or named tool contract", () => {
    for (const choice of ["required", { type: "function", name: "hosted" }])
      expect(() =>
        decodeResponsesRequest(
          payload("hello", {
            tools: [{ type: "mcp", name: "hosted" }],
            tool_choice: choice,
          }),
        ),
      ).toThrow("tool")
  })
  test("lifts developer-role Lite tools and unwraps functions namespace consistently", () => {
    const request = decodeResponsesRequest(
      payload(
        [
          {
            type: "additional_tools",
            role: "developer",
            tools: [
              {
                type: "namespace",
                name: "functions",
                tools: [{ type: "custom", name: "apply_patch" }],
              },
            ],
          },
          { role: "user", content: "edit" },
          {
            type: "custom_tool_call",
            call_id: "patch",
            namespace: "functions",
            name: "apply_patch",
            input: "patch text",
          },
          { type: "custom_tool_call_output", call_id: "patch", output: "ok" },
        ],
        {
          tool_choice: {
            type: "custom",
            namespace: "functions",
            name: "apply_patch",
          },
        },
      ),
    )
    expect(request.tools?.map((tool) => tool.name)).toEqual(["apply_patch"])
    expect(request.instructions).toEqual([])
    expect(request.toolChoice).toEqual({ type: "tool", name: "apply_patch" })
    expect(request.turns[1]?.parts[0]).toMatchObject({
      type: "tool_call",
      name: "apply_patch",
    })
    expect(encodeChatRequest(request).tool_choice).toEqual({
      type: "function",
      function: { name: "apply_patch" },
    })
  })

  test("client tool search restores discovered tools, history and response kinds", async () => {
    const request = decodeResponsesRequest(
      payload(
        [
          {
            type: "tool_search_call",
            call_id: "search",
            arguments: { query: "repo" },
          },
          {
            type: "tool_search_output",
            call_id: "search",
            tools: [
              {
                type: "namespace",
                name: "repo",
                tools: [
                  {
                    type: "function",
                    name: "read",
                    parameters: { type: "object" },
                  },
                ],
              },
            ],
          },
          { role: "user", content: "read now" },
        ],
        {
          tools: [
            {
              type: "tool_search",
              execution: "client",
              parameters: {
                type: "object",
                properties: { query: { type: "string" } },
              },
            },
          ],
          tool_choice: { type: "tool_search" },
        },
      ),
    )
    expect(request.tools?.map((tool) => tool.name)).toEqual([
      "tool_search",
      "repo__read",
    ])
    expect(request.turns[1]?.parts[0]).toMatchObject({
      type: "tool_result",
      callId: "search",
      content: [
        {
          type: "text",
          text: "These tools are now available to call: repo__read",
        },
      ],
    })
    const part = {
      type: "tool_call" as const,
      id: "search2",
      name: "tool_search",
      arguments: '{"query":"next"}',
    }
    const result = encodeResponsesResult(
      {
        id: "search-response",
        model: "test-model",
        source: { wire: "chat" },
        parts: [part],
      },
      request,
    )
    expect(result.output?.[0]).toMatchObject({
      type: "tool_search_call",
      execution: "client",
      call_id: "search2",
      arguments: { query: "next" },
    })
    const wire = []
    for await (const event of encodeResponsesStream(
      (async function* (): AsyncIterable<StreamEvent> {
        yield {
          type: "message_start",
          id: "r",
          model: "test-model",
          source: { wire: "chat" },
        }
        yield {
          type: "part_start",
          partId: "s",
          index: 0,
          part: { ...part, arguments: "" },
        }
        yield {
          type: "part_delta",
          partId: "s",
          index: 0,
          delta: { type: "tool_arguments", text: part.arguments },
        }
        yield { type: "part_end", partId: "s", index: 0 }
        yield {
          type: "message_end",
          stop: { reason: "tool_calls" },
          status: "completed",
        }
      })(),
      request,
    ))
      wire.push(JSON.parse(String(event.data)) as Record<string, unknown>)
    expect(wire.map((e) => e.type)).not.toContain(
      "response.function_call_arguments.delta",
    )
    // One minted `tsc_` id from added through the terminal snapshot; the
    // client still resolves the call by `call_id`.
    expect(wire).toContainEqual(
      expect.objectContaining({
        type: "response.output_item.done",
        item: expect.objectContaining({
          type: "tool_search_call",
          id: "tsc_r_0",
          arguments: { query: "next" },
        }),
      }),
    )
  })

  test("Codex compatibility keeps effort, agent messages and late instructions in order", () => {
    const request = decodeResponsesRequest(
      payload(
        [
          { role: "developer", content: "initial" },
          { role: "user", content: "first" },
          { role: "developer", content: "changed world" },
          { type: "configuration_update", reasoning: { effort: "xhigh" } },
          {
            type: "reasoning",
            summary: [],
            content: [{ type: "reasoning_text", text: "thought" }],
          },
          { role: "assistant", content: "answer" },
          { type: "agent_message", content: "task" },
        ],
        { reasoning: { effort: "low", summary: "auto" } },
      ),
    )
    expect(request.generation?.reasoning).toMatchObject({
      effort: "xhigh",
      summary: "auto",
    })
    expect(request.instructions).toHaveLength(1)
    expect(request.turns.map((turn) => turn.role)).toEqual([
      "user",
      "user",
      "assistant",
      "user",
    ])
    expect(request.turns[1]?.parts[0]).toEqual({
      type: "text",
      text: "<system-reminder>\nchanged world\n</system-reminder>",
    })
    expect(request.turns[2]?.parts[0]).toMatchObject({
      type: "thinking",
      text: "thought",
    })
  })

  test("decode losses report dropped Codex history and hosted tools without their contents", () => {
    const request = decodeResponsesRequest(
      payload(
        [
          { type: "compaction", encrypted_content: "private-ciphertext" },
          { type: "item_reference", id: "private-id" },
          {
            role: "user",
            content: [
              { type: "input_text", text: "hi" },
              { type: "future_optional", data: "private-data" },
            ],
          },
        ],
        {
          tools: [{ type: "file_search", vector_store_ids: ["private-store"] }],
        },
      ),
    )
    const plan = planTranslation(request, { wire: "chat" })
    expect(plan.accepted).toBe(true)
    expect(
      plan.losses.records
        .filter((r) => r.stage === "decode")
        .map((r) => r.feature),
    ).toEqual([
      "compaction",
      "item_reference",
      "future_optional",
      "file_search_tool",
    ])
    expect(JSON.stringify(plan.losses)).not.toContain("private-")
    expect(() =>
      decodeResponsesRequest(payload([{ type: "compaction_trigger" }])),
    ).toThrow("compaction_trigger")
    expect(() =>
      decodeResponsesRequest(payload([{ type: "function_call" }])),
    ).toThrow("Malformed")
  })
  test("encodes boolean search intent and respects explicit opt-out", () => {
    const request = decodeResponsesRequest(payload("hello"))
    request.generation = { webSearch: true }
    expect(encodeResponsesRequest(request).tools).toEqual([
      { type: "web_search" },
    ])
    request.generation = {
      webSearch: false,
      webSearchOptions: { allowedDomains: ["example.com"] },
    }
    expect(encodeResponsesRequest(request).tools).toBeUndefined()
  })

  test("retains namespace mapping and rejects unknown allowed tool names", () => {
    const request = decodeResponsesRequest(
      payload("hello", {
        tools: [
          {
            type: "namespace",
            name: "repo",
            tools: [{ type: "function", name: "search", parameters: {} }],
          },
        ],
        tool_choice: {
          type: "allowed_tools",
          mode: "auto",
          tools: [{ type: "function", namespace: "repo", name: "missing" }],
        },
      }),
    )
    expect(request.tools?.[0]).toMatchObject({
      name: "repo__search",
      namespace: "repo",
      originalName: "search",
    })
    expect(request.toolChoice).toEqual({
      type: "allowed",
      mode: "auto",
      names: ["repo__missing"],
    })
    expect(planTranslation(request, { wire: "chat" }).accepted).toBe(false)
  })

  test("flattens long namespace tool names within the Chat limit", () => {
    const request = decodeResponsesRequest(
      payload("hello", {
        tools: [
          {
            type: "namespace",
            name: "very_long_namespace_name_for_repository_tools",
            tools: [
              {
                type: "function",
                name: "very_long_search_tool_name_for_all_projects",
                parameters: {},
              },
            ],
          },
        ],
      }),
    )
    expect(request.tools?.[0]?.name.length).toBeLessThanOrEqual(64)
    expect(request.tools?.[0]?.originalName).toBe(
      "very_long_search_tool_name_for_all_projects",
    )
  })

  test("allowed_tools filters Chat tools before required mode is applied", () => {
    const request = decodeResponsesRequest(
      payload("hello", {
        tools: [
          { type: "function", name: "one", parameters: {} },
          { type: "function", name: "two", parameters: {} },
        ],
        tool_choice: {
          type: "allowed_tools",
          mode: "required",
          tools: [{ type: "function", name: "two" }],
        },
      }),
    )
    const plan = planTranslation(request, { wire: "chat" })
    expect(plan.accepted).toBe(true)
    const chat = encodeChatRequest(request)
    expect(chat.tools?.map((tool) => tool.function.name)).toEqual(["two"])
    expect(chat.tool_choice).toBe("required")
  })

  test("reasoning does not cross a user or tool-result boundary", () => {
    const request = decodeResponsesRequest(
      payload([
        { type: "reasoning", summary: [{ type: "summary_text", text: "old" }] },
        { role: "user", content: "next" },
        {
          type: "function_call",
          call_id: "c1",
          name: "lookup",
          arguments: "{}",
        },
      ]),
    )
    expect(request.turns[1]?.parts).toEqual([
      { type: "tool_call", id: "c1", name: "lookup", arguments: "{}" },
    ])
  })

  test("encodes image tool results and namespace calls as structured Responses items", () => {
    const request: RequestIR = {
      model: "test-model",
      source: { wire: "responses" },
      instructions: [],
      turns: [
        {
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "c1",
              name: "repo__search",
              originalName: "search",
              namespace: "repo",
              arguments: "{}",
            },
          ],
        },
        {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              callId: "c1",
              content: [
                {
                  type: "image",
                  source: { type: "url", url: "https://example.com/image.png" },
                },
              ],
            },
          ],
        },
      ],
    }
    const encoded = encodeResponsesRequest(request) as unknown as {
      input: Array<Record<string, unknown>>
    }
    expect(encoded.input[0]).toMatchObject({
      type: "function_call",
      call_id: "c1",
      name: "search",
      namespace: "repo",
    })
    expect(encoded.input[1]).toMatchObject({
      type: "function_call_output",
      call_id: "c1",
      output: [
        { type: "input_image", image_url: "https://example.com/image.png" },
      ],
    })
  })

  test("rejects non-portable file URLs before calling a Chat upstream", async () => {
    let called = false
    await expect(
      createResponsesViaChat({
        target: {
          upstreamModelId: "test-model",
          protocol: "openai-chat-compatible",
        },
        connection: { id: "conn" },
        credential: { id: "cred" },
        payload: payload([
          {
            role: "user",
            content: [
              { type: "input_file", file_url: "https://example.com/file.pdf" },
            ],
          },
        ]),
        executor: async () => {
          called = true
          throw new Error("must not call upstream")
        },
      } as unknown as Parameters<typeof createResponsesViaChat>[0]),
    ).rejects.toThrow("target cannot receive file content")
    expect(called).toBe(false)
  })

  test("a base64 PDF reaches only a Chat upstream that accepts files", async () => {
    const pdf = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n%%EOF").toString("base64")}`
    const sentTo = async (protocol: string) => {
      let sent: unknown
      await createResponsesViaChat({
        target: { upstreamModelId: "test-model", protocol },
        connection: { id: "conn", protocol },
        credential: { id: "cred" },
        payload: payload([
          {
            role: "user",
            content: [
              { type: "input_text", text: "Summarize" },
              { type: "input_file", filename: "a.pdf", file_data: pdf },
            ],
          },
        ]),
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
      } as unknown as Parameters<typeof createResponsesViaChat>[0])
      return sent as { messages: Array<{ content: unknown }> }
    }
    const sent = await sentTo("gemini-app-native")
    expect(sent.messages.at(-1)!.content).toContainEqual({
      type: "file",
      file: { file_data: pdf, filename: "a.pdf" },
    })
    await expect(sentTo("openai-chat-compatible")).rejects.toThrow(
      "target cannot receive file content",
    )
  })
})

describe("Responses IR result and stream codec", () => {
  test.each(
    ["output_item.done", "completed", "empty_done_completed"].flatMap(
      (completion) =>
        ["reasoning_text", "summary_text"].flatMap((format) =>
          [false, true].flatMap((deltaIndexed) =>
            [false, true].map((doneIndexed) => ({
              completion,
              format,
              deltaIndexed,
              doneIndexed,
            })),
          ),
        ),
    ),
  )(
    "reasoning snapshots recover per-item suffixes and terminal-only blocks ($completion $format deltaIndexed=$deltaIndexed doneIndexed=$doneIndexed)",
    async ({ completion, format, deltaIndexed, doneIndexed }) => {
      for (const prefix of ["", "first ", "first thought"]) {
        const reasoning = (id: string, text: string) => ({
          type: "reasoning",
          id,
          summary:
            format === "summary_text" ? [{ type: "summary_text", text }] : [],
          ...(format === "reasoning_text" && {
            content: [{ type: "reasoning_text", text }],
          }),
        })
        const frames = [
          ...(deltaIndexed ?
            [
              {
                type: "response.output_item.added",
                output_index: 0,
                item: reasoning("rs_first", ""),
              },
            ]
          : []),
          {
            type:
              format === "reasoning_text" ?
                "response.reasoning_text.delta"
              : "response.reasoning_summary_text.delta",
            ...(deltaIndexed && { output_index: 0 }),
            delta: prefix,
          },
          ...(completion !== "completed" ?
            Array.from({ length: 2 }, () => ({
              type: "response.output_item.done",
              ...(doneIndexed && { output_index: 0 }),
              item: reasoning(
                "rs_first",
                completion === "empty_done_completed" ? "" : "first thought",
              ),
            }))
          : []),
          {
            type: "response.completed",
            response: {
              id: "r",
              model: "deepseek-flash",
              status: "completed",
              output: [
                reasoning("rs_first", "first thought"),
                reasoning("rs_second", "second distinct thought"),
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "visible answer" }],
                },
              ],
            },
          },
        ]
        const parts = new Map<string, string>()
        let text = ""
        const ended = new Set<string>()
        const indices = new Set<number>()
        for await (const event of decodeResponsesStream(
          (async function* () {
            for (const frame of frames) yield { data: JSON.stringify(frame) }
          })(),
          "deepseek-flash",
        )) {
          if (event.type === "part_start" && event.part.type === "thinking") {
            expect(indices.has(event.index)).toBe(false)
            indices.add(event.index)
            parts.set(event.partId, event.part.text)
          }
          if (event.type === "part_delta" && event.delta.type === "thinking") {
            expect(ended.has(event.partId)).toBe(false)
            parts.set(
              event.partId,
              (parts.get(event.partId) ?? "") + event.delta.text,
            )
          }
          if (event.type === "part_delta" && event.delta.type === "text")
            text += event.delta.text
          if (event.type === "part_end") {
            expect(ended.has(event.partId)).toBe(false)
            ended.add(event.partId)
          }
        }
        expect([...parts.values()]).toEqual([
          "first thought",
          "second distinct thought",
        ])
        expect(text).toBe("visible answer")
        expect(ended.size).toBe(3)
      }
    },
  )

  test("interleaved unindexed reasoning retains each identity through repeated completion", async () => {
    const items = Array.from({ length: 64 }, (_, index) => ({
      type: "reasoning",
      id: `rs_${index}`,
      summary: [{ type: "summary_text", text: `start-${index}:end-${index}` }],
    }))
    const frames: Array<Record<string, unknown>> = items.map(
      (item, output_index) => ({
        type: "response.output_item.added",
        output_index,
        item: { ...item, summary: [] },
      }),
    )
    for (const prefix of [true, false]) {
      for (const [index, item] of [...items.entries()].reverse()) {
        frames.push({
          type: "response.reasoning_summary_text.delta",
          item_id: item.id,
          delta: prefix ? `start-${index}` : `:end-${index}`,
        })
      }
    }
    for (const item of items.toReversed()) {
      frames.push({ type: "response.output_item.done", item })
      frames.push({ type: "response.output_item.done", item })
    }
    frames.push({
      type: "response.completed",
      response: {
        id: "r",
        model: "m",
        output: [
          ...items,
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "visible answer" }],
          },
        ],
      },
    })
    const parts = new Map<string, string>()
    const ended = new Set<string>()
    let text = ""
    for await (const event of decodeResponsesStream(
      (async function* () {
        for (const frame of frames) yield { data: JSON.stringify(frame) }
      })(),
      "m",
    )) {
      if (event.type === "part_delta" && event.delta.type === "thinking") {
        expect(ended.has(event.partId)).toBe(false)
        parts.set(
          event.partId,
          (parts.get(event.partId) ?? "") + event.delta.text,
        )
      }
      if (event.type === "part_delta" && event.delta.type === "text")
        text += event.delta.text
      if (event.type === "part_end") {
        expect(ended.has(event.partId)).toBe(false)
        ended.add(event.partId)
      }
    }
    expect(parts.size).toBe(64)
    for (let index = 0; index < 64; index++)
      expect(parts.get(`rs_${index}`)).toBe(`start-${index}:end-${index}`)
    expect(text).toBe("visible answer")
    expect(ended.size).toBe(65)
  })

  test.each(["added", "delta", "done"])(
    "reasoning IDs match unindexed events without merging equal thoughts or hiding text (mode=%s)",
    async (mode) => {
      const thought = (id: string, text: string) => ({
        type: "reasoning",
        id,
        summary: [{ type: "summary_text", text }],
      })
      const first = thought("rs_first", "shared thought")
      const second = thought("rs_second", "shared thought")
      const frames = [
        ...(mode === "added" ?
          [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: thought("rs_first", ""),
            },
            {
              type: "response.output_item.added",
              output_index: 2,
              item: thought("rs_second", ""),
            },
          ]
        : []),
        ...(mode !== "done" ?
          [
            {
              type: "response.reasoning_summary_text.delta",
              item_id: "rs_second",
              delta: "shared thought",
            },
          ]
        : []),
        {
          type: "response.reasoning_summary_text.delta",
          item_id: "rs_first",
          delta: "shared thought",
        },
        { type: "response.output_item.done", item: second },
        { type: "response.output_item.done", item: first },
        { type: "response.output_item.done", item: first },
        {
          type: "response.completed",
          response: {
            id: "r",
            model: "deepseek-flash",
            output: [
              first,
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "visible answer" }],
              },
              second,
            ],
          },
        },
      ]
      let reasoning = ""
      let text = ""
      for await (const event of encodeChatStream(
        decodeResponsesStream(
          (async function* () {
            for (const frame of frames) yield { data: JSON.stringify(frame) }
          })(),
          "deepseek-flash",
        ),
      )) {
        if (!event.data || event.data === "[DONE]") continue
        const chunk = JSON.parse(event.data) as ChatCompletionChunk
        for (const { delta } of chunk.choices) {
          reasoning += delta.reasoning_content ?? ""
          text += typeof delta.content === "string" ? delta.content : ""
        }
      }
      expect(reasoning).toBe("shared thoughtshared thought")
      expect(text).toBe("visible answer")
    },
  )

  test.each(["delta", "done"])(
    "recovers reasoning with only %s events, without duplicate parts",
    async (mode) => {
      const item = {
        type: "reasoning",
        id: "rs",
        content: [{ type: "reasoning_text", text: "first thought" }],
      }
      const frames = [
        ...(mode === "delta" ?
          [
            {
              type: "response.reasoning_text.delta",
              output_index: 0,
              delta: "first ",
            },
          ]
        : []),
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "r",
            model: "deepseek-flash",
            output: [
              item,
              {
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "second thought" }],
              },
            ],
          },
        },
      ]
      const events: StreamEvent[] = []
      for await (const event of decodeResponsesStream(
        (async function* () {
          for (const frame of frames) yield { data: JSON.stringify(frame) }
        })(),
        "deepseek-flash",
      ))
        events.push(event)
      expect(
        events
          .filter((event) => event.type === "part_start")
          .map((event) => event.index),
      ).toEqual([0, 1])
      expect(
        events
          .filter((event) => event.type === "part_end")
          .map((event) => event.index),
      ).toEqual([0, 1])
      expect(
        events
          .flatMap((event) =>
            event.type === "part_delta" && event.delta.type === "thinking" ?
              [event.delta.text]
            : [],
          )
          .join(""),
      ).toBe("first thoughtsecond thought")
    },
  )

  test.each([false, true])(
    "rejects a reasoning snapshot that contradicts already streamed text (closed=%s)",
    async (closed) => {
      const frames = [
        {
          type: "response.reasoning_text.delta",
          output_index: 0,
          delta: "first thought",
        },
        ...(closed ?
          [
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "first thought" }],
              },
            },
          ]
        : []),
        {
          type: "response.completed",
          response: {
            id: "r",
            model: "deepseek-flash",
            output: [
              {
                type: "reasoning",
                content: [
                  { type: "reasoning_text", text: "different thought" },
                ],
              },
            ],
          },
        },
      ]
      const consume = async () => {
        for await (const event of decodeResponsesStream(
          (async function* () {
            for (const frame of frames) yield { data: JSON.stringify(frame) }
          })(),
          "deepseek-flash",
        ))
          void event
      }
      await expect(consume()).rejects.toThrow(
        "reasoning changed after being streamed",
      )
    },
  )

  // A live delta is already visible to the caller. Keep that channel for the
  // item, even if a later snapshot also includes a different representation.
  test.each(["text", "summary_text"])(
    "dual reasoning streams keep only the first nonempty channel (%s)",
    async (first) => {
      const item = {
        id: "rs_dual",
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "full thought" }],
        summary: [{ type: "summary_text", text: "short note" }],
      }
      const delta = (name: string, text: string) => ({
        type: `response.reasoning_${name}.delta`,
        output_index: 0,
        item_id: item.id,
        delta: text,
      })
      const other = first === "text" ? "summary_text" : "text"
      const frames = [
        delta(other, ""),
        delta(first, first === "text" ? "full " : "short "),
        delta(other, first === "text" ? "short note" : "full thought"),
        { type: "response.output_item.done", output_index: 0, item },
        delta(other, "late duplicate"),
        {
          type: "response.completed",
          response: {
            id: "r",
            model: "deepseek",
            status: "completed",
            output: [item],
          },
        },
      ]
      let text = ""
      for await (const event of decodeResponsesStream(
        (async function* () {
          for (const frame of frames) yield { data: JSON.stringify(frame) }
        })(),
        "deepseek",
      )) {
        if (event.type === "part_delta" && event.delta.type === "thinking")
          text += event.delta.text
      }
      expect(
        text,
        "Do not append the other channel or lose the streamed prefix",
      ).toBe(first === "text" ? "full thought" : "short note")
    },
  )

  test("DeepSeek reasoning_text streams before the terminal snapshot without duplication", async () => {
    const iterator = decodeResponsesStream(
      (async function* () {
        yield {
          data: JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "reasoning", id: "r", summary: [], content: [] },
          }),
        }
        yield {
          data: JSON.stringify({
            type: "response.reasoning_text.delta",
            output_index: 0,
            delta: "early thought",
          }),
        }
        yield {
          data: JSON.stringify({
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "reasoning",
              id: "r",
              summary: [],
              content: [{ type: "reasoning_text", text: "early thought" }],
            },
          }),
        }
        yield {
          data: JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp",
              model: "deepseek-flash",
              status: "completed",
              output: [
                {
                  type: "reasoning",
                  summary: [],
                  content: [{ type: "reasoning_text", text: "early thought" }],
                },
              ],
            },
          }),
        }
      })(),
      "deepseek-flash",
    )[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toMatchObject({
      type: "message_start",
    })
    expect((await iterator.next()).value).toMatchObject({
      type: "part_start",
      part: { type: "thinking" },
    })
    expect((await iterator.next()).value).toMatchObject({
      type: "part_delta",
      delta: { type: "thinking", text: "early thought" },
    })
    const rest: Array<StreamEvent> = []
    for (
      let item = await iterator.next();
      !item.done;
      item = await iterator.next()
    )
      rest.push(item.value)
    expect(rest.map((event) => event.type)).toEqual(["part_end", "message_end"])
  })

  test.each([false, true])(
    "Messages upstream restores custom and search calls (stream=%s)",
    async (stream) => {
      const upstream = {
        id: "m",
        model: "test-model",
        source: { wire: "messages" as const },
        parts: [
          {
            type: "tool_call" as const,
            id: "patch",
            name: "apply_patch",
            arguments: '{"input":"patch text"}',
          },
          {
            type: "tool_call" as const,
            id: "search",
            name: "tool_search",
            arguments: '{"query":"repo"}',
          },
        ],
        stop: { reason: "tool_calls" as const },
      }
      let sent: unknown
      const result = await createTranslatedCall({
        source: "responses",
        target: "messages",
        connection: { id: "messages", protocol: "anthropic-compatible" },
        credential: { id: "cred" },
        routeTarget: {
          protocol: "anthropic-compatible",
          upstreamModelId: "test-model",
        },
        targetPayload: payload("hello", {
          stream,
          tools: [
            { type: "custom", name: "apply_patch" },
            {
              type: "tool_search",
              execution: "client",
              parameters: { type: "object" },
            },
          ],
        }),
        executor: async ({ payload: value }: { payload: unknown }) => {
          sent = value
          if (!stream)
            return {
              credentialId: "cred",
              response: encodeMessagesResponse(upstream),
            }
          return {
            credentialId: "cred",
            response: (async function* () {
              const events = (async function* (): AsyncIterable<StreamEvent> {
                yield {
                  type: "message_start",
                  id: "m",
                  model: "test-model",
                  source: { wire: "messages" },
                }
                for (const [index, part] of upstream.parts.entries()) {
                  yield {
                    type: "part_start",
                    partId: String(index),
                    index,
                    part: { ...part, arguments: "" },
                  }
                  yield {
                    type: "part_delta",
                    partId: String(index),
                    index,
                    delta: { type: "tool_arguments", text: part.arguments },
                  }
                  yield { type: "part_end", partId: String(index), index }
                }
                yield {
                  type: "message_end",
                  stop: upstream.stop,
                  status: "completed",
                }
              })()
              for await (const event of encodeMessagesStream(events, 0))
                yield { data: JSON.stringify(event) }
            })(),
          }
        },
      } as unknown as Parameters<typeof createTranslatedCall>[0])
      expect(sent).toMatchObject({
        tools: [
          expect.objectContaining({ name: "apply_patch" }),
          expect.objectContaining({ name: "tool_search" }),
        ],
      })
      let response = result.response as ResponsesResponse
      if (stream)
        for await (const frame of result.response as AsyncIterable<{
          data: string
        }>) {
          const value = JSON.parse(frame.data) as {
            type: string
            response?: ResponsesResponse
          }
          if (value.type === "response.completed" && value.response)
            response = value.response
        }
      expect(response.output).toEqual([
        expect.objectContaining({
          type: "custom_tool_call",
          call_id: "patch",
          input: "patch text",
        }),
        expect.objectContaining({
          type: "tool_search_call",
          call_id: "search",
          arguments: { query: "repo" },
        }),
      ])
    },
  )
  test("custom input prefixes decode fragmented escapes without exposing JSON wrappers", () => {
    for (const [args, input] of [
      ['{"input":"a\\', "a"],
      ['{"input":"a\\n\\uD83D', "a\n"],
      ['{"input":"a\\n\\uD83D\\uDE00\\\"b"}', 'a\n😀"b'],
      ['{"other":1', undefined],
    ] as const)
      expect(customToolInputPrefix(args)).toBe(input)
  })
  test("incremental custom input preserves every escape and surrogate split", () => {
    const args =
      " \n"
      + String.raw`{ "input" : "a\\b\n\t\r\b\f\/\"\u0000\uD83D\uDE00`
      + "😀"
      + 'z" }'
    const input = (JSON.parse(args) as { input: string }).input
    for (let split = 0; split <= args.length; split++) {
      const decoder = new CustomToolInputDecoder()
      const first = decoder.push(args.slice(0, split)) ?? ""
      const last = first.charCodeAt(first.length - 1)
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
      const second = decoder.push(args.slice(split)) ?? ""
      expect(first + second).toBe(input)
    }
    const decoder = new CustomToolInputDecoder()
    let streamed = ""
    // UTF-16 code units deliberately split even a literal surrogate pair.
    for (let i = 0; i < args.length; i++)
      streamed += decoder.push(args[i]) ?? ""
    expect(streamed).toBe(input)
  })

  test("incremental custom input withholds incomplete and invalid strings", () => {
    const decoder = new CustomToolInputDecoder()
    expect(decoder.push('{"input":"a\\')).toBe("a")
    expect(decoder.push("uD83")).toBe("")
    expect(decoder.push("D\\uDE00")).toBe("😀")
    expect(decoder.push("\\q")).toBeUndefined()
    expect(decoder.push('ignored"}')).toBeUndefined()
    expect(new CustomToolInputDecoder().push('{"other":"x"}')).toBeUndefined()
    expect(
      new CustomToolInputDecoder().push('{"input":"bad\ntext'),
    ).toBeUndefined()
  })

  const refusalResponse = {
    id: "refused",
    model: "test-model",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "refusal", refusal: "Cannot comply" }],
      },
    ],
  } as unknown as ResponsesResponse

  test("preserves refusal text in results and replayed history", () => {
    expect(decodeResponsesResult(refusalResponse)).toMatchObject({
      parts: [{ type: "text", text: "Cannot comply" }],
      stop: { reason: "refusal" },
    })
    expect(
      decodeResponsesRequest(payload(refusalResponse.output)).turns[0]?.parts,
    ).toEqual([{ type: "text", text: "Cannot comply" }])
  })

  test.each(["", "Cannot ", "Cannot comply"])(
    "preserves refusal text and stop without duplicating snapshots after prefix %j",
    async (prefix) => {
      async function* upstream() {
        for (const frame of [
          { type: "response.refusal.delta", output_index: 0, delta: prefix },
          {
            type: "response.refusal.done",
            output_index: 0,
            refusal: "Cannot comply",
          },
          {
            type: "response.refusal.done",
            output_index: 0,
            refusal: "Cannot comply",
          },
          { type: "response.completed", response: refusalResponse },
        ])
          yield { data: JSON.stringify(frame) }
      }
      const events: Array<StreamEvent> = []
      for await (const event of decodeResponsesStream(upstream(), "test-model"))
        events.push(event)
      expect(
        events
          .flatMap((event) =>
            event.type === "part_delta" && event.delta.type !== "sealed" ?
              [event.delta.text]
            : [],
          )
          .join(""),
      ).toBe("Cannot comply")
      expect(events.at(-1)).toMatchObject({
        type: "message_end",
        stop: { reason: "refusal" },
      })
      expect(
        events
          .filter((event) => event.type === "part_end")
          .map((event) => event.partId),
      ).toEqual(
        events
          .filter((event) => event.type === "part_start")
          .map((event) => event.partId),
      )
    },
  )

  test("keeps reasoning order and reported usage without inventing ciphertext", () => {
    const response: ResponsesResponse = {
      id: "r1",
      model: "test-model",
      status: "completed",
      output: [
        {
          type: "reasoning",
          id: "rs1",
          summary: [{ type: "summary_text", text: "thought" }],
        },
        {
          type: "message",
          id: "m1",
          role: "assistant",
          content: [{ type: "output_text", text: "answer" }],
        },
        {
          type: "function_call",
          call_id: "c1",
          name: "lookup",
          arguments: "{}",
        },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 2 },
      },
    }
    const ir = decodeResponsesResult(response)
    expect(ir.parts.map((part) => part.type)).toEqual([
      "thinking",
      "text",
      "tool_call",
    ])
    expect(ir.usage).toMatchObject({
      source: "reported",
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 3,
      reasoningTokens: 2,
    })
    const encoded = encodeResponsesResult(ir)
    expect(encoded.output?.[0]).toMatchObject({
      type: "reasoning",
      summary: [{ text: "thought" }],
    })
    expect(encoded.output?.[0]).not.toHaveProperty("encrypted_content")
  })

  test("uses the minted Responses ID for all derived output item IDs", () => {
    const result = {
      id: "",
      model: "test-model",
      source: { wire: "chat" as const },
      parts: [
        { type: "text" as const, text: "hello" },
        {
          type: "tool_call" as const,
          id: "upstream_call",
          name: "lookup",
          arguments: "{}",
        },
      ],
    }
    const first = encodeResponsesResult(result)
    const second = encodeResponsesResult(result)
    expect(first.id).not.toBe(second.id)
    for (const response of [first, second]) {
      expect(response.id).toMatch(/^resp_/)
      expect(response.output).toMatchObject([
        { id: `msg_${response.id}_0` },
        { id: `fc_${response.id}_1`, call_id: "upstream_call" },
      ])
    }
    expect(result.id).toBe("")
  })

  // The Messages decoder mints synthetic part ids (`messages_0`). If the
  // Responses encoder announces those while streaming but lets the terminal
  // snapshot derive `msg_<resp>_0`, one item carries two identities: strict
  // clients, transcript reconciliation and next-turn dedupe all break, and
  // no route-level normalization can repair an already-minted mismatch.
  test("a translated stream keeps one item id from added through the terminal snapshot", async () => {
    const anthropic = [
      {
        type: "message_start",
        message: {
          id: "msg_upstream_1",
          model: "claude-x",
          role: "assistant",
          content: [],
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "hi" },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]
    async function* anthropicStream() {
      for (const frame of anthropic) yield { data: JSON.stringify(frame) }
    }
    const ir = decodeMessagesStream(anthropicStream())
    const packets: Array<Record<string, unknown>> = []
    for await (const ev of encodeResponsesStream(
      ir,
      { model: "gpt-test" } as never,
      "resp_x",
    )) {
      packets.push(JSON.parse(String(ev.data)) as Record<string, unknown>)
    }
    const added = packets.find((p) => p.type === "response.output_item.added")
      ?.item as { id?: string }
    const done = packets.find((p) => p.type === "response.output_item.done")
      ?.item as { id?: string }
    const completed = packets.find((p) => p.type === "response.completed")
      ?.response as { id?: string; output?: Array<{ id?: string }> }
    expect(added?.id).toBe("msg_resp_x_0")
    expect(done?.id).toBe(added?.id)
    expect(completed?.output?.[0]?.id).toBe(added?.id)
  })

  // Adjacent text blocks used to merge into one terminal message under a
  // shifted id: the stream announced `first`/`second`, the terminal claimed
  // `firstsecond`, and the next turn's transcript replayed a history the
  // client never saw. The terminal is now the per-part items themselves.
  test("keeps adjacent text blocks separate in the terminal snapshot", async () => {
    const anthropic = [
      {
        type: "message_start",
        message: {
          id: "msg_upstream_2",
          model: "claude-x",
          role: "assistant",
          content: [],
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "first" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "second" },
      },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]
    async function* anthropicStream() {
      for (const frame of anthropic) yield { data: JSON.stringify(frame) }
    }
    const ir = decodeMessagesStream(anthropicStream())
    const packets: Array<Record<string, unknown>> = []
    for await (const ev of encodeResponsesStream(
      ir,
      { model: "gpt-test" } as never,
      "resp_two",
    )) {
      packets.push(JSON.parse(String(ev.data)) as Record<string, unknown>)
    }
    const added = packets
      .filter((p) => p.type === "response.output_item.added")
      .map((p) => p.item as { id?: string })
    const completed = packets.find((p) => p.type === "response.completed")
      ?.response as { output?: Array<Record<string, unknown>> }
    expect(added.map((item) => item.id)).toEqual([
      "msg_resp_two_0",
      "msg_resp_two_1",
    ])
    expect(completed?.output).toEqual([
      {
        type: "message",
        id: "msg_resp_two_0",
        role: "assistant",
        content: [{ type: "output_text", text: "first" }],
      },
      {
        type: "message",
        id: "msg_resp_two_1",
        role: "assistant",
        content: [{ type: "output_text", text: "second" }],
      },
    ])
  })

  test("restores namespace on a flattened Chat tool call", () => {
    const request = decodeResponsesRequest(
      payload("hello", {
        tools: [
          {
            type: "namespace",
            name: "repo",
            tools: [{ type: "function", name: "search", parameters: {} }],
          },
        ],
      }),
    )
    const result = {
      id: "r-ns",
      model: "test-model",
      source: { wire: "chat" as const },
      parts: [
        {
          type: "tool_call" as const,
          id: "c1",
          name: "repo__search",
          arguments: "{}",
        },
      ],
    }
    expect(encodeResponsesResult(result, request).output?.[0]).toMatchObject({
      type: "function_call",
      name: "search",
      namespace: "repo",
      call_id: "c1",
    })
  })

  // Codex's apply_patch is a custom tool. A Codex request that fails over to a
  // Chat-only account (Windsurf serving the same GPT model) used to be refused
  // with "Unsupported Responses input item: custom_tool_call".
  const codexCustomTool = {
    type: "custom",
    name: "apply_patch",
    description: "Edit files.",
    format: {
      type: "grammar",
      syntax: "lark",
      definition: "start: begin_patch",
    },
  }

  test("offers a custom tool and its history to Chat as a function", () => {
    const request = decodeResponsesRequest(
      payload(
        [
          { role: "user", content: "fix it" },
          {
            type: "custom_tool_call",
            call_id: "call_1",
            name: "apply_patch",
            input: "*** Begin Patch\n*** End Patch",
          },
          { type: "custom_tool_call_output", call_id: "call_1", output: "ok" },
        ],
        {
          tools: [codexCustomTool],
          tool_choice: { type: "custom", name: "apply_patch" },
        },
      ),
    )
    const chat = encodeChatRequest(request)
    const tool = chat.tools?.[0]
    expect(tool?.function.name).toBe("apply_patch")
    expect(tool?.function.parameters).toMatchObject({
      required: ["input"],
      properties: { input: { type: "string" } },
    })
    expect(tool?.function.description).toContain("Edit files.")
    expect(tool?.function.description).toContain("start: begin_patch")
    expect(chat.tool_choice).toMatchObject({
      type: "function",
      function: { name: "apply_patch" },
    })
    expect(chat.messages).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        tool_calls: [
          expect.objectContaining({
            id: "call_1",
            function: {
              name: "apply_patch",
              arguments: JSON.stringify({
                input: "*** Begin Patch\n*** End Patch",
              }),
            },
          }),
        ],
      }),
    )
    expect(chat.messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "call_1",
        content: "ok",
      }),
    )
  })

  test("merges parallel Responses function_calls and preceding assistant text into one Chat assistant message", () => {
    const request = decodeResponsesRequest(
      payload([
        { role: "user", content: "read both files" },
        { type: "message", role: "assistant", content: "Checking both files." },
        {
          type: "function_call",
          call_id: "c1",
          name: "read_file",
          arguments: '{"path":"a.ts"}',
        },
        {
          type: "function_call",
          call_id: "c2",
          name: "read_file",
          arguments: '{"path":"b.ts"}',
        },
        { type: "function_call_output", call_id: "c1", output: "alpha" },
        { type: "function_call_output", call_id: "c2", output: "beta" },
      ]),
    )
    const chat = encodeChatRequest(request)
    expect(chat.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
    ])
    expect(chat.messages[1]).toMatchObject({
      role: "assistant",
      content: "Checking both files.",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.ts"}' },
        },
        {
          id: "c2",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"b.ts"}' },
        },
      ],
    })
    expect(chat.messages[2]).toMatchObject({
      role: "tool",
      tool_call_id: "c1",
      content: "alpha",
    })
    expect(chat.messages[3]).toMatchObject({
      role: "tool",
      tool_call_id: "c2",
      content: "beta",
    })
  })

  test("serves a Codex custom-tool request through a Chat-only upstream", async () => {
    let sent: Record<string, unknown> | undefined
    const result = (await createResponsesViaChat({
      target: {
        upstreamModelId: "test-model",
        protocol: "openai-chat-compatible",
      },
      connection: { id: "conn" },
      credential: { id: "cred" },
      payload: payload(
        [
          { role: "user", content: "fix it" },
          {
            type: "custom_tool_call",
            call_id: "call_0",
            name: "apply_patch",
            input: "*** Begin Patch\n*** End Patch",
          },
          { type: "custom_tool_call_output", call_id: "call_0", output: "ok" },
        ],
        { tools: [codexCustomTool], stream: false },
      ),
      executor: async ({ payload: chatPayload }: { payload: unknown }) => {
        sent = chatPayload as Record<string, unknown>
        return {
          credentialId: "cred",
          response: {
            id: "chat-1",
            object: "chat.completion",
            created: 1,
            model: "test-model",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "apply_patch",
                        arguments: JSON.stringify({ input: "*** Begin Patch" }),
                      },
                    },
                  ],
                },
              },
            ],
          },
        }
      },
    } as unknown as Parameters<typeof createResponsesViaChat>[0])) as {
      response: ResponsesResponse
    }
    expect(sent?.tools).toHaveLength(1)
    expect(result.response.output).toContainEqual(
      expect.objectContaining({
        type: "custom_tool_call",
        call_id: "call_1",
        name: "apply_patch",
        input: "*** Begin Patch",
      }),
    )
  })

  test("Responses translation uses structured Chat deltas after the first frame", async () => {
    const output: Array<string> = []
    let parsedChunks = 0
    const parse = spyOn(JSON, "parse")
    try {
      const result = await createResponsesViaChat({
        target: { upstreamModelId: "test-model", protocol: "windsurf-native" },
        connection: { id: "conn", protocol: "windsurf-native" },
        credential: { id: "cred" },
        payload: payload("hello", { stream: true }),
        executor: async ({ ctx }: { ctx?: RequestExecutionContext }) => {
          async function* frames(): AsyncIterable<WindsurfStreamEvent> {
            for (const text of ["hello", " 世界", "!"])
              yield {
                data: chunkFromText({
                  requestId: "twin",
                  model: "test-model",
                  text,
                  field: "content",
                }),
                ...(ctx?.collectChatStreamTwin ?
                  { collected: { content: text } }
                : {}),
              }
            yield {
              data: doneChunk({
                requestId: "twin",
                model: "test-model",
                finishReason: "stop",
              }),
              ...(ctx?.collectChatStreamTwin ?
                { collected: { finishReason: "stop" as const } }
              : {}),
            }
          }
          return { credentialId: "cred", response: frames() }
        },
      } as unknown as Parameters<typeof createResponsesViaChat>[0])
      for await (const frame of result.response as AsyncIterable<{
        data: string
      }>)
        output.push(frame.data)
      parsedChunks = parse.mock.calls.filter(([data]) =>
        String(data).includes('"object":"chat.completion.chunk"'),
      ).length
    } finally {
      parse.mockRestore()
    }
    const events = output.map(
      (data) => JSON.parse(data) as { type: string; delta?: string },
    )
    expect(
      events
        .filter((e) => e.type === "response.output_text.delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe("hello 世界!")
    expect(events.at(-1)?.type).toBe("response.completed")
    expect(parsedChunks).toBe(1)
  })

  test("answers a Chat call to a custom tool as a custom_tool_call", () => {
    const request = decodeResponsesRequest(
      payload("hello", { tools: [codexCustomTool] }),
    )
    const result = {
      id: "r-custom",
      model: "test-model",
      source: { wire: "chat" as const },
      parts: [
        {
          type: "tool_call" as const,
          id: "c1",
          name: "apply_patch",
          arguments: JSON.stringify({ input: "*** Begin Patch" }),
        },
      ],
    }
    expect(encodeResponsesResult(result, request).output?.[0]).toEqual({
      type: "custom_tool_call",
      id: "ctc_r-custom_0",
      call_id: "c1",
      name: "apply_patch",
      input: "*** Begin Patch",
    })
  })

  test("streams a Chat call to a custom tool as custom_tool_call events", async () => {
    const request = decodeResponsesRequest(
      payload("hello", { tools: [codexCustomTool] }),
    )
    const out: Array<Record<string, unknown>> = []
    async function* events(): AsyncIterable<StreamEvent> {
      yield {
        type: "message_start",
        id: "r-cs",
        model: "test-model",
        source: { wire: "chat" },
      }
      yield {
        type: "part_start",
        partId: "call",
        index: 0,
        part: {
          type: "tool_call",
          id: "c1",
          name: "apply_patch",
          arguments: "",
        },
      }
      for (const text of ['{"input":"*** Begin', ' Patch"}']) {
        yield {
          type: "part_delta",
          partId: "call",
          index: 0,
          delta: { type: "tool_arguments", text },
        }
        expect(
          out.some((e) => e.type === "response.custom_tool_call_input.delta"),
        ).toBe(true)
      }
      yield { type: "part_end", partId: "call", index: 0 }
      yield {
        type: "message_end",
        stop: { reason: "tool_calls" },
        status: "completed",
      }
    }
    for await (const item of encodeResponsesStream(events(), request))
      out.push(JSON.parse(String(item.data)) as Record<string, unknown>)
    expect(out.map((e) => e.type)).not.toContain(
      "response.function_call_arguments.delta",
    )
    expect(
      out
        .filter((e) => e.type === "response.custom_tool_call_input.delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe("*** Begin Patch")
    expect(out).toContainEqual(
      expect.objectContaining({
        type: "response.output_item.added",
        item: expect.objectContaining({
          type: "custom_tool_call",
          call_id: "c1",
          name: "apply_patch",
        }),
      }),
    )
    // The streamed and terminal item share one minted id (`ctc_` scheme,
    // matching `responseItem`), not the synthetic IR partId.
    expect(out).toContainEqual(
      expect.objectContaining({
        type: "response.custom_tool_call_input.done",
        item_id: "ctc_r-cs_0",
        input: "*** Begin Patch",
      }),
    )
    expect(out).toContainEqual(
      expect.objectContaining({
        type: "response.output_item.done",
        item: expect.objectContaining({
          type: "custom_tool_call",
          id: "ctc_r-cs_0",
          input: "*** Begin Patch",
        }),
      }),
    )
    const completed = out.at(-1)?.response as ResponsesResponse
    expect(completed.output?.[0]).toMatchObject({
      type: "custom_tool_call",
      input: "*** Begin Patch",
    })
  })

  test("truncated custom tool arguments keep the streamed prefix without an error event", async () => {
    const request = decodeResponsesRequest(
      payload("hello", { tools: [codexCustomTool] }),
    )
    const out: Array<Record<string, unknown>> = []
    async function* events(): AsyncIterable<StreamEvent> {
      yield {
        type: "message_start",
        id: "r-trunc",
        model: "test-model",
        source: { wire: "chat" },
      }
      yield {
        type: "part_start",
        partId: "call",
        index: 0,
        part: {
          type: "tool_call",
          id: "c1",
          name: "apply_patch",
          arguments: "",
        },
      }
      for (const text of ['{"input":"*** Begin', " Patch\\n***"]) {
        yield {
          type: "part_delta",
          partId: "call",
          index: 0,
          delta: { type: "tool_arguments", text },
        }
      }
      yield { type: "part_end", partId: "call", index: 0 }
      yield {
        type: "message_end",
        stop: { reason: "max_tokens", raw: "length" },
        status: "incomplete",
      }
    }
    for await (const item of encodeResponsesStream(events(), request))
      out.push(JSON.parse(String(item.data)) as Record<string, unknown>)

    const input = "*** Begin Patch\n***"
    expect(out.map((event) => event.type)).not.toContain("error")
    expect(
      out
        .filter(
          (event) => event.type === "response.custom_tool_call_input.delta",
        )
        .map((event) => event.delta)
        .join(""),
    ).toBe(input)
    expect(out).toContainEqual(
      expect.objectContaining({
        type: "response.custom_tool_call_input.done",
        input,
      }),
    )
    expect(out).toContainEqual(
      expect.objectContaining({
        type: "response.output_item.done",
        item: expect.objectContaining({ type: "custom_tool_call", input }),
      }),
    )
    const terminal = out.at(-1)
    expect(terminal?.type).toBe("response.incomplete")
    expect((terminal?.response as ResponsesResponse).output?.[0]).toMatchObject(
      { type: "custom_tool_call", input },
    )
  })

  test("custom tool streams isolate interleaved calls with initial argument prefixes", async () => {
    const request = decodeResponsesRequest(
      payload("edit", { tools: [codexCustomTool] }),
    )
    async function* events(): AsyncIterable<StreamEvent> {
      yield {
        type: "message_start",
        id: "interleaved",
        model: "test-model",
        source: { wire: "chat" },
      }
      for (let index = 0; index < 2; index++)
        yield {
          type: "part_start",
          index,
          partId: `p${index}`,
          part: {
            type: "tool_call",
            id: `c${index}`,
            name: "apply_patch",
            arguments: '{"input":"',
          },
        }
      for (const [index, text] of [
        [0, "a\\uD83D"],
        [1, 'other"}'],
        [0, '\\uDE00"}'],
      ] as const)
        yield {
          type: "part_delta",
          index,
          partId: `p${index}`,
          delta: { type: "tool_arguments", text },
        }
      for (let index = 0; index < 2; index++)
        yield { type: "part_end", index, partId: `p${index}` }
      yield {
        type: "message_end",
        stop: { reason: "tool_calls" },
        status: "completed",
      }
    }
    const inputs = ["", ""]
    for await (const raw of encodeResponsesStream(events(), request)) {
      const event = JSON.parse(raw.data!) as {
        type: string
        output_index: number
        delta: string
      }
      expect(event.type).not.toBe("error")
      if (event.type === "response.custom_tool_call_input.delta")
        inputs[event.output_index] += event.delta
    }
    expect(inputs).toEqual(["a😀", "other"])
  })

  test("custom tool streaming keeps JSON parse work proportional to input size", async () => {
    const input = "patch line\n".repeat(3000)
    const args = JSON.stringify({ input })
    const request = decodeResponsesRequest(
      payload("edit", { tools: [codexCustomTool] }),
    )
    async function* events(): AsyncIterable<StreamEvent> {
      yield {
        type: "message_start",
        id: "r-perf",
        model: "test-model",
        source: { wire: "chat" },
      }
      yield {
        type: "part_start",
        partId: "call",
        index: 0,
        part: {
          type: "tool_call",
          id: "c1",
          name: "apply_patch",
          arguments: "",
        },
      }
      for (let i = 0; i < args.length; i += 64)
        yield {
          type: "part_delta",
          partId: "call",
          index: 0,
          delta: {
            type: "tool_arguments",
            text: args.slice(i, i + 64),
          },
        }
      yield { type: "part_end", partId: "call", index: 0 }
      yield {
        type: "message_end",
        stop: { reason: "tool_calls" },
        status: "completed",
      }
    }
    const output: Array<string> = []
    let parsedChars = 0
    const parse = spyOn(JSON, "parse")
    try {
      for await (const event of encodeResponsesStream(events(), request))
        output.push(event.data ?? "")
      parsedChars = parse.mock.calls.reduce(
        (sum, call) => sum + String(call[0]).length,
        0,
      )
    } finally {
      parse.mockRestore()
    }
    const deltas = output
      .map((data) => JSON.parse(data) as { type: string; delta?: string })
      .filter((event) => event.type === "response.custom_tool_call_input.delta")
    expect(deltas.map((event) => event.delta).join("")).toBe(input)
    // Final snapshots may parse once each; per-delta prefix reparsing is quadratic.
    expect(parsedChars).toBeLessThan(args.length * 4)
  })

  test("streams reasoning, text, usage and completion incrementally", async () => {
    async function* events(): AsyncIterable<StreamEvent> {
      yield {
        type: "message_start",
        id: "r2",
        model: "test-model",
        source: { wire: "chat" },
      }
      yield {
        type: "part_start",
        partId: "think",
        index: 0,
        part: { type: "thinking", text: "", source: { wire: "chat" } },
      }
      yield {
        type: "part_delta",
        partId: "think",
        index: 0,
        delta: { type: "thinking", text: "why" },
      }
      yield {
        type: "part_start",
        partId: "msg",
        index: 1,
        part: { type: "text", text: "" },
      }
      yield {
        type: "part_delta",
        partId: "msg",
        index: 1,
        delta: { type: "text", text: "yes" },
      }
      yield {
        type: "usage",
        usage: { source: "reported", inputTokens: 2, outputTokens: 1 },
      }
      yield {
        type: "message_end",
        stop: { reason: "complete" },
        status: "completed",
      }
    }
    const wire: Array<CopilotStreamEventLike> = []
    for await (const item of encodeResponsesStream(events())) wire.push(item)
    const wireEvents = wire.map(
      (item) => JSON.parse(item.data ?? "{}") as Record<string, unknown>,
    )
    expect(wireEvents.map((item) => item.type)).toEqual([
      "response.created",
      "response.output_item.added",
      "response.reasoning_summary_text.delta",
      "response.output_item.added",
      "response.output_text.delta",
      "response.completed",
    ])
    // Strict Responses parsers (Zed) require item_id and the part index on
    // delta events, matching the id announced by output_item.added. The
    // announced id is the minted one the terminal snapshot will also derive
    // (`responseItem`), not the IR partId — a chat partId is a synthetic
    // coordinate, and streaming one while the terminal mints another hands
    // the client two identities for one item.
    expect((wireEvents[1]?.item as { id?: string }).id).toBe("rs_r2_0")
    expect(wireEvents[2]).toMatchObject({
      item_id: "rs_r2_0",
      output_index: 0,
      summary_index: 0,
      delta: "why",
    })
    expect((wireEvents[3]?.item as { id?: string }).id).toBe("msg_r2_1")
    expect(wireEvents[4]).toMatchObject({
      item_id: "msg_r2_1",
      output_index: 1,
      content_index: 0,
      delta: "yes",
    })
    const decoded = []
    async function* wireStream() {
      for (const item of wire) yield item
    }
    for await (const item of decodeResponsesStream(wireStream(), "test-model"))
      decoded.push(item)
    expect(
      decoded.some(
        (item) =>
          item.type === "part_delta"
          && item.delta.type !== "sealed"
          && item.delta.text === "yes",
      ),
    ).toBe(true)
    expect(
      decoded.some(
        (item) => item.type === "usage" && item.usage.inputTokens === 2,
      ),
    ).toBe(true)
  })

  test("turns image_generation_call into an image the client can render", () => {
    const response: ResponsesResponse = {
      id: "img1",
      model: "test-model",
      status: "completed",
      output: [
        {
          type: "image_generation_call",
          id: "ig_1",
          status: "generating",
          output_format: "png",
          result: "aGVsbG8=",
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "done" }],
        },
      ],
    }
    const ir = decodeResponsesResult(response)
    expect(ir.parts[0]).toEqual({
      type: "image",
      id: "ig_1",
      source: { type: "base64", mediaType: "image/png", data: "aGVsbG8=" },
    })
    const encoded = encodeResponsesResult(ir)
    expect(encoded.output?.[0]).toMatchObject({
      type: "image_generation_call",
      status: "completed",
      result: "aGVsbG8=",
      output_format: "png",
    })
    expect(decodeResponsesResult(encoded).parts).toEqual(ir.parts)
    expect(
      decodeResponsesRequest(payload(encoded.output)).turns[0]?.parts,
    ).toEqual([ir.parts[0]])
    expect(
      encodeResponsesRequest(decodeResponsesRequest(payload(encoded.output)))
        .input[0],
    ).toEqual({
      type: "image_generation_call",
      id: "ig_1",
      status: "completed",
      output_format: "png",
      result: "aGVsbG8=",
    })
  })

  test("recovers an image that arrives only on output_item.done", async () => {
    async function* upstream() {
      yield {
        data: JSON.stringify({
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "image_generation_call",
            id: "ig_done",
            status: "generating",
            output_format: "jpeg",
            result: "aW1n",
          },
        }),
      }
      yield {
        data: JSON.stringify({
          type: "response.completed",
          response: {
            id: "img-stream",
            model: "test-model",
            status: "completed",
            output: [],
          },
        }),
      }
    }
    const decoded: Array<StreamEvent> = []
    for await (const item of decodeResponsesStream(upstream(), "test-model"))
      decoded.push(item)
    expect(decoded.find((item) => item.type === "part_start")).toMatchObject({
      part: {
        type: "image",
        source: { type: "base64", mediaType: "image/jpeg", data: "aW1n" },
      },
    })
    const wire: Array<CopilotStreamEventLike> = []
    async function* events() {
      for (const item of decoded)
        yield item.type === "part_start" || item.type === "part_end" ?
          { ...item, partId: `translated_${item.partId}` }
        : item
    }
    for await (const item of encodeResponsesStream(events())) wire.push(item)
    const types = wire.map((item) => JSON.parse(item.data ?? "{}").type)
    expect(
      types.filter((type) => type === "response.output_item.done"),
    ).toHaveLength(1)
    const done = wire
      .map((item) => JSON.parse(item.data ?? "{}"))
      .find((item) => item.type === "response.output_item.done")
    expect(done.item).toMatchObject({
      type: "image_generation_call",
      id: "ig_done",
      result: "aW1n",
      output_format: "jpeg",
    })
    const replayed: Array<StreamEvent> = []
    async function* encodedStream() {
      yield* wire
    }
    for await (const item of decodeResponsesStream(
      encodedStream(),
      "test-model",
    ))
      replayed.push(item)
    expect(
      replayed.filter(
        (item) => item.type === "part_start" && item.part.type === "image",
      ),
    ).toHaveLength(1)
  })

  test("emits final image bytes once across added, repeated done and completed events", async () => {
    const image = {
      type: "image_generation_call" as const,
      id: "ig_final",
      output_format: "webp",
      result: "ZmluYWw=",
    }
    async function* upstream() {
      for (const frame of [
        {
          type: "response.output_item.added",
          output_index: 4,
          item: { ...image, result: "cHJldmlldw==" },
        },
        {
          type: "response.image_generation_call.partial_image",
          item_id: image.id,
          partial_image_b64: "cHJldmlldw==",
        },
        { type: "response.output_item.done", item: image },
        { type: "response.output_item.done", item: image },
        {
          type: "response.completed",
          response: {
            id: "image",
            model: "m",
            status: "completed",
            output: [
              image,
              {
                ...image,
                id: "ig_second",
                output_format: "jpeg",
                result: "c2Vjb25k",
              },
            ],
          },
        },
      ])
        yield { data: JSON.stringify(frame) }
    }
    const images = []
    for await (const event of decodeResponsesStream(upstream(), "m"))
      if (event.type === "part_start" && event.part.type === "image")
        images.push(event.part.source)
    expect(images).toEqual([
      { type: "base64", mediaType: "image/webp", data: "ZmluYWw=" },
      { type: "base64", mediaType: "image/jpeg", data: "c2Vjb25k" },
    ])
  })

  test.each([
    "arguments.done",
    "output_item.done",
    "response.completed",
    "empty_output_item.done",
  ])(
    "recovers tool arguments from %s without duplicating streamed prefixes",
    async (completion) => {
      const arguments_ = '{"path":"src/对话.js","offset":37}'
      for (const prefix of ["", '{"path":', arguments_]) {
        const call = {
          type: "function_call",
          id: "fc_read",
          call_id: "call_read",
          name: "Read",
          arguments: arguments_,
        }
        async function* upstream() {
          const events = [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...call, arguments: "" },
            },
            {
              type: "response.function_call_arguments.delta",
              output_index: 0,
              delta: prefix,
            },
            // A second call must keep its own identity and already-streamed arguments.
            {
              type: "response.output_item.added",
              output_index: 1,
              item: {
                type: "function_call",
                id: "fc_other",
                call_id: "call_other",
                name: "Grep",
                arguments: "",
              },
            },
            {
              type: "response.function_call_arguments.delta",
              output_index: 1,
              delta: '{"pattern":"pacify"}',
            },
            ...(completion === "arguments.done" ?
              [
                {
                  type: "response.function_call_arguments.done",
                  output_index: 0,
                  arguments: arguments_,
                },
              ]
            : []),
            ...(completion !== "response.completed" ?
              [
                {
                  type: "response.output_item.done",
                  output_index: 0,
                  item:
                    completion === "empty_output_item.done" ?
                      { ...call, arguments: "" }
                    : call,
                },
              ]
            : []),
            {
              type: "response.completed",
              response: {
                id: "r_args",
                model: "test-model",
                status: "completed",
                output: [
                  call,
                  {
                    type: "function_call",
                    id: "fc_other",
                    call_id: "call_other",
                    name: "Grep",
                    arguments: '{"pattern":"pacify"}',
                  },
                ],
              },
            },
          ]
          for (const event of events) {
            yield { data: JSON.stringify(event) }
            if (
              event.type === "response.function_call_arguments.done"
              || (event.type === "response.output_item.done"
                && completion !== "empty_output_item.done")
            ) {
              // Completion snapshots must repair the public stream immediately,
              // not wait until the whole upstream response has been buffered.
              expect(calls.get(0)?.arguments).toBe(arguments_)
            }
          }
        }
        const calls = new Map<
          number,
          { id: string; name: string; arguments: string }
        >()
        let finish: string | undefined
        for await (const event of encodeChatStream(
          decodeResponsesStream(upstream(), "test-model"),
        )) {
          if (event.data === "[DONE]") continue
          const chunk = JSON.parse(event.data!) as ChatCompletionChunk
          const choice = chunk.choices[0]!
          for (const call of choice.delta.tool_calls ?? []) {
            const existing = calls.get(call.index) ?? {
              id: "",
              name: "",
              arguments: "",
            }
            existing.id += call.id ?? ""
            existing.name += call.function?.name ?? ""
            existing.arguments += call.function?.arguments ?? ""
            calls.set(call.index, existing)
          }
          if (choice.finish_reason) finish = choice.finish_reason
        }
        expect([...calls.values()]).toEqual([
          { id: "call_read", name: "Read", arguments: arguments_ },
          { id: "call_other", name: "Grep", arguments: '{"pattern":"pacify"}' },
        ])
        expect(finish).toBe("tool_calls")
      }
    },
  )

  // Raw Responses adapters may compact output even when no item.done was
  // sent. A terminal array offset cannot identify a live tool or its arguments.
  test.each(["closed", "open", "no thought snapshot", "terminal only"])(
    "raw compacted Responses close each live tool once (%s)",
    async (mode) => {
      const thought = {
        type: "reasoning",
        id: "rs",
        summary: [{ text: "plan" }],
      }
      const calls = ["a", "b"].map((name) => ({
        type: "function_call",
        id: "fc_" + name,
        call_id: "call_" + name,
        name,
        arguments: JSON.stringify({ [name]: 1 }),
      }))
      for (const status of ["completed", "incomplete"]) {
        const frames = [
          ...(mode === "no thought snapshot" ?
            []
          : [
              {
                type: "response.output_item.done",
                item: thought,
                output_index: 0,
              },
            ]),
          ...calls.flatMap((item, i) =>
            mode === "terminal only" && i === 1 ?
              []
            : [
                {
                  type: "response.output_item.added",
                  output_index: i + 1,
                  item: { ...item, arguments: "" },
                },
                {
                  type: "response.function_call_arguments.delta",
                  output_index: i + 1,
                  delta: item.arguments.slice(0, 5),
                },
                ...(mode === "closed" ?
                  [
                    {
                      type: "response.output_item.done",
                      output_index: i + 1,
                      item,
                    },
                  ]
                : []),
              ],
          ),
          {
            type: "response." + status,
            response: { id: "r", model: "test-model", status, output: calls },
          },
        ]
        const starts: string[] = [],
          ends: string[] = []
        const args = new Map<string, string>()
        for await (const event of decodeResponsesStream(
          (async function* () {
            for (const frame of frames) yield { data: JSON.stringify(frame) }
          })(),
          "test-model",
        )) {
          if (event.type === "part_start" && event.part.type === "tool_call") {
            starts.push(event.part.id)
            args.set(event.partId, event.part.arguments)
          }
          if (
            event.type === "part_delta"
            && event.delta.type === "tool_arguments"
          )
            args.set(
              event.partId,
              (args.get(event.partId) ?? "") + event.delta.text,
            )
          if (event.type === "part_end" && args.has(event.partId))
            ends.push(event.partId)
        }
        expect(
          starts,
          "A shifted terminal call must not execute twice",
        ).toEqual(calls.map((c) => c.call_id))
        expect(ends).toEqual(calls.map((c) => c.id))
        expect([...args.values()]).toEqual(calls.map((c) => c.arguments))
      }
    },
  )

  test("rejects a final tool snapshot that contradicts emitted arguments", async () => {
    async function* upstream() {
      for (const event of [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc1",
            call_id: "call1",
            name: "Read",
            arguments: "",
          },
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: '{"path":"first.js"',
        },
        {
          type: "response.function_call_arguments.done",
          output_index: 0,
          arguments: '{"path":"different.js"}',
        },
      ])
        yield { data: JSON.stringify(event) }
    }
    const consume = async () => {
      for await (const event of encodeChatStream(
        decodeResponsesStream(upstream(), "test-model"),
      )) {
        // Consume through the snapshot; already-sent bytes cannot be rewritten.
        void event
      }
    }
    await expect(consume()).rejects.toThrow(
      "tool arguments changed after being streamed",
    )
  })

  test("uses a terminal-only response without losing content", async () => {
    async function* terminal() {
      yield {
        data: JSON.stringify({
          type: "response.completed",
          response: {
            id: "terminal",
            model: "test-model",
            status: "completed",
            output: [
              { type: "reasoning", summary: [{ text: "why" }] },
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "answer" }],
              },
              {
                type: "function_call",
                call_id: "call1",
                name: "search",
                arguments: "{}",
              },
            ],
          },
        }),
      }
    }
    const decoded: Array<StreamEvent> = []
    for await (const item of decodeResponsesStream(terminal(), "test-model"))
      decoded.push(item)
    expect(decoded[0]).toMatchObject({ type: "message_start", id: "terminal" })
    expect(
      decoded
        .filter(
          (item) => item.type === "part_delta" && item.delta.type !== "sealed",
        )
        .map((item) =>
          item.type === "part_delta" && item.delta.type !== "sealed" ?
            item.delta.text
          : "",
        ),
    ).toEqual(["why", "answer"])
    expect(
      decoded.some(
        (item) => item.type === "part_start" && item.part.type === "tool_call",
      ),
    ).toBe(true)
    expect(decoded.at(-1)).toMatchObject({
      type: "message_end",
      status: "completed",
    })
  })

  test("terminal response only fills items absent from earlier deltas", async () => {
    async function* partial() {
      yield {
        data: JSON.stringify({
          type: "response.created",
          response: { id: "r3", model: "test-model" },
        }),
      }
      yield {
        data: JSON.stringify({
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "m0" },
        }),
      }
      yield {
        data: JSON.stringify({
          type: "response.output_text.delta",
          output_index: 0,
          delta: "first",
        }),
      }
      yield {
        data: JSON.stringify({
          type: "response.completed",
          response: {
            id: "r3",
            model: "test-model",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "first" }],
              },
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "second" }],
              },
            ],
          },
        }),
      }
    }
    const texts: Array<string> = []
    for await (const item of decodeResponsesStream(partial(), "test-model")) {
      if (item.type === "part_delta" && item.delta.type === "text")
        texts.push(item.delta.text)
    }
    expect(texts).toEqual(["first", "second"])
  })

  test("DONE without completion marks the response incomplete", async () => {
    async function* unfinished() {
      yield {
        data: JSON.stringify({
          type: "response.created",
          response: { id: "r4", model: "test-model" },
        }),
      }
      yield { data: "[DONE]" }
    }
    const decoded: Array<StreamEvent> = []
    for await (const item of decodeResponsesStream(unfinished(), "test-model"))
      decoded.push(item)
    expect(decoded.at(-1)).toMatchObject({
      type: "message_end",
      status: "incomplete",
      stop: { reason: "incomplete" },
    })
  })

  test("emits content before the upstream stream finishes", async () => {
    let upstreamFinished = false
    async function* upstream() {
      try {
        yield {
          data: JSON.stringify({
            type: "response.created",
            response: { id: "r5", model: "test-model" },
          }),
        }
        yield {
          data: JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "message", id: "m0" },
          }),
        }
        yield {
          data: JSON.stringify({
            type: "response.output_text.delta",
            output_index: 0,
            delta: "first",
          }),
        }
        yield {
          data: JSON.stringify({
            type: "response.completed",
            response: { id: "r5", model: "test-model", output: [] },
          }),
        }
      } finally {
        upstreamFinished = true
      }
    }

    const stream = decodeResponsesStream(upstream(), "test-model")[
      Symbol.asyncIterator
    ]()
    expect((await stream.next()).value?.type).toBe("message_start")
    expect((await stream.next()).value?.type).toBe("part_start")
    expect((await stream.next()).value).toMatchObject({
      type: "part_delta",
      delta: { type: "text", text: "first" },
    })
    expect(upstreamFinished).toBe(false)
    await stream.return?.()
  })
})

test.each([false, true])(
  "a translated continuation is expanded from the caller's history, and a miss still asks for replay (stream=%s)",
  async (stream) => {
    const sent: Array<unknown> = []
    const call = (input: unknown, extra: Record<string, unknown> = {}) =>
      createTranslatedCall({
        source: "responses",
        target: "messages",
        connection: { id: "messages", protocol: "anthropic-compatible" },
        credential: { id: "cred" },
        routeTarget: {
          protocol: "anthropic-compatible",
          upstreamModelId: "test-model",
        },
        ctx: { transcriptScopeId: "caller-a" },
        targetPayload: payload(input, { stream, ...extra }),
        executor: async ({ payload: value }: { payload: unknown }) => {
          sent.push(value)
          const result = {
            id: `msg_${sent.length}`,
            model: "test-model",
            source: { wire: "messages" as const },
            parts: [{ type: "text" as const, text: `answer ${sent.length}` }],
            stop: { reason: "complete" as const },
          }
          if (!stream)
            return {
              credentialId: "cred",
              response: encodeMessagesResponse(result),
            }
          return {
            credentialId: "cred",
            response: (async function* () {
              for await (const event of encodeMessagesStream(
                (async function* (): AsyncIterable<StreamEvent> {
                  yield {
                    type: "message_start",
                    id: result.id,
                    model: "test-model",
                    source: result.source,
                  }
                  yield {
                    type: "part_start",
                    partId: "0",
                    index: 0,
                    part: { type: "text", text: "" },
                  }
                  yield {
                    type: "part_delta",
                    partId: "0",
                    index: 0,
                    delta: { type: "text", text: result.parts[0]!.text },
                  }
                  yield { type: "part_end", partId: "0", index: 0 }
                  yield { type: "message_end", stop: result.stop }
                })(),
                0,
              ))
                yield { data: JSON.stringify(event) }
            })(),
          }
        },
      } as never)
    const drain = async (value: unknown) => {
      if (
        !(value && typeof value === "object" && Symbol.asyncIterator in value)
      )
        return (value as { id: string }).id
      let id = ""
      for await (const event of value as AsyncIterable<{ data?: string }>) {
        const frame = JSON.parse(event.data ?? "{}") as {
          type?: string
          response?: { id: string }
        }
        if (frame.type === "response.completed") id = frame.response!.id
      }
      return id
    }
    const first = await drain(
      (await call("first question", { instructions: "be brief" })).response,
    )
    expect(first).toBeTruthy()
    await drain(
      (await call("second question", { previous_response_id: first })).response,
    )
    const replayed = JSON.stringify(sent[1])
    for (const text of [
      "first question",
      "answer 1",
      "second question",
      "be brief",
    ])
      expect(replayed).toContain(text)
    await expect(
      call("x", { previous_response_id: "resp_never_seen" }),
    ).rejects.toThrow("previous_response_not_found")
    await expect(
      createTranslatedCall({
        source: "responses",
        target: "messages",
        connection: { id: "messages", protocol: "anthropic-compatible" },
        credential: { id: "cred" },
        routeTarget: {
          protocol: "anthropic-compatible",
          upstreamModelId: "test-model",
        },
        ctx: { transcriptScopeId: "caller-b" },
        targetPayload: payload("steal", { previous_response_id: first }),
        executor: async () => {
          throw new Error("must not dispatch")
        },
      } as never),
    ).rejects.toThrow("previous_response_not_found")
    expect(sent).toHaveLength(2)
    const unkept = await drain(
      (await call("private", { store: false, previous_response_id: first }))
        .response,
    )
    expect(JSON.stringify(sent[2])).toContain("first question")
    await expect(
      call("next", { previous_response_id: unkept }),
    ).rejects.toThrow("previous_response_not_found")
  },
)

test("a translated turn whose upstream names no response still gets its own id and continues", async () => {
  const sent: Array<unknown> = []
  const call = (input: string, extra: Record<string, unknown> = {}) =>
    createTranslatedCall({
      source: "responses",
      target: "messages",
      connection: { id: "messages", protocol: "anthropic-compatible" },
      credential: { id: "cred" },
      routeTarget: {
        protocol: "anthropic-compatible",
        upstreamModelId: "test-model",
      },
      ctx: { transcriptScopeId: "mint" },
      targetPayload: payload(input, { stream: false, ...extra }),
      executor: async ({ payload: value }: { payload: unknown }) => {
        sent.push(value)
        return {
          credentialId: "cred",
          response: encodeMessagesResponse({
            id: "",
            model: "test-model",
            source: { wire: "messages" as const },
            parts: [{ type: "text" as const, text: `answer ${sent.length}` }],
            stop: { reason: "complete" as const },
          }),
        }
      },
    } as never)
  const first = (await call("first")).response as ResponsesResponse
  expect(first.id).toBeTruthy()
  expect(first.id).not.toBe("resp_unknown")
  const other = (await call("unrelated")).response as ResponsesResponse
  expect(other.id).not.toBe(first.id)
  const next = (await call("second", { previous_response_id: first.id }))
    .response as ResponsesResponse
  expect(JSON.stringify(sent[2])).toContain("first")
  expect(JSON.stringify(sent[2])).toContain("answer 1")
  expect(next.id).toBeTruthy()
})

test("a native Responses turn continues a turn a translated upstream answered", async () => {
  const translated = (
    await createTranslatedCall({
      source: "responses",
      target: "messages",
      connection: { id: "messages", protocol: "anthropic-compatible" },
      credential: { id: "cred" },
      routeTarget: {
        protocol: "anthropic-compatible",
        upstreamModelId: "test-model",
      },
      ctx: { transcriptScopeId: "cross" },
      targetPayload: payload("first question", { stream: false }),
      executor: async () => ({
        credentialId: "cred",
        response: encodeMessagesResponse({
          id: "",
          model: "test-model",
          source: { wire: "messages" as const },
          parts: [{ type: "text" as const, text: "first answer" }],
          stop: { reason: "complete" as const },
        }),
      }),
    } as never)
  ).response as ResponsesResponse
  // The next turn lands on a Responses relay of another provider.
  const plan = planResponsesContinuation({
    connection: {
      id: "relay",
      protocol: "openai-responses-compatible",
      baseUrl: "https://relay.example",
    } as never,
    credential: { id: "relay-key" } as never,
    payload: payload("second question", {
      previous_response_id: translated.id,
    }),
    ctx: { transcriptScopeId: "cross" },
  })
  expect(plan.mode).toBe("replayed-elsewhere")
  expect(plan.payload.previous_response_id).toBeUndefined()
  const sent = JSON.stringify(plan.payload.input)
  expect(sent).toContain("first question")
  expect(sent).toContain("first answer")
  expect(sent).toContain("second question")
})

test("a streamed translation mints its id when the upstream names none", async () => {
  const call = (input: string) =>
    createTranslatedCall({
      source: "responses",
      target: "messages",
      connection: { id: "messages", protocol: "anthropic-compatible" },
      credential: { id: "cred" },
      routeTarget: {
        protocol: "anthropic-compatible",
        upstreamModelId: "test-model",
      },
      ctx: { transcriptScopeId: "mint-stream" },
      targetPayload: payload(input, { stream: true }),
      executor: async () => ({
        credentialId: "cred",
        response: (async function* () {
          for await (const event of encodeMessagesStream(
            (async function* (): AsyncIterable<StreamEvent> {
              yield {
                type: "message_start",
                id: "",
                model: "test-model",
                source: { wire: "messages" as const },
              }
              yield {
                type: "part_delta",
                partId: "0",
                index: 0,
                delta: { type: "text", text: "hi" },
              }
              yield { type: "message_end", stop: { reason: "complete" } }
            })(),
            0,
          ))
            yield { data: JSON.stringify(event) }
        })(),
      }),
    } as never)
  const idOf = async (input: string) => {
    let id = ""
    for await (const frame of (await call(input)).response as AsyncIterable<{
      data: string
    }>) {
      const value = JSON.parse(frame.data) as {
        type?: string
        response?: { id?: string }
      }
      if (value.type === "response.completed") id = value.response?.id ?? ""
    }
    return id
  }
  const first = await idOf("one")
  expect(first).toBeTruthy()
  expect(first).not.toBe("resp_unknown")
  expect(await idOf("two")).not.toBe(first)
})

test("a socket keeps its turns despite store false, scoped to that socket", async () => {
  const sent: Array<unknown> = []
  const run = (input: string, ctx: Record<string, unknown>, extra = {}) =>
    createTranslatedCall({
      source: "responses",
      target: "messages",
      connection: { id: "messages", protocol: "anthropic-compatible" },
      credential: { id: "cred" },
      routeTarget: {
        protocol: "anthropic-compatible",
        upstreamModelId: "test-model",
      },
      ctx,
      targetPayload: payload(input, { stream: false, ...extra }),
      executor: async ({ payload: value }: { payload: unknown }) => {
        sent.push(value)
        return {
          credentialId: "cred",
          response: encodeMessagesResponse({
            id: "",
            model: "test-model",
            source: { wire: "messages" as const },
            parts: [{ type: "text" as const, text: `answer ${sent.length}` }],
            stop: { reason: "complete" as const },
          }),
        }
      },
    } as never)
  const call = (input: string, session: string, extra = {}) =>
    run(
      input,
      {
        transcriptScopeId: "ws-caller",
        downstreamWebsocket: true,
        executionSessionId: session,
      },
      { store: false, ...extra },
    )
  const httpCall = (input: string, extra = {}) =>
    run(input, { transcriptScopeId: "ws-caller" }, extra)
  const first = (await call("first", "s1")).response as ResponsesResponse
  await call("second", "s1", { previous_response_id: first.id })
  expect(JSON.stringify(sent[1])).toContain("answer 1")
  await expect(
    call("steal", "s2", { previous_response_id: first.id }),
  ).rejects.toThrow("previous_response_not_found")

  // HTTP and WebSocket histories stay separate in both directions.
  const overHttp = (await httpCall("http first")).response as ResponsesResponse
  await expect(
    call("steal-http", "s1", { previous_response_id: overHttp.id }),
  ).rejects.toThrow("previous_response_not_found")
  await expect(
    httpCall("steal-ws", { previous_response_id: first.id }),
  ).rejects.toThrow("previous_response_not_found")

  // A socket context without its session id must not share an empty ws bucket.
  await expect(
    run("no session", {
      transcriptScopeId: "ws-caller",
      downstreamWebsocket: true,
    }),
  ).rejects.toThrow("executionSessionId")

  // The WS ingress accepts more than 8 MiB. A successful large turn must
  // not vanish at the old HTTP transcript limit before its first tool result.
  const large = (await call("large-prefix" + "x".repeat(8 * 1024 * 1024), "s1"))
    .response as ResponsesResponse
  await call("large follow-up", "s1", { previous_response_id: large.id })
  expect(JSON.stringify(sent.at(-1)).includes("large-prefix")).toBe(true)

  // Closing the socket drops its kept turns.
  expect(clearStatelessTranscriptsByExecutionId("s1")).toBeGreaterThan(0)
  await expect(
    call("after close", "s1", { previous_response_id: first.id }),
  ).rejects.toThrow("previous_response_not_found")
})

test("Responses stream codec preserves encrypted_content through decode and encode", async () => {
  const thought = {
    id: "rs_1",
    type: "reasoning",
    summary: [{ type: "summary_text", text: "thought" }],
    encrypted_content: "sealed-with-text",
    status: "completed",
  }
  const sealed = {
    id: "rs_2",
    type: "reasoning",
    summary: [],
    encrypted_content: "sealed-only",
    status: "completed",
  }
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "answer" }],
  }
  const upstream = [
    {
      type: "response.created",
      response: {
        id: "resp_1",
        object: "response",
        status: "in_progress",
        model: "test-model",
        output: [],
      },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "rs_1", type: "reasoning", summary: [] },
    },
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_1",
      output_index: 0,
      summary_index: 0,
      delta: "thought",
    },
    { type: "response.output_item.done", output_index: 0, item: thought },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { id: "rs_2", type: "reasoning", summary: [] },
    },
    { type: "response.output_item.done", output_index: 1, item: sealed },
    {
      type: "response.output_item.added",
      output_index: 2,
      item: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 2,
      content_index: 0,
      delta: "answer",
    },
    { type: "response.output_item.done", output_index: 2, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: "test-model",
        output: [thought, sealed, message],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    },
  ]
  async function* source() {
    for (const event of upstream) yield { data: JSON.stringify(event) }
  }
  const events: Array<StreamEvent> = []
  for await (const event of decodeResponsesStream(source(), "test-model"))
    events.push(event)
  const sealedDeltas = events.flatMap((event) =>
    event.type === "part_delta" && event.delta.type === "sealed" ?
      [event.delta.sealed]
    : [],
  )
  expect(
    sealedDeltas.map((sealed) => [sealed.by, sealed.payload.encrypted_content]),
  ).toEqual([
    ["responses", "sealed-with-text"],
    ["responses", "sealed-only"],
  ])
  const frames: Array<{ data?: string }> = []
  async function* replay() {
    for (const event of events) yield event
  }
  for await (const frame of encodeResponsesStream(replay())) frames.push(frame)
  const packets = frames.map(
    (frame) => JSON.parse(frame.data ?? "") as Record<string, unknown>,
  )
  const done = packets
    .filter((packet) => packet.type === "response.output_item.done")
    .map((packet) => packet.item as Record<string, unknown>)
    .filter((item) => item.type === "reasoning")
  expect(done.map((item) => item.encrypted_content)).toEqual([
    "sealed-with-text",
    "sealed-only",
  ])
  const completed = packets.find(
    (packet) => packet.type === "response.completed",
  ) as { response?: { output?: Array<Record<string, unknown>> } } | undefined
  expect(
    completed?.response?.output
      ?.filter((item) => item.type === "reasoning")
      .map((item) => item.encrypted_content),
  ).toEqual(["sealed-with-text", "sealed-only"])
})

test("keeps one Responses item id from added through the terminal snapshot", async () => {
  const reasoning = {
    type: "reasoning",
    id: "rs_consistent",
    summary: [{ type: "summary_text", text: "thought" }],
    encrypted_content: "cipher",
  }
  const frames = [
    {
      type: "response.created",
      response: { id: "resp_1", model: "m", status: "in_progress", output: [] },
    },
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_consistent",
      output_index: 0,
      summary_index: 0,
      delta: "thought",
    },
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        model: "m",
        status: "completed",
        output: [reasoning],
      },
    },
  ]
  const events: StreamEvent[] = []
  for await (const event of decodeResponsesStream(
    (async function* () {
      for (const frame of frames) yield { data: JSON.stringify(frame) }
    })(),
    "m",
  ))
    events.push(event)
  const packets: Array<Record<string, unknown>> = []
  for await (const frame of encodeResponsesStream(
    (async function* () {
      yield* events
    })(),
  ))
    packets.push(JSON.parse(frame.data ?? "") as Record<string, unknown>)

  expect(packets.map((packet) => packet.type)).toContain(
    "response.output_item.added",
  )
  expect(
    (
      packets.find((packet) => packet.type === "response.output_item.added")
        ?.item as { id?: string }
    ).id,
  ).toBe("rs_consistent")
  expect(
    packets
      .filter(
        (packet) => packet.type === "response.reasoning_summary_text.delta",
      )
      .every((packet) => packet.item_id === "rs_consistent"),
  ).toBe(true)
  expect(
    (
      packets.find((packet) => packet.type === "response.output_item.done")
        ?.item as { id?: string }
    ).id,
  ).toBe("rs_consistent")
  const completed = packets.find(
    (packet) => packet.type === "response.completed",
  ) as { response?: { output?: Array<{ id?: string }> } } | undefined
  expect(completed?.response?.output?.[0]?.id).toBe("rs_consistent")
})

test("terminal-only reasoning items keep their payload id across every event", async () => {
  const reasoning = {
    type: "reasoning",
    id: "rs_terminal",
    summary: [],
    encrypted_content: "cipher",
  }
  const frames = [
    {
      type: "response.created",
      response: { id: "resp_2", model: "m", status: "in_progress", output: [] },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_2",
        model: "m",
        status: "completed",
        output: [reasoning],
      },
    },
  ]
  const events: StreamEvent[] = []
  for await (const event of decodeResponsesStream(
    (async function* () {
      for (const frame of frames) yield { data: JSON.stringify(frame) }
    })(),
    "m",
  ))
    events.push(event)
  const packets: Array<Record<string, unknown>> = []
  for await (const frame of encodeResponsesStream(
    (async function* () {
      yield* events
    })(),
  ))
    packets.push(JSON.parse(frame.data ?? "") as Record<string, unknown>)

  expect(
    (
      packets.find((packet) => packet.type === "response.output_item.added")
        ?.item as { id?: string }
    ).id,
  ).toBe("rs_terminal")
  expect(
    (
      packets.find((packet) => packet.type === "response.output_item.done")
        ?.item as { id?: string }
    ).id,
  ).toBe("rs_terminal")
  const completed = packets.find(
    (packet) => packet.type === "response.completed",
  ) as { response?: { output?: Array<{ id?: string }> } } | undefined
  expect(completed?.response?.output?.[0]?.id).toBe("rs_terminal")
})

test("a translated Responses conversation requires full input replay", async () => {
  await expect(
    createTranslatedCall({
      source: "responses",
      target: "messages",
      connection: { id: "messages", protocol: "anthropic-compatible" },
      credential: { id: "cred" },
      routeTarget: {
        protocol: "anthropic-compatible",
        upstreamModelId: "test-model",
      },
      targetPayload: {
        model: "test-model",
        conversation: "conv_1",
        input: "next",
      },
      executor: async () => {
        throw new Error("must not dispatch")
      },
    } as never),
  ).rejects.toThrow("conversation_not_found")
})
