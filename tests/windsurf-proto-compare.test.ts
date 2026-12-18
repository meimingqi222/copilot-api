import { describe, expect, spyOn, test } from "bun:test"

import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import type { AnthropicMessagesPayload } from "~/services/protocols/anthropic/types"

import { parseMessage } from "~/services/windsurf/protobuf"
import {
  buildRequest,
  resolveSystemPrompt,
} from "~/services/windsurf/request-builders"
import { fingerprintWindsurfRequest } from "~/services/windsurf/request-fingerprint"

function decodeFramedPayload(framed: Uint8Array): Uint8Array {
  if (framed.length < 5) return framed
  const flags = framed[0]
  const payload = framed.subarray(5)
  if (flags === 1 || flags === 3) {
    return new Uint8Array(Bun.gunzipSync(Buffer.from(payload)))
  }
  return payload
}

function topLevelFields(payload: Uint8Array): Array<number> {
  return parseMessage(payload, 0, 6)
    .map((n) => n.field)
    .sort((a, b) => a - b)
}

function metadataFields(payload: Uint8Array): Array<number> {
  const meta = parseMessage(payload, 0, 6).find((n) => n.field === 1 && n.sub)
  return (meta?.sub ?? []).map((n) => n.field).sort((a, b) => a - b)
}

function assistantMessageFields(payload: Uint8Array): Array<number> {
  const message = parseMessage(payload, 0, 6).find(
    (n) => n.field === 3 && n.sub,
  )
  return (message?.sub ?? []).map((n) => n.field).sort((a, b) => a - b)
}

function assistantMessageId(payload: Uint8Array): string | undefined {
  const message = parseMessage(payload, 0, 6).find(
    (n) => n.field === 3 && n.sub,
  )
  const id = message?.sub?.find((n) => n.field === 1)
  return id?.raw ? new TextDecoder().decode(id.raw) : undefined
}

function messageNodeCount(payload: Uint8Array): number {
  return parseMessage(payload, 0, 6).filter((n) => n.field === 3 && n.sub)
    .length
}

/** Reads a string subfield off the first ChatMessagePrompt. */
function assistantMessageString(
  payload: Uint8Array,
  field: number,
): string | undefined {
  const message = parseMessage(payload, 0, 6).find(
    (n) => n.field === 3 && n.sub,
  )
  const node = message?.sub?.find((n) => n.field === field)
  return node?.raw ? new TextDecoder().decode(node.raw) : undefined
}

