import { afterEach, beforeEach, expect, test } from "bun:test"

import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"

import { clearAeonThreadsForTest } from "~/services/codex/aeon/threads"
import { createCodexResponsesOnce } from "~/services/codex/create-responses-once"

const originalFetch = globalThis.fetch

interface Call {
  method: string
  request: Record<string, unknown>
}

let calls: Array<Call> = []
/** Envelopes the next Attach stream sends; a tool call keeps it open. */
let script: Array<Array<Record<string, unknown>>> = []
let parkedExpired = false

const note = (name: string, params: Record<string, unknown>) => ({
  result: { notification: { [name]: { params } } },
})
const reply = (text: string, cached = 0) => [
  note("itemAgentMessageDelta", { itemId: "m1", delta: text }),
  note("threadTokenUsageUpdated", {
    tokenUsage: {
      last: { inputTokens: 100, cachedInputTokens: cached, outputTokens: 5 },
    },
  }),
  note("turnCompleted", {
    turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" },
  }),
]
const toolCall = [
  {
    result: {
      serverRequest: {
        itemToolCall: {
          id: { string: "req-1" },
          params: {
            callId: "call-1",
            tool: "read_file",
            arguments: { path: "/etc/motd" },
            turnId: "turn-1",
          },
        },
      },
    },
  },
]

function ndjson(lines: Array<unknown>, signal: AbortSignal, keepOpen: boolean) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines)
        controller.enqueue(
          new TextEncoder().encode(`${JSON.stringify(line)}\n`),
        )
      if (!keepOpen) controller.close()
      else
        signal.addEventListener("abort", () =>
          controller.error(new Error("aborted")),
        )
    },
  })
}

beforeEach(() => {
  calls = []
  script = []
  parkedExpired = false
  clearAeonThreadsForTest()
  globalThis.fetch = ((_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as {
      method: string
      request: Record<string, unknown>
    }
    const method = body.method.split(".").at(-1) ?? ""
    calls.push({ method, request: body.request })
    if (method.endsWith("Attach")) {
      const lines = script.shift() ?? []
      const open = lines.some(
        (line) => "serverRequest" in (line.result as object),
      )
      return Promise.resolve(
        new Response(ndjson(lines, init.signal as AbortSignal, open), {
          headers: { "content-type": "application/x-ndjson" },
        }),
      )
    }
    if (method.endsWith("RespondServerRequest") && parkedExpired)
      return Promise.resolve(
        Response.json(
          { code: 5, message: "pending server request not found" },
          { status: 404 },
        ),
      )
    if (method.endsWith("Prewarm"))
      return Promise.resolve(Response.json({ thread: { id: "thread-1" } }))
    if (method.endsWith("AddUserMessage"))
      return Promise.resolve(Response.json({ turn: { id: "turn-1" } }))
    return Promise.resolve(Response.json({}))
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

function subject(): {
  connection: ProviderConnection
  credential: ApiCredential
} {
  const credential: ApiCredential = {
    id: "cred-1",
    authMode: "bearer",
    value: "tok",
    enabled: true,
    status: "ready",
    createdAt: Date.now(),
    refresherType: "oauth-token",
    context: { oauthAccountId: "acct-1", expiresAt: Date.now() + 1e6 },
  }
  return {
    credential,
    connection: {
      id: "codex-1",
      name: "codex",
      protocol: "codex-native",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
      priority: 0,
      createdAt: Date.now(),
      credentials: [credential],
      metadata: { provider: "codex", codexTransport: "aeon" },
    },
  }
}

const tools = [
  {
    type: "function",
    name: "read_file",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
]

async function send(input: Array<Record<string, unknown>>) {
  const result = (await createCodexResponsesOnce(
    subject(),
    {
      model: "gpt-6.2-sol",
      instructions: "Be terse.",
      input,
      tools,
      prompt_cache_key: "conv-1",
      stream: false,
    } as never,
    undefined,
    { forwardedHeaders: {}, transcriptScopeId: "user-1" } as never,
  )) as {
    output?: Array<Record<string, unknown>>
    usage?: Record<string, unknown>
  }
  const sent = calls.map((call) => call.method)
  const added = calls.find((call) => call.method.endsWith("AddUserMessage"))
  calls = []
  return { result, sent, added }
}

const user = (text: string) => ({ role: "user", content: text })
const assistant = (text: string) => ({ role: "assistant", content: text })

test("a follow-up turn reuses the cloud thread and sends only the new message", async () => {
  script.push(reply("hello"))
  const first = await send([user("hi")])
  expect(first.sent.some((m) => m.endsWith("Prewarm"))).toBe(true)
  expect(JSON.stringify(first.result.output)).toContain("hello")

  script.push(reply("again", 90))
  const second = await send([user("hi"), assistant("hello"), user("more")])
  expect(second.sent.some((m) => m.endsWith("Prewarm"))).toBe(false)
  expect(second.added?.request.input).toEqual({
    values: [{ text: { text: "more" } }],
  })
  expect(second.result.usage?.input_tokens_details).toEqual({
    cached_tokens: 90,
  })
})

test("tool results answer the parked call, or reach the thread as a message once it expired", async () => {
  for (const expired of [false, true]) {
    clearAeonThreadsForTest()
    parkedExpired = expired
    script.push(toolCall)
    const first = await send([user("read motd")])
    const call = first.result.output?.find(
      (item) => item.type === "function_call",
    )
    expect(call?.call_id).toBe("call-1")

    // Attach replays the answered request before the turn goes on.
    script.push([...toolCall, ...reply("Welcome")])
    const second = await send([
      user("read motd"),
      {
        type: "function_call",
        call_id: "call-1",
        name: "read_file",
        arguments: '{"path":"/etc/motd"}',
      },
      {
        type: "function_call_output",
        call_id: "call-1",
        output: "Welcome to Ubuntu",
      },
    ])
    expect(second.sent.some((m) => m.endsWith("Prewarm"))).toBe(false)
    expect(second.sent.some((m) => m.endsWith("RespondServerRequest"))).toBe(
      true,
    )
    if (expired) {
      expect(JSON.stringify(second.added?.request.input)).toContain(
        "Welcome to Ubuntu",
      )
    } else {
      expect(second.added).toBeUndefined()
    }
    expect(JSON.stringify(second.result.output)).toContain("Welcome")
    expect(
      second.result.output?.some((item) => item.type === "function_call"),
    ).toBe(false)
  }
})

test("an edited history starts a fresh thread with the whole transcript", async () => {
  script.push(reply("hello"))
  await send([user("hi")])
  script.push(reply("ok"))
  const edited = await send([
    user("hi"),
    assistant("something else"),
    user("more"),
  ])
  expect(edited.sent.some((m) => m.endsWith("Prewarm"))).toBe(true)
  const text = JSON.stringify(edited.added?.request.input)
  expect(text).toContain("something else")
  expect(text).toContain("more")
})
