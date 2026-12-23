import { describe, expect, test } from "bun:test"

import { planTranslation } from "~/services/ir"
import {
  encodeChatRequest,
  encodeChatResponse,
  encodeChatStream,
  encodeMessagesRequest,
  encodeMessagesResponse,
  encodeMessagesStream,
} from "~/services/ir/codecs/messages-chat"
import {
  decodeGeminiRequest,
  encodeGeminiRequest,
} from "~/services/ir/codecs/gemini/request"
import {
  decodeGeminiResult,
  encodeGeminiResult,
} from "~/services/ir/codecs/gemini/result"
import {
  decodeGeminiStream,
  encodeGeminiStream,
} from "~/services/ir/codecs/gemini/stream"
import type {
  IRPart,
  RequestIR,
  ResultIR,
  StreamEvent,
} from "~/services/ir/types"
import { GeminiSignatureReplay } from "~/services/protocols/gemini-signature-replay"
import { createTranslatedCall } from "~/services/protocols/wire-pairs"
import type {
  GeminiGenerateContentRequest,
  GeminiStreamEvent,
} from "~/services/protocols/gemini"

describe("gemini request codec", () => {
  test("never replays Gemini thought signatures as Anthropic signatures", async () => {
    const thought = {
      text: "reason",
      thought: true,
      thoughtSignature: "gemini_sig",
    }
    const request = decodeGeminiRequest({
      contents: [{ role: "model", parts: [thought, { text: "answer" }] }],
    })
    const plan = planTranslation(request, { wire: "messages" })
    expect(plan.losses.records).toContainEqual(
      expect.objectContaining({ feature: "signed_thinking", action: "drop" }),
    )
    expect(encodeMessagesRequest(request).messages[0]?.content).toEqual([
      { type: "text", text: "answer" },
    ])
    const response = {
      candidates: [{ content: { parts: [thought] }, finishReason: "STOP" }],
    }
    expect(
      encodeMessagesResponse(decodeGeminiResult(response)).content,
    ).toEqual([{ type: "thinking", thinking: "reason" }])
    async function* upstream() {
      yield { data: JSON.stringify(response) }
    }
    const events = []
    for await (const event of encodeMessagesStream(
      decodeGeminiStream(upstream(), "m"),
    ))
      events.push(event)
    expect(
      events.some(
        (event) =>
          event.type === "content_block_delta"
          && event.delta.type === "signature_delta",
      ),
    ).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "content_block_delta",
        delta: { type: "thinking_delta", thinking: "reason" },
      }),
    )
  })

  test.each([
    { finishReason: "STOP", reason: "tool_calls" },
    { finishReason: "MAX_TOKENS", reason: "max_tokens" },
    { finishReason: "SAFETY", reason: "refusal" },
  ] as const)(
    "maps $finishReason consistently when the model calls tools",
    async ({ finishReason, reason }) => {
      const response = {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: "lookup", args: { city: "Paris" } } },
              ],
            },
            finishReason,
          },
        ],
      }
      expect(decodeGeminiResult(response).stop?.reason).toBe(reason)
      async function* upstream() {
        yield {
          data: JSON.stringify({
            candidates: [{ content: response.candidates[0]!.content }],
          }),
        }
        yield { data: JSON.stringify({ candidates: [{ finishReason }] }) }
      }
      const events = []
      for await (const event of decodeGeminiStream(upstream(), "m"))
        events.push(event)
      expect(events.at(-1)).toMatchObject({
        type: "message_end",
        stop: { reason },
      })
      expect(
        decodeGeminiResult({
          candidates: [
            { content: { parts: [{ text: "answer" }] }, finishReason: "STOP" },
          ],
        }).stop?.reason,
      ).toBe("complete")
    },
  )

  test("preserves generated images in results, assistant history and streaming", async () => {
    const ir: ResultIR = {
      id: "images",
      model: "m",
      source: { wire: "responses" },
      stop: { reason: "complete" },
      parts: [
        { type: "text", text: "before" },
        {
          type: "image",
          source: { type: "base64", mediaType: "image/webp", data: "Zmlyc3Q=" },
        },
        { type: "text", text: "after" },
        {
          type: "image",
          source: { type: "base64", mediaType: "image/jpeg", data: "c2Vjb25k" },
        },
      ],
    }
    const encoded = encodeGeminiResult(ir)
    expect(encoded.candidates?.[0]?.content?.parts).toEqual([
      { text: "before" },
      { inlineData: { mimeType: "image/webp", data: "Zmlyc3Q=" } },
      { text: "after" },
      { inlineData: { mimeType: "image/jpeg", data: "c2Vjb25k" } },
    ])
    expect(decodeGeminiResult(encoded).parts).toEqual(ir.parts)
    const request = encodeGeminiRequest({
      model: "m",
      source: { wire: "responses" },
      instructions: [],
      turns: [{ role: "assistant", parts: ir.parts }],
    })
    expect(decodeGeminiRequest(request).turns[0]?.parts).toEqual(ir.parts)
    async function* upstream() {
      yield { data: JSON.stringify(encoded) }
    }
    const wire: Array<GeminiStreamEvent> = []
    for await (const chunk of encodeGeminiStream(
      decodeGeminiStream(upstream(), "m"),
    ))
      wire.push(chunk)
    async function* replay() {
      yield* wire
    }
    const parts = []
    const text = []
    for await (const event of decodeGeminiStream(replay(), "m")) {
      if (event.type === "part_start" && event.part.type === "image")
        parts.push(event.part)
      if (event.type === "part_delta" && event.delta.type === "text")
        text.push(event.delta.text)
    }
    expect(parts.map((part) => part.source)).toEqual([
      { type: "base64", mediaType: "image/webp", data: "Zmlyc3Q=" },
      { type: "base64", mediaType: "image/jpeg", data: "c2Vjb25k" },
    ])
    expect(text).toEqual(["before", "after"])
  })

  test("round-trips functionCall and text thought signatures, gated by issuer", () => {
    const source: GeminiGenerateContentRequest = {
      model: "gemini-3-pro",
      contents: [
        {
          role: "model",
          parts: [
            {
              functionCall: {
                id: "call_gemini_sig",
                name: "read",
                args: { path: "a" },
              },
              thoughtSignature: "gemini-call-sig-1",
            },
            { text: "answer", thoughtSignature: "gemini-text-sig-1" },
          ],
        },
      ],
    }
    const ir = decodeGeminiRequest(source)
    expect(ir.turns[0]?.parts).toEqual([
      {
        type: "tool_call",
        id: "call_gemini_sig",
        name: "read",
        arguments: JSON.stringify({ path: "a" }),
        signature: { value: "gemini-call-sig-1", by: "gemini" },
      },
      {
        type: "text",
        text: "answer",
        signature: { value: "gemini-text-sig-1", by: "gemini" },
      },
    ])
    expect(encodeGeminiRequest(ir).contents[0]?.parts).toEqual([
      {
        functionCall: {
          id: "call_gemini_sig",
          name: "read",
          args: { path: "a" },
        },
        thoughtSignature: "gemini-call-sig-1",
      },
      { text: "answer", thoughtSignature: "gemini-text-sig-1" },
    ])
    expect(
      planTranslation(ir, { wire: "messages", issuer: "messages-b" }).losses
        .records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "part_signature",
        action: "drop",
        reason: "signature is not valid for the target wire",
      }),
    )
  })

  test("round-trips result part signatures only for the same Gemini issuer", () => {
    const response = {
      responseId: "resp_gemini_sig",
      modelVersion: "gemini-3-pro",
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                functionCall: { id: "call_result_sig", name: "read", args: {} },
                thoughtSignature: "gemini-result-call-sig-1",
              },
              { text: "done", thoughtSignature: "gemini-result-text-sig-1" },
            ],
          },
          finishReason: "STOP",
        },
      ],
    }
    const decoded = decodeGeminiResult(
      response as unknown as Parameters<typeof decodeGeminiResult>[0],
      {
        issuer: "gemini-a",
      },
    )
    expect(decoded.parts).toEqual([
      {
        type: "tool_call",
        id: "call_result_sig",
        name: "read",
        arguments: "{}",
        signature: {
          value: "gemini-result-call-sig-1",
          by: "gemini",
          issuer: "gemini-a",
        },
      },
      {
        type: "text",
        text: "done",
        signature: {
          value: "gemini-result-text-sig-1",
          by: "gemini",
          issuer: "gemini-a",
        },
      },
    ])
    expect(
      encodeGeminiResult(decoded, { issuer: "gemini-a" }).candidates?.[0]
        ?.content?.parts,
    ).toEqual([
      {
        functionCall: { id: "call_result_sig", name: "read", args: {} },
        thoughtSignature: "gemini-result-call-sig-1",
      },
      { text: "done", thoughtSignature: "gemini-result-text-sig-1" },
    ])
    expect(
      encodeGeminiResult(decoded, { issuer: "gemini-b" }).candidates?.[0]
        ?.content?.parts,
    ).toEqual([
      { functionCall: { id: "call_result_sig", name: "read", args: {} } },
      { text: "done" },
    ])
    expect(
      planTranslation(
        {
          model: "m",
          source: { wire: "gemini" },
          instructions: [],
          turns: [
            {
              role: "assistant",
              parts: decoded.parts,
              source: { wire: "gemini", issuer: "gemini-a" },
            },
          ],
        },
        { wire: "gemini", issuer: "gemini-b" },
      ).losses.records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "part_signature",
        action: "drop",
        reason: "part signature belongs to another issuer",
      }),
    )
  })

  test("decodes system instruction, contents and generation config", () => {
    const ir = decodeGeminiRequest({
      model: "gemini-3-pro",
      systemInstruction: { parts: [{ text: "be brief" }] },
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        {
          role: "model",
          parts: [
            { text: "step one", thought: true, thoughtSignature: "sig_1" },
            { text: "hello" },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 128,
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
        stopSequences: ["END"],
        thinkingConfig: { thinkingBudget: 1024, includeThoughts: true },
      },
    })

    expect(ir.model).toBe("gemini-3-pro")
    expect(ir.source.wire).toBe("gemini")
    expect(ir.instructions).toEqual([
      {
        role: "system",
        parts: [{ type: "text", text: "be brief" }],
        source: { wire: "gemini" },
      },
    ])
    expect(ir.turns).toHaveLength(2)
    expect(ir.turns[0]).toEqual({
      role: "user",
      parts: [{ type: "text", text: "hi" }],
      source: { wire: "gemini" },
    })
    expect(ir.turns[1].role).toBe("assistant")
    expect(ir.turns[1].parts[0]).toEqual({
      type: "thinking",
      text: "step one",
      signature: "sig_1",
      signedText: "step one",
      source: { wire: "gemini" },
    })
    expect(ir.turns[1].parts[1]).toEqual({ type: "text", text: "hello" })
    expect(ir.generation).toMatchObject({
      maxOutputTokens: 128,
      temperature: 0.2,
      topP: 0.9,
      topK: 40,
      stopSequences: ["END"],
      reasoning: { budgetTokens: 1024, display: "summarized" },
    })
  })

  test("decodes tools, allowed function names and google_search grounding", () => {
    const ir = decodeGeminiRequest({
      model: "gemini-3-pro",
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: "lookup",
              description: "d",
              parameters: { type: "object" },
            },
          ],
        },
        { google_search: {} },
      ],
      toolConfig: {
        functionCallingConfig: {
          mode: "ANY",
          allowedFunctionNames: ["lookup"],
        },
      },
    })

    expect(ir.tools).toEqual([
      { name: "lookup", description: "d", parameters: { type: "object" } },
    ])
    expect(ir.toolChoice).toEqual({ type: "tool", name: "lookup" })
    expect(ir.generation?.webSearch).toBe(true)
  })

  test("decodes functionCall and functionResponse parts", () => {
    const ir = decodeGeminiRequest({
      model: "gemini-3-pro",
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        {
          role: "model",
          parts: [{ functionCall: { name: "lookup", args: { q: "x" } } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "lookup",
                response: { result: "found" },
              },
            },
          ],
        },
      ],
    })

    expect(ir.turns[1].parts[0]).toEqual({
      type: "tool_call",
      id: "lookup",
      name: "lookup",
      arguments: JSON.stringify({ q: "x" }),
    })
    expect(ir.turns[2].parts[0]).toEqual({
      type: "tool_result",
      callId: "lookup",
      content: [{ type: "text", text: JSON.stringify({ result: "found" }) }],
    })
  })

  test("keeps Gemini topK when encoding a Messages target", () => {
    const ir = decodeGeminiRequest({
      model: "gemini-3-pro",
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { topK: 40 },
    })
    expect(encodeMessagesRequest(ir).top_k).toBe(40)
  })

  test("records decode losses for Gemini parts and system instruction the IR cannot carry", () => {
    const ir = decodeGeminiRequest({
      model: "gemini-3-pro",
      systemInstruction: {
        parts: [
          { text: "be brief" },
          { inlineData: { mimeType: "image/png", data: "AA==" } },
        ],
      },
      contents: [
        { role: "user", parts: [{ text: "run" }] },
        {
          role: "model",
          parts: [
            { executableCode: { language: "PYTHON", code: "print(1)" } },
            { codeExecutionResult: { outcome: "OUTCOME_OK", output: "1" } },
          ],
        },
      ],
    } as unknown as GeminiGenerateContentRequest)
    expect(ir.turns[1]?.parts).toEqual([])
    expect(ir.decodeLosses).toEqual([
      expect.objectContaining({
        path: "systemInstruction.parts[1]",
        feature: "inlineData",
        action: "drop",
      }),
      expect.objectContaining({
        path: "contents[1].parts[0]",
        feature: "executableCode",
        action: "drop",
      }),
      expect.objectContaining({
        path: "contents[1].parts[1]",
        feature: "codeExecutionResult",
        action: "drop",
      }),
    ])
  })

  test("a Gemini functionResponse in a user turn becomes a Messages tool_result", () => {
    const ir = decodeGeminiRequest({
      model: "gemini-3-pro",
      contents: [
        { role: "user", parts: [{ text: "look it up" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: { id: "call_1", name: "lookup", args: { q: "x" } },
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_1",
                name: "lookup",
                response: { result: "found" },
              },
            },
          ],
        },
      ],
    })
    const messages = encodeMessagesRequest(ir).messages
    expect(messages.at(-1)).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_1",
          content: '{"result":"found"}',
        },
      ],
    })
    // The turn must not collapse into the empty-content placeholder.
    expect(JSON.stringify(messages)).not.toContain("(no content)")
  })

  test("round-trips a Gemini request without losing the thought signature", () => {
    const source: GeminiGenerateContentRequest = {
      model: "gemini-3-pro",
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        {
          role: "model",
          parts: [
            { text: "reasoning", thought: true, thoughtSignature: "sig_a" },
            { text: "answer" },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [{ name: "t", parameters: { type: "object" } }],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      generationConfig: { maxOutputTokens: 64 },
    }

    const encoded = encodeGeminiRequest(decodeGeminiRequest(source), {
      stream: false,
    })

    expect(encoded.systemInstruction).toEqual({ parts: [{ text: "sys" }] })
    expect(encoded.contents[0]).toEqual({
      role: "user",
      parts: [{ text: "hi" }],
    })
    expect(encoded.contents[1].parts[0]).toEqual({
      text: "reasoning",
      thought: true,
      thoughtSignature: "sig_a",
    })
    expect(encoded.contents[1].parts[1]).toEqual({ text: "answer" })
    expect(encoded.tools).toEqual([
      { functionDeclarations: [{ name: "t", parameters: { type: "object" } }] },
    ])
    expect(encoded.toolConfig).toEqual({
      functionCallingConfig: { mode: "AUTO" },
    })
    expect(encoded.generationConfig).toEqual({ maxOutputTokens: 64 })
    expect(encoded.stream).toBe(false)
  })

  test("drops a thought signature that did not originate on the Gemini wire", () => {
    const ir = decodeGeminiRequest({
      model: "m",
      contents: [
        {
          role: "model",
          parts: [{ text: "from elsewhere", thought: true }],
        },
      ],
    })
    // Simulate a signature issued by a different wire.
    const thinking = ir.turns[0].parts[0]
    if (thinking.type === "thinking") {
      thinking.signature = "anthropic_sig"
      thinking.signedText = "from elsewhere"
      thinking.source = { wire: "messages" }
    }
    const encoded = encodeGeminiRequest(ir, {})
    expect(encoded.contents[0].parts[0]).toEqual({
      text: "from elsewhere",
      thought: true,
    })
  })

  test("keeps a Gemini file part a file and carries its media signature", async () => {
    const request: GeminiGenerateContentRequest = {
      model: "gemini-3-pro",
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: { mimeType: "application/pdf", data: "QUJD" },
              thoughtSignature: "gemini-file-sig",
            },
          ],
        },
      ],
    }
    const ir = decodeGeminiRequest(request, { issuer: "gemini-a" })
    expect(ir.turns[0]?.parts).toEqual([
      {
        type: "file",
        source: { type: "base64", mediaType: "application/pdf", data: "QUJD" },
        signature: {
          value: "gemini-file-sig",
          by: "gemini",
          issuer: "gemini-a",
        },
      },
    ])
    // Files are a native Gemini carrier, so the preflight must accept them.
    expect(
      planTranslation(ir, { wire: "gemini", issuer: "gemini-a" }).accepted,
    ).toBe(true)
    expect(
      encodeGeminiRequest(ir, { issuer: "gemini-a" }).contents[0]?.parts,
    ).toEqual([
      {
        inlineData: { mimeType: "application/pdf", data: "QUJD" },
        thoughtSignature: "gemini-file-sig",
      },
    ])
    expect(
      encodeGeminiRequest(ir, { issuer: "gemini-b" }).contents[0]?.parts,
    ).toEqual([{ inlineData: { mimeType: "application/pdf", data: "QUJD" } }])
    expect(
      planTranslation(ir, { wire: "gemini", issuer: "gemini-b" }).losses
        .records,
    ).toContainEqual(
      expect.objectContaining({
        feature: "part_signature",
        action: "drop",
        reason: "part signature belongs to another issuer",
      }),
    )

    const result: ResultIR = {
      id: "r",
      model: "m",
      source: { wire: "gemini", issuer: "gemini-a" },
      parts: ir.turns[0]!.parts,
    }
    expect(
      encodeGeminiResult(result, { issuer: "gemini-a" }).candidates?.[0].content
        ?.parts,
    ).toEqual([
      {
        inlineData: { mimeType: "application/pdf", data: "QUJD" },
        thoughtSignature: "gemini-file-sig",
      },
    ])
    async function* frames() {
      yield {
        data: JSON.stringify(
          encodeGeminiResult(result, { issuer: "gemini-a" }),
        ),
      }
    }
    const replayed: Array<IRPart> = []
    for await (const event of decodeGeminiStream(frames(), "m", {
      issuer: "gemini-a",
    }))
      if (event.type === "part_start" && event.part.type === "file")
        replayed.push(event.part)
    expect(replayed).toEqual(ir.turns[0]?.parts)
  })

  test("keeps tool-result media beside the functionResponse", () => {
    const ir: RequestIR = {
      model: "m",
      source: { wire: "gemini" },
      instructions: [],
      turns: [
        {
          role: "assistant",
          parts: [
            { type: "tool_call", id: "call_1", name: "read", arguments: "{}" },
          ],
        },
        {
          role: "tool",
          parts: [
            {
              type: "tool_result",
              callId: "call_1",
              content: [
                { type: "text", text: '{"ok":true}' },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    mediaType: "image/png",
                    data: "QQ==",
                  },
                },
              ],
            },
          ],
        },
      ],
    }
    const encoded = encodeGeminiRequest(ir)
    const userParts = encoded.contents.find(
      (content) => content.role === "user",
    )?.parts
    expect(userParts).toEqual([
      {
        functionResponse: {
          id: "call_1",
          name: "read",
          response: { result: { ok: true } },
        },
      },
      { inlineData: { mimeType: "image/png", data: "QQ==" } },
    ])
  })

  test("a Chat client never receives a Gemini thought signature", async () => {
    const response = {
      responseId: "gemini_chat",
      modelVersion: "gemini-3-pro",
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                text: "why",
                thought: true,
                thoughtSignature: "gemini-thought",
              },
              { text: "answer", thoughtSignature: "gemini-text" },
            ],
          },
          finishReason: "STOP",
        },
      ],
    }
    const decoded = decodeGeminiResult(
      response as unknown as Parameters<typeof decodeGeminiResult>[0],
      { issuer: "gemini-a" },
    )
    const chat = encodeChatResponse(decoded)
    const message = chat.choices[0]?.message as unknown as Record<
      string,
      unknown
    >
    expect(message.signature).toBeUndefined()
    expect(message.reasoning_content).toBe("why")
    expect(JSON.stringify(chat)).not.toContain("gemini-thought")
    expect(JSON.stringify(chat)).not.toContain("gemini-text")

    async function* upstream() {
      yield { data: JSON.stringify(response) }
    }
    const frames: Array<string> = []
    for await (const frame of encodeChatStream(
      decodeGeminiStream(upstream(), "m", { issuer: "gemini-a" }),
    ))
      frames.push(frame.data ?? "")
    const deltas = frames
      .filter((data) => data !== "[DONE]")
      .flatMap(
        (data) =>
          (
            JSON.parse(data) as { choices?: Array<{ delta?: unknown }> }
          ).choices?.map((choice) => choice.delta) ?? [],
      )
    expect(deltas.some((delta) => "signature" in (delta as object))).toBe(false)
    expect(JSON.stringify(deltas)).not.toContain("gemini-thought")
  })

  test("a Chat target request drops Gemini signatures but keeps readable reasoning", () => {
    const ir = decodeGeminiRequest({
      model: "m",
      contents: [
        {
          role: "model",
          parts: [
            { text: "why", thought: true, thoughtSignature: "gemini-thought" },
            { text: "answer" },
          ],
        },
      ],
    })
    const chat = encodeChatRequest(ir, { preserveHistoricalReasoning: true })
    expect(chat.messages[0]?.reasoning_content).toBe("why")
    expect(chat.messages[0]?.signature).toBeUndefined()
    expect(JSON.stringify(chat)).not.toContain("gemini-thought")
  })
})