describe("Devin Messages prompt boundaries", () => {
  test("keeps mid-history notices behind pending results and sniffs image bytes", async () => {
    const framed = await buildRequest({
      apiKey: "test",
      requestModel: "gemini-test",
      cascadeId: "notice",
      payload: {
        model: "gemini-test",
        messages: [
          { role: "system", content: "Initial instruction" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "read",
                type: "function",
                function: { name: "read", arguments: "{}" },
              },
            ],
          },
          { role: "system", content: "Notice after call" },
          {
            role: "tool",
            tool_call_id: "read",
            content: [
              { type: "text", text: "File result" },
              {
                type: "image_url",
                image_url: { url: "data:image/jpeg;base64,iVBORw0KGgo=" },
              },
            ],
          },
          { role: "user", content: "Next" },
        ],
      },
    })
    const fields = parseMessage(decodeFramedPayload(framed), 0, 0)
    const prompts = fields
      .filter((node) => node.field === 3)
      .map((node) => parseMessage(node.raw!, 0, 0))
    const text = (nodes: typeof fields, field: number) =>
      new TextDecoder().decode(nodes.find((node) => node.field === field)?.raw)
    expect(text(fields, 2)).toBe("Initial instruction")
    expect(prompts.map((nodes) => text(nodes, 3))).toEqual([
      "",
      "File result",
      "Notice after call",
      "Next",
    ])
    const image = parseMessage(
      prompts[1].find((node) => node.field === 10)!.raw!,
      0,
      0,
    )
    expect(text(image, 2)).toBe("image/png")
  })

  test("retains system and text cache boundaries and repairs interrupted tools in order", async () => {
    const messagesPayload: AnthropicMessagesPayload = {
      model: "claude-test",
      max_tokens: 77,
      system: [
        {
          type: "text",
          text: "x-anthropic-billing-header: changing\n\nStable",
          cache_control: { type: "ephemeral" },
        },
        { type: "text", text: "Second instruction" },
      ],
      tools: [
        {
          name: "read",
          description: "Long description ".repeat(700),
          input_schema: { type: "object" },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "First" },
            {
              type: "text",
              text: "Second",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "call-A", name: "read", input: {} },
            { type: "tool_use", id: "call-B", name: "read", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call-B",
              content: "denied",
              is_error: true,
            },
            { type: "text", text: "Continue" },
          ],
        },
      ],
    }
    const framed = await buildRequest({
      payload: {
        model: "claude-test",
        messages: [{ role: "user", content: "flattened fallback" }],
      },
      messagesPayload,
      apiKey: "test-key",
      requestModel: "claude-test",
      cascadeId: "native-boundaries",
      turnIndex: 0,
    })
    const fields = parseMessage(decodeFramedPayload(framed), 0, 0)
    const prompts = fields
      .filter((node) => node.field === 3)
      .map((node) => parseMessage(node.raw!, 0, 0))
    const text = (nodes: typeof fields, field: number) =>
      new TextDecoder().decode(nodes.find((node) => node.field === field)?.raw)
    expect(prompts.map((nodes) => text(nodes, 3))).toEqual([
      "First",
      "Second",
      "",
      "Error: denied",
      "Tool use was interrupted and did not produce a result.",
      "Continue",
    ])
    expect(text(fields, 2)).toContain("Long description ".repeat(700).trim())
    expect(text(fields, 2)).toContain("Stable")
    expect(text(fields, 2)).toContain("Second instruction")
    expect(
      prompts.map((nodes) => nodes.some((node) => node.field === 8)),
    ).toEqual([false, true, false, false, false, false])
    expect(text(prompts[3], 7)).toBe("call-B")
    expect(text(prompts[4], 7)).toBe("call-A")
    const tools = fields.filter((node) => node.field === 10)
    expect(text(parseMessage(tools[0].raw!, 0, 0), 2)).toContain(
      "<tool_descriptions>",
    )
    expect(JSON.stringify(messagesPayload)).toContain("changing")
  })
})

