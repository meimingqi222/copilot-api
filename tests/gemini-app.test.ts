import { afterEach, describe, expect, test } from "bun:test"

import { HTTPError, LocalPayloadUnsupportedError } from "~/lib/error"
import {
  buildGeminiAppTurn,
  decodeGeminiAppFrame,
} from "~/services/gemini-app/wire"
import {
  buildGeminiAppPrompt,
  GeminiAppToolSplitter,
} from "~/services/gemini-app/prompt"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import { getOAuthStrategy } from "~/services/oauth/provider-strategies"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import {
  geminiAppChatEvents,
  geminiAppDeltas,
} from "~/services/protocols/gemini-app-native"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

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
    const reply = field(1, field(2, field(1, Buffer.from("héllo"))))
    const frame = field(
      1003,
      field(
        1,
        Buffer.concat([
          reply,
          Buffer.from([...varint(9 << 3), 1, ...varint(31 << 3), 2]),
        ]),
      ),
    )
    expect(decodeGeminiAppFrame(frame)).toEqual({
      text: "héllo",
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

  test("refuses images so dispatch can pick another target", () => {
    expect(() =>
      buildGeminiAppPrompt({
        model: "gemini-neon",
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "data:," } }],
          },
        ],
      }),
    ).toThrow(LocalPayloadUnsupportedError)
  })
})

describe("gemini-app tool splitter", () => {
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

  test("a quota downgrade is a 429", async () => {
    const error = await collect(
      geminiAppDeltas(
        from([{ text: "x", completed: false, downgradeReason: 3 }]),
      ),
    ).catch((e: unknown) => e)
    expect((error as HTTPError).response.status).toBe(429)
  })
})

describe("gemini-app sign-in", () => {
  test("exchanges the code, then refreshes for the App's full scopes", async () => {
    const bodies: Array<URLSearchParams> = []
    globalThis.fetch = Object.assign(
      (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url)
        if (u.includes("userinfo"))
          return Promise.resolve(
            Response.json({ id: "42", email: "bot@example.com" }),
          )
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
    expect(bodies[1]?.get("refresh_token")).toBe("r1")
    expect(bodies[1]?.get("scope")).toContain("auth/gemini")
    const credential = connection.credentials[0]!
    expect(credential.value).toBe("full")
    expect(credential.context?.refreshToken).toBe("r1")
    expect(credential.context?.email).toBe("bot@example.com")
  })
})