describe("GeminiSignatureReplay media", () => {
  test("restores a Gemini media signature by media identity", () => {
    const replay = new GeminiSignatureReplay("scope-media")
    replay.observeResult({
      id: "r",
      model: "m",
      source: { wire: "gemini", issuer: "gemini-a" },
      parts: [
        {
          type: "image",
          source: { type: "base64", mediaType: "image/png", data: "QQ==" },
          signature: { value: "media-sig", by: "gemini", issuer: "gemini-a" },
        },
      ],
    })
    const restored = replay.restoreRequest({
      model: "m",
      source: { wire: "messages" },
      instructions: [],
      turns: [
        {
          role: "assistant",
          parts: [
            {
              type: "image",
              source: { type: "base64", mediaType: "image/png", data: "QQ==" },
            },
          ],
        },
        {
          role: "assistant",
          parts: [
            {
              type: "image",
              source: { type: "base64", mediaType: "image/png", data: "QR==" },
            },
          ],
        },
      ],
    })
    expect(restored.turns[0]?.parts[0]).toEqual({
      type: "image",
      source: { type: "base64", mediaType: "image/png", data: "QQ==" },
      signature: { value: "media-sig", by: "gemini", issuer: "gemini-a" },
    })
    expect(restored.turns[1]?.parts[0]).not.toHaveProperty("signature")
  })
})