describe("Windsurf proto — buildRequest fingerprint", () => {
  const basePayload: ChatCompletionsPayload = {
    model: "swe-1-6",
    messages: [{ role: "user", content: "hello" }],
    tools: [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    stream: true,
  }

  test("small requests use a plain Connect envelope", async () => {
    const built = await buildRequest({
      payload: basePayload,
      apiKey: "test-key",
      requestModel: "MODEL_TEST",
      cascadeId: "small",
      turnIndex: 0,
    })
    expect(built[0]).toBe(0)
    expect(fingerprintWindsurfRequest(built).model).toBe("MODEL_TEST")
  })

  test.each([
    [0, 0.3, 0.000001, 0.3],
    [0.2, 0, 0.2, 0.000001],
    [undefined, undefined, 1, 0.95],
  ])(
    "encodes temperature %s and top_p %s without upstream zero rejection",
    async (temperature, top_p, expectedTemperature, expectedTopP) => {
      const built = await buildRequest({
        payload: { ...basePayload, temperature, top_p },
        apiKey: "test-key",
        requestModel: "swe-2-flash-medium",
        cascadeId: "temperature",
        turnIndex: 0,
      })
      const configuration = parseMessage(decodeFramedPayload(built), 0, 0).find(
        (node) => node.field === 8,
      )
      const fields = parseMessage(configuration!.raw!, 0, 0)
      // Native CLI sampling: top_k 40, max_newlines 400, no first_temperature
      // and no synthetic stop patterns.
      expect(fields.find((node) => node.field === 7)?.varint).toBe(40)
      expect(fields.find((node) => node.field === 3)?.varint).toBe(400)
      expect(fields.some((node) => node.field === 6 || node.field === 9)).toBe(
        false,
      )
      for (const [field, expected] of [
        [5, expectedTemperature],
        [8, expectedTopP],
      ] as const) {
        const bytes = fields.find((node) => node.field === field)!.raw!
        expect(
          new DataView(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength,
          ).getFloat64(0, true),
        ).toBe(expected)
      }
    },
  )

  test("parallel tool calls follow the model's catalog feature", async () => {
    const disabled = async (parallelToolCalls?: boolean) =>
      parseMessage(
        decodeFramedPayload(
          await buildRequest({
            payload: basePayload,
            apiKey: "test-key",
            requestModel: "swe-2-1-high",
            parallelToolCalls,
            cascadeId: "parallel",
            turnIndex: 0,
          }),
        ),
        0,
        0,
      ).find((node) => node.field === 11)?.varint
    expect(Number(await disabled(true))).toBe(0)
    expect(Number(await disabled(undefined))).toBe(1)
  })

  test("large requests compress without calling the blocking gzip codec", async () => {
    const content = "long history ".repeat(10000)
    const sync = spyOn(Bun, "gzipSync")
    let built: Uint8Array
    try {
      built = await buildRequest({
        payload: { ...basePayload, messages: [{ role: "user", content }] },
        apiKey: "test-key",
        requestModel: "MODEL_TEST",
        cascadeId: "large",
        turnIndex: 0,
      })
      expect(sync).not.toHaveBeenCalled()
    } finally {
      sync.mockRestore()
    }
    expect(built[0]).toBe(1)
    const message = parseMessage(decodeFramedPayload(built), 0, 0).find(
      (n) => n.field === 3,
    )
    const text = parseMessage(message!.raw!, 0, 0).find((n) => n.field === 3)
    expect(new TextDecoder().decode(text!.raw)).toBe(content)
  })

  test.each(["before", "during"])(
    "request compression honours cancellation %s encoding",
    async (when) => {
      const controller = new AbortController()
      if (when === "before") controller.abort(new Error("cancelled"))
      let encoded = false
      const pending = buildRequest({
        payload: {
          ...basePayload,
          messages: [{ role: "user", content: "large history ".repeat(10000) }],
        },
        apiKey: "test-key",
        requestModel: "MODEL_TEST",
        cascadeId: "cancel",
        turnIndex: 0,
        signal: controller.signal,
        onEncoded: () => {
          encoded = true
        },
      })
      if (when === "during") controller.abort(new Error("cancelled"))
      await expect(pending).rejects.toThrow("cancelled")
      expect(encoded).toBe(false)
    },
  )

  test("produces oh-my-pi aligned top-level and metadata fields", async () => {
    const built = await buildRequest({
      payload: basePayload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
      promptId: "b0f93684-49e4-4b6a-b5ed-02242d37b9ba",
    })

    const builtPayload = decodeFramedPayload(built)
    const top = topLevelFields(builtPayload)
    const meta = metadataFields(builtPayload)
    const fp = fingerprintWindsurfRequest(built)

    // Field 22 omitted (CPA parity): a random per-request session_id there
    // overrode stable f15/f16 and destroyed prompt-cache affinity.
    expect(top).toEqual([1, 2, 3, 7, 8, 10, 11, 12, 13, 15, 16, 17, 20, 21])
    expect(meta).toEqual([1, 2, 3, 4, 5, 7, 12, 28])

    expect(fp.requestType).toBe(5) // CASCADE
    expect(fp.plannerMode).toBe(1) // DEFAULT
    expect(fp.model).toBe("MODEL_PRIVATE_11")
    expect(fp.cascadeId).toBe("cc232f62-2495-407a-bd78-502af5ece433")
    expect(fp.promptId).toBe("b0f93684-49e4-4b6a-b5ed-02242d37b9ba")
    expect(fp.executionId).toBeUndefined()
    expect(fp.toolCount).toBe(1)
    expect(fp.messageCount).toBe(1)
    expect(fp.hasSystemPrompt).toBe(true)
    expect(fp.configurationFields).toEqual([1, 2, 3, 5, 7, 8])

    expect(fp.metadata.f1).toBe("devin-cli")
    expect(fp.metadata.f12).toBe("chisel")
    expect(fp.metadata.f4).toBe("en")
    expect(fp.metadata.f3).toMatch(/^devin-session-token\$test/)
    expect(fp.metadata.f5).toBeDefined()
    expect(fp.metadata.f8).toBeUndefined()
    expect(fp.metadata.f21).toBeUndefined()
    expect(fp.metadata.f28).toBe("chisel")
    expect(fp.metadata.f31).toBeUndefined()
  })

  test("omits prompt_id field when not provided", async () => {
    const built = await buildRequest({
      payload: basePayload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const top = topLevelFields(decodeFramedPayload(built))
    expect(top).not.toContain(17)
  })

  test("never writes field 22 (random session_id would break KV cache)", async () => {
    const first = await buildRequest({
      payload: basePayload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
      promptId: "b0f93684-49e4-4b6a-b5ed-02242d37b9ba",
    })
    const second = await buildRequest({
      payload: basePayload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
      promptId: "b0f93684-49e4-4b6a-b5ed-02242d37b9ba",
    })

    expect(topLevelFields(decodeFramedPayload(first))).not.toContain(22)
    expect(topLevelFields(decodeFramedPayload(second))).not.toContain(22)
    expect(fingerprintWindsurfRequest(first).executionId).toBeUndefined()
    expect(fingerprintWindsurfRequest(second).executionId).toBeUndefined()
  })

  test("omits tools when no tools are provided", async () => {
    const payload: ChatCompletionsPayload = {
      model: "swe-1-6",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    }

    const built = await buildRequest({
      payload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const fp = fingerprintWindsurfRequest(built)
    expect(fp.toolCount).toBe(0)
  })

  test("forwards historical reasoning_content as reasoning_text", async () => {
    const payload: ChatCompletionsPayload = {
      ...basePayload,
      messages: [
        {
          role: "assistant",
          content: "answer",
          reasoning_content: "private reasoning",
        },
      ],
    }

    const built = await buildRequest({
      payload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    expect(assistantMessageFields(decodeFramedPayload(built))).toContain(11)
    expect(assistantMessageId(decodeFramedPayload(built))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
  })

  test("keeps reasoning-only assistant history", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: null,
            reasoning_content: "private reasoning",
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    expect(assistantMessageFields(decodeFramedPayload(built))).toContain(11)
  })

  test("forwards historical reasoning signatures in the correct field", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: "answer",
            reasoning_content: "private reasoning",
            signature: "sig-1",
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    expect(assistantMessageFields(decodeFramedPayload(built))).toEqual([
      1, 2, 3, 11, 12, 18,
    ])
  })

  test.each(["part", "top-level", "mismatched"])(
    "extracts only paired signatures from reasoning content parts (%s)",
    async (location) => {
      const built = await buildRequest({
        payload: {
          ...basePayload,
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "reasoning",
                  text: "private reasoning",
                  signature: location === "part" ? "sig-2" : undefined,
                },
                { type: "text", text: "answer" },
              ],
              reasoning_text:
                location === "mismatched" ? "edited reasoning" : (
                  "private reasoning"
                ),
              reasoning_opaque: "top-sig",
            },
          ],
        },
        apiKey: "test-key",
        requestModel: "MODEL_PRIVATE_11",
        cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
      })

      expect(assistantMessageString(decodeFramedPayload(built), 12)).toBe(
        location === "part" ? "sig-2"
        : location === "top-level" ? "top-sig"
        : undefined,
      )
    },
  )

  test("round-trips its own reply: reasoning_opaque returns as field 12", async () => {
    // The exact assistant message shape `collect-response.ts` hands back, fed
    // straight into the next request. Windsurf emits the signature as
    // `reasoning_opaque`, so the request side has to accept that spelling or
    // every multi-turn conversation loses its signatures.
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: "the answer",
            reasoning_text: "private reasoning",
            reasoning_opaque: "sig-from-windsurf",
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const decoded = decodeFramedPayload(built)
    expect(assistantMessageString(decoded, 11)).toBe("private reasoning")
    expect(assistantMessageString(decoded, 12)).toBe("sig-from-windsurf")
  })

  test("an empty top-level alias does not shadow reasoning content parts", async () => {
    // Upstreams routinely emit `reasoning_content: ""` on turns without
    // thinking, and a client replaying such a turn sends the empty string back
    // alongside the real reasoning it carries as parts. `??` would stop at the
    // empty string and drop the chain of thought.
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            reasoning_content: "",
            content: [
              { type: "reasoning", text: "private reasoning" },
              { type: "text", text: "the answer" },
            ],
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    expect(assistantMessageString(decodeFramedPayload(built), 11)).toBe(
      "private reasoning",
    )
  })

  test("forwards top-level `reasoning` (OpenRouter spelling)", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          { role: "assistant", content: "answer", reasoning: "private" },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    expect(assistantMessageString(decodeFramedPayload(built), 11)).toBe(
      "private",
    )
  })

  test("keeps interleaved thinking signatures on separate upstream prompts", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "inspect alpha", signature: "sig-a" },
              { type: "text", text: "Reading alpha." },
              { type: "reasoning", text: "then beta", signature: "sig-b" },
            ],
            // Compatibility aliases must not override the per-block identities.
            reasoning_text: "inspect alphathen beta",
            reasoning_opaque: "sig-asig-b",
            tool_calls: [
              {
                id: "call_beta",
                type: "function",
                function: {
                  name: "read_file",
                  arguments: '{"path":"beta"}',
                },
              },
            ],
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "claude-opus-5-5",
      cascadeId: "interleaved-signatures",
      turnIndex: 0,
    })
    const prompts = parseMessage(decodeFramedPayload(built), 0, 0)
      .filter((node) => node.field === 3)
      .map((node) => parseMessage(node.raw!, 0, 0))
    const text = (fields: (typeof prompts)[number], field: number) => {
      const raw = fields.find((node) => node.field === field)?.raw
      return raw ? new TextDecoder().decode(raw) : undefined
    }
    expect(
      prompts.map((fields) => [
        text(fields, 3),
        text(fields, 11),
        text(fields, 12),
        text(fields, 18),
      ]),
    ).toEqual([
      ["Reading alpha.", "inspect alpha", "sig-a", "anthropic"],
      [undefined, "then beta", "sig-b", "anthropic"],
      [
        "Tool use was interrupted and did not produce a result.",
        undefined,
        undefined,
        undefined,
      ],
    ])
    expect(
      prompts.map((fields) => fields.filter((node) => node.field === 6).length),
    ).toEqual([0, 1, 0])
    expect(new Set(prompts.map((fields) => text(fields, 1))).size).toBe(3)
  })

  test("keeps consecutive signed reasoning blocks separate", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "first half", signature: "sig-a" },
              { type: "reasoning", text: "second half", signature: "sig-b" },
              { type: "text", text: "answer" },
            ],
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const decoded = decodeFramedPayload(built)
    expect(messageNodeCount(decoded)).toBe(2)
    expect(assistantMessageString(decoded, 11)).toBe("first half")
    expect(assistantMessageString(decoded, 12)).toBe("sig-a")
  })

  test("splits reasoning_details instead of losing their signatures", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: "answer",
            reasoning_text: "first halfsecond half",
            reasoning_details: [
              { text: "first half", signature: "sig-a" },
              { text: "second half", signature: "sig-b" },
            ],
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const decoded = decodeFramedPayload(built)
    expect(messageNodeCount(decoded)).toBe(2)
    expect(assistantMessageString(decoded, 11)).toBe("first half")
    expect(assistantMessageString(decoded, 12)).toBe("sig-a")
  })

  test("prefers split detail signatures to a top-level aggregate signature", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: "answer",
            reasoning_content: "first halfsecond half",
            signature: "sig-a",
            reasoning_details: [
              { text: "first half", signature: "sig-a" },
              { text: "second half", signature: "sig-b" },
            ],
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const decoded = decodeFramedPayload(built)
    expect(messageNodeCount(decoded)).toBe(2)
    expect(assistantMessageString(decoded, 11)).toBe("first half")
    expect(assistantMessageString(decoded, 12)).toBe("sig-a")
  })

  test("reasoning_opaque cannot override a block's own signature", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "first half", signature: "part-sig" },
              { type: "text", text: "answer" },
            ],
            reasoning_text: "first half",
            reasoning_opaque: "full-stream-sig",
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const decoded = decodeFramedPayload(built)
    expect(assistantMessageString(decoded, 11)).toBe("first half")
    expect(assistantMessageString(decoded, 12)).toBe("part-sig")
  })

  test("does not attach an aggregate signature to inconsistent detail text", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          {
            role: "assistant",
            content: "answer",
            reasoning_text: "edited reasoning",
            reasoning_opaque: "sig-asig-b",
            reasoning_details: [
              { text: "first half", signature: "sig-a" },
              { text: "second half", signature: "sig-b" },
            ],
          },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "inconsistent",
    })
    const decoded = decodeFramedPayload(built)
    expect(assistantMessageString(decoded, 11)).toBe("edited reasoning")
    expect(assistantMessageFields(decoded)).not.toContain(12)
  })

  test("skips an assistant turn carrying only a signature", async () => {
    const built = await buildRequest({
      payload: {
        ...basePayload,
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: null, signature: "sig-orphan" },
        ],
      },
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const decoded = decodeFramedPayload(built)
    expect(messageNodeCount(decoded)).toBe(1)
    expect(assistantMessageFields(decoded)).not.toContain(12)
  })

  test("normalizes bare apiKey to devin-session-token$ prefix", async () => {
    const built = await buildRequest({
      payload: basePayload,
      apiKey: "bare-token",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const fp = fingerprintWindsurfRequest(built)
    expect(fp.metadata.f3).toMatch(/^devin-session-token\$bare/)
  })

  test("keeps apiKey unchanged when prefix already present", async () => {
    const built = await buildRequest({
      payload: basePayload,
      apiKey: "devin-session-token$jwt",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const fp = fingerprintWindsurfRequest(built)
    expect(fp.metadata.f3).toMatch(/^devin-session-token\$jwt/)
  })

  test("counts multiple messages and tools", async () => {
    const payload: ChatCompletionsPayload = {
      model: "swe-1-6",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "bye" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "a",
            description: "A",
            parameters: { type: "object", properties: {} },
          },
        },
        {
          type: "function",
          function: {
            name: "b",
            description: "B",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      stream: true,
    }

    const built = await buildRequest({
      payload,
      apiKey: "test-key",
      requestModel: "MODEL_PRIVATE_11",
      cascadeId: "cc232f62-2495-407a-bd78-502af5ece433",
    })

    const fp = fingerprintWindsurfRequest(built)
    expect(fp.messageCount).toBe(3)
    expect(fp.toolCount).toBe(2)
  })

  test("resolveSystemPrompt falls back to default when no system message", async () => {
    const payload: ChatCompletionsPayload = {
      model: "swe-1-6",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    }

    expect(resolveSystemPrompt(payload)).toBe(
      "You are Cascade, a powerful coding assistant.",
    )
  })

  test("resolveSystemPrompt joins multiple system messages", async () => {
    const payload: ChatCompletionsPayload = {
      model: "swe-1-6",
      messages: [
        { role: "system", content: "First." },
        { role: "system", content: "Second." },
        { role: "user", content: "hello" },
      ],
      stream: true,
    }

    expect(resolveSystemPrompt(payload)).toBe("First.\n\nSecond.")
  })
})
