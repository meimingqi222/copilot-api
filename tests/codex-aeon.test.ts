import { afterEach, beforeEach, expect, test } from "bun:test"

import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"

import { shouldUseAeon } from "~/services/codex/aeon/transport"
import { clearAeonThreadsForTest } from "~/services/codex/aeon/threads"
import { setToolCallSettleMsForTest } from "~/services/codex/aeon/turn"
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
let parkedExpiredViaRpc = false
let prewarm403Once = false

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
  setToolCallSettleMsForTest(15)
  calls = []
  script = []
  parkedExpired = false
  parkedExpiredViaRpc = false
  prewarm403Once = false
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
    if (method.endsWith("RespondServerRequest") && parkedExpiredViaRpc)
      return Promise.resolve(
        Response.json({
          code: 5,
          message: "pending server request not found",
        }),
      )
    if (method.endsWith("Prewarm")) {
      if (prewarm403Once) {
        prewarm403Once = false
        return Promise.resolve(
          Response.json(
            { message: "sandbox override refused by workspace" },
            { status: 403 },
          ),
        )
      }
      return Promise.resolve(Response.json({ thread: { id: "thread-1" } }))
    }
    if (method.endsWith("AddUserMessage"))
      return Promise.resolve(Response.json({ turn: { id: "turn-1" } }))
    return Promise.resolve(Response.json({}))
  }) as typeof fetch
})

afterEach(() => {
  setToolCallSettleMsForTest()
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

async function send(
  input: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
) {
  const result = (await createCodexResponsesOnce(
    subject(),
    {
      model: "gpt-6.2-sol",
      instructions: "Be terse.",
      input,
      tools,
      prompt_cache_key: "conv-1",
      stream: false,
      ...extra,
    } as never,
    undefined,
    { forwardedHeaders: {}, transcriptScopeId: "user-1" } as never,
  )) as {
    output?: Array<Record<string, unknown>>
    usage?: Record<string, unknown>
  }
  const sent = calls.map((call) => call.method)
  const added = calls.find((call) => call.method.endsWith("AddUserMessage"))
  const prewarmed = calls.find((call) => call.method.endsWith("Prewarm"))
  const prewarms = calls.filter((call) => call.method.endsWith("Prewarm"))
  const responded = calls.filter((call) =>
    call.method.endsWith("RespondServerRequest"),
  )
  const attachCount = calls.filter((call) =>
    call.method.endsWith("Attach"),
  ).length
  calls = []
  return { result, sent, added, prewarmed, prewarms, responded, attachCount }
}

const serverCall = (
  tool: string,
  args: unknown,
  extra: Record<string, unknown> = {},
) => [
  {
    result: {
      serverRequest: {
        itemToolCall: {
          id: { string: "req-x" },
          params: {
            callId: "c-x",
            tool,
            arguments: args,
            turnId: "turn-1",
            ...extra,
          },
        },
      },
    },
  },
]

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

test("a parked call the RPC forgot (HTTP 200 + code 5) falls back to a message", async () => {
  parkedExpiredViaRpc = true
  script.push(toolCall)
  await send([user("read motd")])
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
  expect(second.responded.length).toBeGreaterThan(0)
  expect(JSON.stringify(second.added?.request.input)).toContain(
    "Welcome to Ubuntu",
  )
  expect(JSON.stringify(second.result.output)).toContain("Welcome")
})

test("cloud-builtin tool names alias to local__* on the wire and map back", async () => {
  const builtinTools = [
    {
      type: "function",
      name: "exec_command",
      description: "Run a command",
      parameters: {
        type: "object",
        properties: { cmd: { type: "string" } },
      },
    },
    {
      type: "custom",
      name: "apply_patch",
      format: {
        type: "grammar",
        syntax: "patch",
        definition: "*** Begin Patch",
      },
    },
  ]
  script.push(serverCall("local__exec_command", { cmd: "ls" }))
  const first = await send([user("run ls")], { tools: builtinTools })
  const wire = (
    first.prewarmed?.request.dynamicTools as {
      values: Array<{
        function: { name: string; description: string }
      }>
    }
  ).values
  expect(wire.map((tool) => tool.function.name)).toEqual([
    "local__exec_command",
    "local__apply_patch",
  ])
  expect(wire[0]?.function.description).toContain("replaces exec_command")
  const call = first.result.output?.find(
    (item) => item.type === "function_call",
  )
  expect(call?.name).toBe("exec_command")

  clearAeonThreadsForTest()
  script.push(
    serverCall(
      "local__apply_patch",
      JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }),
    ),
  )
  const patched = await send([user("patch it")], { tools: builtinTools })
  const customCall = patched.result.output?.find(
    (item) => item.type === "custom_tool_call",
  )
  expect(customCall?.name).toBe("apply_patch")
  expect(String(customCall?.input)).toContain("*** Begin Patch")
})

