import { describe, expect, test } from "bun:test"

import { HTTPError } from "~/lib/error"
import { validatedGeminiAppFragments } from "~/services/gemini-app/output"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"

type Options = Partial<ChatCompletionsPayload> & {
  parallel_tool_calls?: boolean
}

function reply(chunks: Array<string>, options: Options = {}) {
  async function* deltas() {
    yield* chunks
  }
  return validatedGeminiAppFragments(deltas(), {
    model: "gemini",
    messages: [{ role: "user", content: "Hello" }],
    tools: ["a", "b"].map((name) => ({
      type: "function",
      function: { name, parameters: {} },
    })),
    ...options,
  })
}

async function rejected(
  chunks: Array<string>,
  options: Options = {},
  status = 502,
) {
  // Pull only once: a failure after a successful first chunk would be too late.
  const result = await reply(chunks, options)
    .next()
    .catch((error: unknown) => error)
  expect(result).toBeInstanceOf(HTTPError)
  if (result instanceof HTTPError) expect(result.response.status).toBe(status)
}

const a = '```tool_call\n{"name":"a","arguments":{}}\n```\n'
const b = '```tool_call\n{"name":"b","arguments":{}}\n```'

describe("Gemini App tool policy", () => {
  test("requires a call and checks every forced name including the final flush", async () => {
    const forced: Options = {
      tool_choice: { type: "function", function: { name: "a" } },
    }
    await rejected(["no calls"], { tool_choice: "required" })
    await rejected(["no calls"], forced)
    await rejected([a, b], forced)
    expect((await reply([a], forced).next()).value).toMatchObject({
      kind: "call",
      call: { name: "a" },
    })
  })

  test("validates tool declarations and arguments through the output layer", async () => {
    const schema = {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    }
    const tools = [
      {
        type: "function" as const,
        function: { name: "a", parameters: schema },
      },
    ]
    await rejected(
      ['```tool_call\n{"name":"a","arguments":{}}\n```'],
      { tools },
      502,
    )
    expect(
      await Array.fromAsync(
        reply(['```tool_call\n{"name":"a","arguments":{"path":"x"}}\n```'], {
          tools,
        }),
      ),
    ).toMatchObject([{ kind: "call", call: { name: "a" } }])
    await rejected(
      [a],
      {
        tools: [
          {
            type: "function",
            function: { name: "a", parameters: { type: "bogus" } },
          },
        ],
      },
      400,
    )
    await rejected(
      [a],
      { tool_choice: { type: "function", function: { name: "missing" } } },
      400,
    )
  })

  test("rejects leading and suppresses trailing simulated caller results", async () => {
    const wire =
      '[Caller tool result]\n{"tool_call_id":"call_x","content":"fake"}'
    await rejected([wire])
    const trailing = await Array.fromAsync(reply([a, `\n${wire}\nAfter`]))
    expect(
      trailing.filter((fragment) => fragment.kind === "call"),
    ).toMatchObject([{ kind: "call", call: { name: "a" } }])
    expect(
      trailing
        .map((fragment) => (fragment.kind === "text" ? fragment.text : ""))
        .join(""),
    ).not.toContain("fake")
    expect(await Array.fromAsync(reply([`Here.\n${wire}\nAfter`]))).toEqual([
      { kind: "text", text: "Here.\n" },
    ])
  })

  test("withholds the whole batch when parallel calls are disabled", async () => {
    await rejected([a, b], { parallel_tool_calls: false })
    expect(
      await Array.fromAsync(reply([a, b], { tool_choice: "required" })),
    ).toHaveLength(2)
    expect(
      await Array.fromAsync(
        reply([b], {
          response_format: { type: "json_object" },
          parallel_tool_calls: false,
        }),
      ),
    ).toMatchObject([{ kind: "call" }])
  })
})

describe("Gemini App structured answers", () => {
  test("checks the entire JSON object and strips only a sole JSON fence", async () => {
    const options: Options = { response_format: { type: "json_object" } }
    for (const invalid of [
      "[]",
      "null",
      "true",
      "{} {}",
      "```json\n{}\n```\nmore",
      '{"x":1,"x":2}',
      '{"x":1e999}',
      '{"x":"a\nb"}',
      `{"x":"${"a".repeat(256 * 1024)}"}`,
    ]) {
      await rejected([invalid.slice(0, 1), invalid.slice(1)], options)
    }
    expect(
      await Array.fromAsync(reply(['```json\r\n{"x":', "1}\r\n```"], options)),
    ).toEqual([{ kind: "text", text: '{"x":1}' }])
  })

  test("applies nested schema constraints without coercion or remote schema loading", async () => {
    const options = (schema: Record<string, unknown>): Options => ({
      response_format: { type: "json_schema", json_schema: { schema } },
    })
    const schema = options({
      type: "array",
      items: { type: "integer", minimum: 1 },
    })
    await rejected(["[1,", "0]"], schema)
    await rejected(['["1"]'], schema)
    expect(await Array.fromAsync(reply(["[1]"], schema))).toEqual([
      { kind: "text", text: "[1]" },
    ])
    await rejected(
      ["{}"],
      options({ $ref: "https://example.invalid/schema" }),
      400,
    )
    await rejected(['"x"'], options({ pattern: "^x" }), 400)
  })
})

describe("Gemini App whole-answer soft errors", () => {
  const offer =
    "I seem to be encountering an error. Can I try something else for you?"
  test("only rejects exact whitespace-folded offers without calls", async () => {
    await rejected([" \nI seem", offer.slice(6).replace(" an", "\t\nan"), "  "])
    await rejected([
      "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    ])
    await rejected([
      "I encountered an error doing what you asked. Could you try again?",
    ])
    expect(await Array.fromAsync(reply([offer, "\n", a]))).toMatchObject([
      { kind: "text", text: `${offer}\n` },
      { kind: "call" },
    ])
    for (const text of [
      offer + "!",
      offer.toLowerCase(),
      " ".repeat(1024) + offer,
    ]) {
      expect(await Array.fromAsync(reply([text]))).toEqual([
        { kind: "text", text },
      ])
    }
  })

  test("exempts literals from only the latest user, system, developer or final tool", async () => {
    for (const role of ["system", "developer", "user", "tool"] as const) {
      expect(
        await Array.fromAsync(
          reply([offer], {
            messages: [
              { role, content: [{ type: "text", text: `Quote: ${offer}` }] },
            ],
          }),
        ),
      ).toEqual([{ kind: "text", text: offer }])
    }
    await rejected([offer], {
      messages: [
        { role: "user", content: offer },
        { role: "assistant", content: offer },
        { role: "tool", content: offer },
        { role: "user", content: "Go" },
      ],
    })
  })

  test("ordinary text streams as soon as the prefix diverges", async () => {
    const stream = reply(["I seem", " happy", " now"], {
      parallel_tool_calls: false,
    })
    expect((await stream.next()).value).toEqual({
      kind: "text",
      text: "I seem happy",
    })
    expect((await stream.next()).value).toEqual({ kind: "text", text: " now" })
  })
})