test("encodes malformed tool arguments as an empty object", () => {
  const ir = decodeGeminiRequest({
    model: "m",
    contents: [
      { role: "model", parts: [{ functionCall: { name: "t", args: {} } }] },
    ],
  })
  const call = ir.turns[0].parts[0]
  if (call.type === "tool_call") call.arguments = '{"truncated":'
  const encoded = encodeGeminiRequest(ir, {})
  expect(encoded.contents[0].parts[0]).toEqual({
    functionCall: { id: "t", name: "t", args: {} },
  })
})

describe("gemini result codec", () => {
  test("decodes candidates, usage and stop reason", () => {
    const ir = decodeGeminiResult({
      responseId: "resp_1",
      modelVersion: "gemini-3-pro",
      candidates: [
        {
          index: 0,
          content: {
            role: "model",
            parts: [{ text: "answer" }, { text: "trace", thought: true }],
          },
          finishReason: "MAX_TOKENS",
        },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        totalTokenCount: 30,
        thoughtsTokenCount: 5,
        cachedContentTokenCount: 3,
      },
    })

    expect(ir.id).toBe("resp_1")
    expect(ir.model).toBe("gemini-3-pro")
    expect(ir.parts).toEqual([
      { type: "text", text: "answer" },
      {
        type: "thinking",
        text: "trace",
        source: { wire: "gemini" },
      },
    ])
    expect(ir.stop).toEqual({ reason: "max_tokens", raw: "MAX_TOKENS" })
    expect(ir.usage).toEqual({
      source: "reported",
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      cacheReadTokens: 3,
      reasoningTokens: 5,
    })
  })

  test("maps a safety block to a refusal stop", () => {
    const ir = decodeGeminiResult({
      promptFeedback: { blockReason: "SAFETY" },
    })
    expect(ir.stop).toEqual({ reason: "refusal", raw: "SAFETY" })
  })

  test("encodes an IR result back into the Gemini shape", () => {
    const encoded = encodeGeminiResult(
      decodeGeminiResult({
        responseId: "resp_2",
        modelVersion: "gemini-3-pro",
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                { text: "trace", thought: true, thoughtSignature: "sig_z" },
                { text: "answer" },
                { functionCall: { name: "t", args: { a: 1 } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6 },
      }),
    )

    expect(encoded.responseId).toBe("resp_2")
    expect(encoded.candidates?.[0].finishReason).toBe("STOP")
    expect(encoded.candidates?.[0].content?.parts).toEqual([
      { text: "trace", thought: true, thoughtSignature: "sig_z" },
      { text: "answer" },
      { functionCall: { id: "t", name: "t", args: { a: 1 } } },
    ])
    expect(encoded.usageMetadata).toEqual({
      promptTokenCount: 4,
      candidatesTokenCount: 6,
    })
  })
})

describe("gemini stream codec", () => {
  async function encode(
    events: Array<StreamEvent>,
    options: { issuer?: string } = {},
  ) {
    const output = []
    for await (const frame of encodeGeminiStream(
      (async function* () {
        yield* events
        yield { type: "message_end", stop: { reason: "complete" } } as const
      })(),
      "",
      options,
    ))
      output.push(JSON.parse(frame.data ?? "{}"))
    return output
  }

  test.each([false, true])(
    "does not report truncated output as STOP (terminal event: %s)",
    async (terminal) => {
      async function* source(): AsyncIterable<StreamEvent> {
        yield {
          type: "part_start",
          partId: "text",
          index: 0,
          part: { type: "text", text: "partial" },
        }
        if (terminal)
          yield {
            type: "message_end",
            stop: { reason: "incomplete" },
            status: "incomplete",
          }
      }
      const frames = []
      for await (const frame of encodeGeminiStream(source()))
        frames.push(JSON.parse(frame.data ?? "{}"))
      expect(frames[0]?.candidates[0].content.parts).toEqual([
        { text: "partial" },
      ])
      expect(frames.at(-1)).toMatchObject({ error: { code: 502 } })
      expect(
        frames.some((frame) =>
          frame.candidates?.some(
            (candidate: { finishReason?: string }) =>
              candidate.finishReason === "STOP",
          ),
        ),
      ).toBe(false)
      expect(
        (
          await encode([
            {
              type: "message_end",
              stop: { reason: "max_tokens" },
              status: "incomplete",
            },
          ])
        ).at(-1),
      ).toMatchObject({ candidates: [{ finishReason: "MAX_TOKENS" }] })
    },
  )

  test("aggregates interleaved tools by identity without delaying text", async () => {
    const output = await encode([
      {
        type: "part_start",
        partId: "a",
        index: 0,
        part: { type: "tool_call", id: "a", name: "first", arguments: '{"q":' },
      },
      {
        type: "part_start",
        partId: "b",
        index: 1,
        part: {
          type: "tool_call",
          id: "b",
          name: "second",
          arguments: '{"n":2}',
        },
      },
      {
        type: "part_delta",
        partId: "text",
        index: 2,
        delta: { type: "text", text: "live" },
      },
      { type: "part_end", partId: "b", index: 1 },
      {
        type: "part_delta",
        partId: "a",
        index: 0,
        delta: { type: "tool_arguments", text: '"value"}' },
      },
      { type: "part_end", partId: "a", index: 0 },
    ])
    expect(
      output.flatMap((frame) => frame.candidates[0].content.parts),
    ).toEqual([
      { text: "live" },
      { functionCall: { id: "b", name: "second", args: { n: 2 } } },
      { functionCall: { id: "a", name: "first", args: { q: "value" } } },
    ])
  })

  test("does not emit unfinished tools or consume beyond an error", async () => {
    const output = await encode([
      {
        type: "part_start",
        partId: "a",
        index: 0,
        part: { type: "tool_call", id: "a", name: "first", arguments: "" },
      },
      {
        type: "error",
        error: { type: "UNAVAILABLE", status: 503, message: "failed" },
      },
      { type: "part_end", partId: "a", index: 0 },
    ])
    expect(output).toEqual([
      { error: { code: 503, message: "failed", status: "UNAVAILABLE" } },
    ])
  })

  test.each([false, true])(
    "preserves late upstream errors (with malformed prelude: %s)",
    async (malformed) => {
      async function* upstream() {
        if (malformed) {
          yield { data: "bad json" }
          yield { data: "null" }
        }
        yield* frames([
          { candidates: [{ content: { parts: [{ text: "partial" }] } }] },
          {
            error: {
              code: 429,
              message: "quota",
              status: "RESOURCE_EXHAUSTED",
            },
          },
          { candidates: [{ finishReason: "STOP" }] },
        ])
      }
      const events = []
      for await (const event of decodeGeminiStream(upstream(), "m"))
        events.push(event)
      expect(events.at(-1)).toEqual({
        type: "error",
        error: { status: 429, message: "quota", type: "RESOURCE_EXHAUSTED" },
      })
      expect(events.some((event) => event.type === "message_end")).toBe(false)
    },
  )

  test("only emits Gemini signatures, including initial and incremental signatures", async () => {
    const parts: ResultIR["parts"] = [
      {
        type: "thinking",
        text: "foreign",
        signature: "bad",
        signedText: "foreign",
        source: { wire: "messages" },
      },
      {
        type: "thinking",
        text: "native",
        signature: "good",
        signedText: "native",
        source: { wire: "gemini" },
      },
      {
        type: "thinking",
        text: "changed",
        signature: "stale",
        signedText: "original",
        source: { wire: "gemini" },
      },
    ]
    const result = encodeGeminiResult({
      id: "r",
      model: "m",
      source: { wire: "gemini" },
      parts,
    })
    expect(
      result.candidates?.[0].content?.parts?.map(
        (part) => part.thoughtSignature,
      ),
    ).toEqual([undefined, "good", undefined])
    const events: Array<StreamEvent> = []
    parts.forEach((part, index) => {
      events.push({ type: "part_start", partId: String(index), index, part })
      events.push({
        type: "part_delta",
        partId: String(index),
        index,
        delta: { type: "signature", text: `delta_${index}` },
      })
      events.push({ type: "part_end", partId: String(index), index })
    })
    const output = await encode(events)
    expect(
      output
        .flatMap((frame) => frame.candidates[0].content.parts)
        .map((part) => part.thoughtSignature)
        .filter(Boolean),
    ).toEqual(["good", "delta_1", "delta_2"])
  })

  test("streams functionCall and text thought signatures only for the same issuer", async () => {
    const events: StreamEvent[] = []
    for await (const event of decodeGeminiStream(
      frames([
        {
          responseId: "gemini_stream_sig",
          modelVersion: "gemini-3-pro",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "hi", thoughtSignature: "gemini-stream-text-sig-1" },
                ],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: {
                      id: "call_stream_sig",
                      name: "read",
                      args: {},
                    },
                    thoughtSignature: "gemini-stream-call-sig-1",
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        },
      ]),
      "gemini-3-pro",
      { issuer: "gemini-stream-a" },
    ))
      events.push(event)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "part_delta",
        delta: expect.objectContaining({
          type: "signature",
          text: "gemini-stream-text-sig-1",
          by: "gemini",
          issuer: "gemini-stream-a",
        }),
      }),
    )
    const signatures = (output: Array<Record<string, unknown>>) =>
      output
        .flatMap(
          (frame) =>
            (
              frame.candidates as Array<{
                content?: { parts?: Array<{ thoughtSignature?: string }> }
              }>
            )[0]?.content?.parts ?? [],
        )
        .map((part) => part.thoughtSignature)
        .filter(Boolean)
    expect(
      signatures(await encode(events, { issuer: "gemini-stream-a" })),
    ).toEqual(["gemini-stream-text-sig-1", "gemini-stream-call-sig-1"])
    expect(
      signatures(await encode(events, { issuer: "gemini-stream-b" })),
    ).toEqual([])
  })

  async function* frames(events: Array<Record<string, unknown>>) {
    for (const event of events) yield { data: JSON.stringify(event) }
  }

  test("decodes SSE frames into incremental events and back", async () => {
    const upstream = frames([
      {
        candidates: [
          { index: 0, content: { role: "model", parts: [{ text: "Hel" }] } },
        ],
      },
      {
        candidates: [
          { index: 0, content: { role: "model", parts: [{ text: "lo" }] } },
        ],
      },
      {
        candidates: [{ index: 0, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 },
      },
    ])

    const events: Array<StreamEvent> = []
    for await (const event of decodeGeminiStream(upstream, "gemini-3-pro"))
      events.push(event)

    expect(events[0]).toMatchObject({
      type: "message_start",
      model: "gemini-3-pro",
      source: { wire: "gemini" },
    })
    const deltas = events.filter((event) => event.type === "part_delta")
    expect(deltas.map((event) => event.delta)).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ])
    expect(events.at(-1)).toMatchObject({
      type: "message_end",
      stop: { reason: "complete", raw: "STOP" },
      status: "completed",
    })

    const reencoded: Array<{ data?: string }> = []
    for await (const frame of encodeGeminiStream(
      (async function* () {
        for (const event of events) yield event
      })(),
      "gemini-3-pro",
    ))
      reencoded.push(frame)

    const parsed = reencoded
      .map((frame) => JSON.parse(frame.data ?? "{}"))
      .flatMap((value) => value.candidates?.[0]?.content?.parts ?? [])
      .map((part: { text?: string }) => part.text)
      .filter(Boolean)
    expect(parsed).toEqual(["Hel", "lo"])
    const last = JSON.parse(reencoded.at(-1)?.data ?? "{}")
    expect(last.candidates[0].finishReason).toBe("STOP")
    expect(last.usageMetadata).toEqual({
      promptTokenCount: 1,
      candidatesTokenCount: 2,
    })
  })

  test("keeps thought parts separate from text", async () => {
    const upstream = frames([
      {
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                { text: "trace", thought: true, thoughtSignature: "sig_1" },
              ],
            },
          },
        ],
      },
      {
        candidates: [
          { index: 0, content: { role: "model", parts: [{ text: "out" }] } },
        ],
      },
    ])

    const kinds: Array<string> = []
    const signatures: Array<string> = []
    for await (const event of decodeGeminiStream(upstream, "m")) {
      if (event.type === "part_start") kinds.push(event.part.type)
      if (event.type === "part_delta" && event.delta.type === "signature")
        signatures.push(event.delta.text)
    }
    expect(kinds).toEqual(["thinking", "text"])
    expect(signatures).toEqual(["sig_1"])
  })

  test("encodeGeminiStream merges usage updates and clears pending on settlement", async () => {
    const events: Array<
      | {
          type: "message_start"
          id: string
          model: string
          source: { wire: "gemini" }
        }
      | {
          type: "usage"
          usage: {
            source: "reported"
            inputTokens?: number
            outputTokens?: number
            usagePending?: boolean
          }
        }
      | {
          type: "message_end"
          stop: { reason: "complete" }
          status: "completed"
        }
    > = [
      {
        type: "message_start",
        id: "resp_merge",
        model: "gemini-3-pro",
        source: { wire: "gemini" },
      },
      {
        type: "usage",
        usage: {
          source: "reported",
          inputTokens: 0,
          outputTokens: 0,
          usagePending: true,
        },
      },
      {
        type: "usage",
        usage: {
          source: "reported",
          inputTokens: 120,
          outputTokens: 15,
        },
      },
      {
        type: "usage",
        usage: {
          source: "reported",
          inputTokens: 0,
          outputTokens: 0,
          usagePending: true,
        },
      },
      {
        type: "message_end",
        stop: { reason: "complete" },
        status: "completed",
      },
    ]

    const out = []
    for await (const frame of encodeGeminiStream(
      (async function* () {
        for (const event of events) yield event
      })(),
      "gemini-3-pro",
    )) {
      out.push(
        JSON.parse(frame.data ?? "{}") as {
          usageMetadata?: Record<string, unknown>
        },
      )
    }
    expect(out.at(-1)?.usageMetadata).toEqual({
      promptTokenCount: 120,
      candidatesTokenCount: 15,
    })
  })
})