test("namespaced tools keep their grouping and un-alias on return", async () => {
  const nsTools = [
    {
      type: "namespace",
      name: "functions",
      tools: [
        {
          type: "function",
          name: "read_file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
    },
  ]
  script.push(
    serverCall("read_file", { path: "/x" }, { namespace: "local__functions" }),
  )
  const first = await send([user("read it")], { tools: nsTools })
  const group = (
    first.prewarmed?.request.dynamicTools as {
      values: Array<{
        namespace: {
          name: string
          tools: { values: Array<{ function: { name: string } }> }
        }
      }>
    }
  ).values[0]?.namespace
  expect(group?.name).toBe("local__functions")
  expect(group?.tools.values[0]?.function.name).toBe("read_file")
  const call = first.result.output?.find(
    (item) => item.type === "function_call",
  )
  expect(call?.name).toBe("read_file")
  expect(call?.namespace).toBe("functions")
})

test("oversized tool output is head+tail truncated before responding", async () => {
  script.push(toolCall)
  await send([user("read motd")])
  script.push(reply("done"))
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
      output: "x".repeat(90_000),
    },
  ])
  const items = (
    second.responded[0]?.request.result as {
      dynamicToolCallResponse: {
        contentItems: {
          values: Array<{ inputText: { text: string } }>
        }
      }
    }
  ).dynamicToolCallResponse.contentItems.values
  const text = items[0]?.inputText.text ?? ""
  expect(text.length).toBeLessThanOrEqual(80_000)
  expect(text).toContain("[truncated")
  expect(JSON.stringify(second.result.output)).toContain("done")
})

test("effort ultra folds to max and the priority tier rides as fast", async () => {
  script.push(reply("hi"))
  const sent = await send([user("hi")], {
    reasoning: { effort: "ultra" },
    service_tier: "priority",
  })
  expect(sent.added?.request.effort).toBe("max")
  expect(sent.added?.request.serviceTier).toEqual({ string: "fast" })
  expect(sent.prewarmed?.request.serviceTier).toEqual({ string: "fast" })
})

test("previous_response_id chains onto the same cloud thread, delta only", async () => {
  script.push(reply("hello"))
  await send([user("hi")])
  const { connection } = subject()
  expect(
    shouldUseAeon(connection, {
      model: "gpt-6.2-sol",
      previous_response_id: "resp_thread-1",
      tools,
    } as never),
  ).toBe(true)
  expect(
    shouldUseAeon(connection, {
      model: "gpt-6.2-sol",
      previous_response_id: "resp_foreign",
      tools,
    } as never),
  ).toBe(false)

  script.push(reply("again"))
  const second = await send([user("more")], {
    previous_response_id: "resp_thread-1",
  })
  expect(second.sent.some((m) => m.endsWith("Prewarm"))).toBe(false)
  expect(second.added?.request.input).toEqual({
    values: [{ text: { text: "more" } }],
  })
  expect(JSON.stringify(second.result.output)).toContain("again")
})

test("an Attach that ends empty re-attaches once and reconciles itemCompleted", async () => {
  script.push([])
  script.push([
    note("itemReasoningTextDelta", {
      itemId: "r1",
      contentIndex: 0,
      delta: "thinking out loud",
    }),
    note("itemCompleted", {
      item: { agentMessage: { id: "m9", text: "full answer" } },
    }),
    note("turnCompleted", {
      turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" },
    }),
  ])
  const sentResult = await send([user("hi")])
  expect(sentResult.attachCount).toBeGreaterThanOrEqual(2)
  const output = JSON.stringify(sentResult.result.output)
  expect(output).toContain("full answer")
  expect(output).toContain("thinking out loud")
})

test("tool_choice none offers no dynamic tools", async () => {
  script.push(reply("ok"))
  const sentResult = await send([user("hi")], { tool_choice: "none" })
  expect(sentResult.prewarmed?.request.dynamicTools).toBeUndefined()
})

test("a tool_choice change does not strand a parked tool call", async () => {
  script.push(toolCall)
  await send([user("read motd")], { tool_choice: "required" })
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
  expect(second.responded.length).toBeGreaterThan(0)
  expect(second.added).toBeUndefined()
  expect(JSON.stringify(second.result.output)).toContain("Welcome")
})

test("a 403 Prewarm retries once without the sandbox override", async () => {
  prewarm403Once = true
  script.push(reply("ok"))
  const sentResult = await send([user("hi")])
  expect(JSON.stringify(sentResult.result.output)).toContain("ok")
  expect(sentResult.prewarms).toHaveLength(2)
  expect(sentResult.prewarms[0]?.request.sandbox).toBeDefined()
  expect(sentResult.prewarms[1]?.request.sandbox).toBeUndefined()
})