test.each([false, true])(
  "a Messages tool turn replays Gemini thought and call signatures for the same connection (stream=%s)",
  async (stream) => {
    const sent: Array<Record<string, unknown>> = []
    const call = async (
      body: Record<string, unknown>,
      connectionId = "gemini-replay-conn",
    ) => {
      const result = await createTranslatedCall({
        source: "messages",
        target: "gemini",
        connection: {
          id: connectionId,
          protocol: "gemini-native",
          baseUrl: "https://gemini.example",
        },
        credential: { id: "gemini-replay-cred", value: "gemini-secret" },
        routeTarget: {
          protocol: "gemini-native",
          upstreamModelId: "gemini-3-pro-preview",
        },
        ctx: { transcriptScopeId: "gemini-replay-caller" },
        targetPayload: body,
        executor: async ({ payload: captured }: { payload: unknown }) => {
          sent.push(captured as Record<string, unknown>)
          const chunk = {
            responseId: "gemini-response-1",
            modelVersion: "gemini-3-pro-preview",
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      text: "thinking",
                      thought: true,
                      thoughtSignature: "gemini-replay-thought-1",
                    },
                    {
                      text: "answer",
                      thoughtSignature: "gemini-replay-text-1",
                    },
                    {
                      functionCall: {
                        id: "call_gemini_replay",
                        name: "read",
                        args: { path: "a" },
                      },
                      thoughtSignature: "gemini-replay-call-1",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
          }
          if (!stream)
            return {
              credentialId: "gemini-replay-cred",
              response: chunk,
            }
          return {
            credentialId: "gemini-replay-cred",
            response: (async function* () {
              yield { data: JSON.stringify(chunk) }
            })(),
          }
        },
      } as never)
      return result.response
    }
    const toolUseId = async (response: unknown) => {
      if (!stream) {
        const body = response as {
          content: Array<{ type: string; id?: string }>
        }
        return body.content.find((block) => block.type === "tool_use")?.id ?? ""
      }
      let id = ""
      for await (const frame of response as AsyncIterable<{
        data?: string
      }>) {
        const event = JSON.parse(frame.data ?? "{}") as {
          type?: string
          content_block?: { type?: string; id?: string }
        }
        if (
          event.type === "content_block_start"
          && event.content_block?.type === "tool_use"
        )
          id = event.content_block.id ?? ""
      }
      return id
    }
    const drain = async (response: unknown) => {
      if (stream)
        for await (const _frame of response as AsyncIterable<unknown>) {
          /* consume the translated stream so signatures are observed */
        }
    }
    const tools = [
      {
        name: "read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ]
    const firstBody = {
      model: "gemini-3-pro-preview",
      max_tokens: 256,
      stream,
      tools,
      messages: [{ role: "user", content: "read it" }],
    }
    const first = await call(firstBody)
    const id = await toolUseId(first)
    expect(id).toBe("call_gemini_replay")
    const secondBody = {
      ...firstBody,
      messages: [
        { role: "user", content: "read it" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "thinking" },
            { type: "text", text: "answer" },
            {
              type: "tool_use",
              id,
              name: "read",
              input: { path: "a" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: "file contents",
            },
          ],
        },
      ],
    }
    await drain(await call(secondBody))
    const sentContents = sent[1]?.contents as Array<{
      role?: string
      parts?: Array<Record<string, unknown>>
    }>
    const modelParts =
      sentContents.find((content) => content.role === "model")?.parts ?? []
    expect(modelParts).toContainEqual({
      text: "thinking",
      thought: true,
      thoughtSignature: "gemini-replay-thought-1",
    })
    expect(modelParts).toContainEqual({
      text: "answer",
      thoughtSignature: "gemini-replay-text-1",
    })
    expect(modelParts).toContainEqual({
      functionCall: {
        id: "call_gemini_replay",
        name: "read",
        args: { path: "a" },
      },
      thoughtSignature: "gemini-replay-call-1",
    })
    await drain(await call(secondBody, `gemini-other-connection-${stream}`))
    const otherContents = sent[2]?.contents as Array<{
      role?: string
      parts?: Array<Record<string, unknown>>
    }>
    const otherParts =
      otherContents.find((content) => content.role === "model")?.parts ?? []
    expect(otherParts).toContainEqual({
      text: "thinking",
      thought: true,
    })
    expect(otherParts).toContainEqual({
      text: "answer",
    })
    expect(otherParts).toContainEqual({
      functionCall: {
        id: "call_gemini_replay",
        name: "read",
        args: { path: "a" },
      },
    })
    expect(JSON.stringify(otherParts)).not.toContain("thoughtSignature")
  },
)
