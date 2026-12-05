import { describe, expect, test } from "bun:test"

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { parseCredentialsOutput } from "~/services/aws-quick/desktop"
import { advanceQuickOAuth } from "~/services/aws-quick/oauth"
import { buildQuickMessage } from "~/services/aws-quick/request"
import {
  decodeEventStream,
  quickEventOf,
  type QuickEvent,
} from "~/services/aws-quick/socket"
import { isPermissionReview, prepareReview } from "~/services/aws-quick/review"
import {
  INVALID_CALL_TOOL,
  quickChunks,
  type QuickTurnResult,
} from "~/services/aws-quick/stream"
import {
  chainHashes,
  createThreadStore,
  sessionEntryKey,
  threadRecord,
  threadScope,
} from "~/services/aws-quick/threads"
import {
  createHonestJsonParser,
  createSourcesStripper,
} from "~/services/aws-quick/tools"
import type { OAuthPendingFlow } from "~/services/oauth/flows"
import type {
  ChatCompletionsPayload,
  Message,
} from "~/services/protocols/chat/types"

/** One AWS event-stream message with string headers (CRCs are not checked). */
function esFrame(inner: unknown): Uint8Array {
  const enc = new TextEncoder()
  const headerBytes: Array<number> = []
  for (const [name, value] of [
    [":message-type", "event"],
    [":event-type", "rawOutputEvent"],
  ]) {
    const n = enc.encode(name)
    const v = enc.encode(value)
    headerBytes.push(n.length, ...n, 7, v.length >> 8, v.length & 255, ...v)
  }
  const body = enc.encode(
    JSON.stringify({
      payload: Buffer.from(JSON.stringify(inner)).toString("base64"),
    }),
  )
  const total = 12 + headerBytes.length + body.length + 4
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, total)
  view.setUint32(4, headerBytes.length)
  out.set(headerBytes, 12)
  out.set(body, 12 + headerBytes.length)
  return out
}

async function* events(list: Array<QuickEvent>): AsyncGenerator<QuickEvent> {
  for (const event of list) yield event
}

async function collect(
  iterable: AsyncIterable<{ data?: string }>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const event of iterable)
    if (event.data && event.data !== "[DONE]")
      out.push(JSON.parse(event.data) as Record<string, unknown>)
  return out
}

describe("Amazon Quick event stream", () => {
  test("decodes frames and keeps a split frame for the next read", () => {
    const first = esFrame({
      type: "text_delta",
      thread_id: "t1",
      payload: { delta: "hi" },
    })
    const second = esFrame({ type: "message_complete", payload: {} })
    const joined = new Uint8Array(first.length + second.length)
    joined.set(first)
    joined.set(second, first.length)
    const partial = decodeEventStream(joined.subarray(0, first.length + 5))
    expect(partial.consumed).toBe(first.length)
    expect(partial.messages.map(quickEventOf)).toEqual([
      { type: "text_delta", thread_id: "t1", payload: { delta: "hi" } },
    ])
    const whole = decodeEventStream(joined)
    expect(whole.messages.map((m) => quickEventOf(m)?.type)).toEqual([
      "text_delta",
      "message_complete",
    ])
  })
})

const textOf = (chunks: Array<Record<string, unknown>>) =>
  chunks
    .flatMap((c) => c.choices as Array<Record<string, any>>)
    .map((c) => c.delta.content ?? "")
    .join("")
const callsOf = (chunks: Array<Record<string, unknown>>) =>
  chunks
    .flatMap((c) => c.choices as Array<Record<string, any>>)
    .flatMap((c) => c.delta.tool_calls ?? [])
    .map((call: { function: unknown }) => call.function)

describe("Amazon Quick tool convention", () => {
  test("text streams before a need_tool block, which becomes a call", () => {
    const parser = createHonestJsonParser()
    // Text before the fence is out before the block even starts.
    expect(parser.push("Let me look.\n``")).toEqual({
      text: "Let me look.\n",
      calls: [],
    })
    // A fence inside a JSON string does not close the block.
    const block =
      '`json\n{"status":"need_tool","calls":[{"name":"Write","input":{"content":"a\\n```\\nb"}}]}\n```\nDone.'
    expect(parser.push(block)).toEqual({
      text: "\nDone.",
      calls: [{ name: "Write", arguments: { content: "a\n```\nb" } }],
    })
    expect(parser.end()).toMatchObject({ text: "", calls: [] })
  })

  test("other JSON and code blocks stay text", () => {
    const parser = createHonestJsonParser()
    const reply =
      'Config:\n```json\n{"port": 80}\n```\n```ts\nconst a = 1\n```\n'
    const out = parser.push(reply)
    const tail = parser.end()
    expect(out.text + tail.text).toBe(reply)
    expect([...out.calls, ...tail.calls]).toEqual([])
  })

  test("calls get the client's spelling, checks and a tool_calls finish", async () => {
    let result: QuickTurnResult | undefined
    const chunks = await collect(
      quickChunks(
        events([
          {
            type: "text_delta",
            payload: {
              delta:
                '{"status":"need_tool","calls":[{"name":"bash","input":{"command":7}}]}',
            },
          },
          {
            type: "turn_usage",
            payload: {
              input_tokens: 10,
              cache_read_tokens: 90,
              output_tokens: 5,
            },
          },
          { type: "message_complete", payload: {} },
        ]),
        {
          model: "smart",
          tools: [
            {
              name: "Bash",
              parameters: {
                type: "object",
                properties: { command: { type: "string" } },
                required: ["command", "cwd"],
              },
            },
          ],
          onComplete: (r) => (result = r),
        },
      ),
    )
    expect(callsOf(chunks)).toEqual([
      { name: "Bash", arguments: '{"command":7}' },
    ])
    expect(result?.argErrors).toEqual([
      'Bash: missing required "cwd", "command" should be string, got number',
    ])
    const choices = chunks.flatMap(
      (c) => c.choices as Array<Record<string, any>>,
    )
    expect(choices.at(-1)?.finish_reason).toBe("tool_calls")
    expect(chunks.at(-1)?.usage).toMatchObject({
      prompt_tokens: 100,
      completion_tokens: 5,
    })
  })

  test("a cut-off request becomes a placeholder call and a note", async () => {
    let result: QuickTurnResult | undefined
    const chunks = await collect(
      quickChunks(
        events([
          {
            type: "text_delta",
            payload: {
              delta:
                'Writing.\n```json\n{"status":"need_tool","calls":[{"name":"Write","input":{"content":"abc',
            },
          },
        ]),
        {
          model: "smart",
          tools: [{ name: "Write" }],
          onComplete: (r) => (result = r),
        },
      ),
    )
    expect(callsOf(chunks)).toEqual([
      {
        name: INVALID_CALL_TOOL,
        arguments: '{"tool":"Write","reason":"unterminated"}',
      },
    ])
    expect(textOf(chunks)).toStartWith("Writing.\n\n\n> [quick]")
    expect(result?.droppedCall).toEqual({
      reason: "unterminated",
      name: "Write",
    })
  })

  test("a native client-tool call is salvaged and the turn stops", async () => {
    let result: QuickTurnResult | undefined
    let rewriteRead = false
    async function* native(): AsyncGenerator<QuickEvent> {
      yield {
        type: "tool_start",
        payload: { tool_id: "q1", tool_name: "read" },
      }
      yield {
        type: "tool_arguments",
        payload: {
          tool_id: "q1",
          tool_name: "read",
          arguments: { file_path: "/a" },
        },
      }
      yield { type: "turn_usage", payload: { output_tokens: 3 } }
      rewriteRead = true
      yield {
        type: "text_delta",
        payload: { delta: "Unknown tool; rewriting" },
      }
    }
    const chunks = await collect(
      quickChunks(native(), {
        model: "smart",
        tools: [{ name: "Read" }],
        onComplete: (r) => (result = r),
      }),
    )
    expect(rewriteRead).toBe(false)
    expect(callsOf(chunks)).toEqual([
      { name: "Read", arguments: '{"file_path":"/a"}' },
    ])
    expect(textOf(chunks)).toBe("")
    expect(result?.salvageCalls).toEqual([
      { name: "Read", arguments: '{"file_path":"/a"}' },
    ])
  })

  test("citation-only <sources> blocks are dropped, others kept", () => {
    const strip = createSourcesStripper()
    const out =
      strip.push("A <sour")
      + strip.push("ces>[m](mem://x)</sources> B <sources>real</sources>")
      + strip.end()
    expect(out).toBe("A  B <sources>real</sources>")
  })

  test("a reply that is only the usage-limit sentence is a 429", async () => {
    const run = collect(
      quickChunks(
        events([
          {
            type: "text_delta",
            payload: { delta: "You've reached your usage " },
          },
          {
            type: "text_delta",
            payload: { delta: "limit. Check your profile for details." },
          },
        ]),
        { model: "fast", tools: [] },
      ),
    )
    await expect(run).rejects.toMatchObject({ response: { status: 429 } })
  })

  test("a reply that only starts like the sentence streams through", async () => {
    const chunks = await collect(
      quickChunks(
        events([
          { type: "text_delta", payload: { delta: "You" } },
          { type: "text_delta", payload: { delta: " can do it." } },
        ]),
        { model: "fast", tools: [] },
      ),
    )
    expect(textOf(chunks)).toBe("You can do it.")
  })
})

describe("Amazon Quick request", () => {
  test("a large transcript fits the 64 KB frame and keeps the current turn", () => {
    const big = "x".repeat(30_000)
    const payload: ChatCompletionsPayload = {
      model: "quick-smart",
      messages: [
        { role: "system", content: "You are a coding agent." },
        { role: "user", content: "start" },
        ...Array.from({ length: 30 }, (_, i) => [
          {
            role: "assistant" as const,
            content: null,
            tool_calls: [
              {
                id: `c${i}`,
                type: "function" as const,
                function: { name: "Read", arguments: '{"file_path":"/f"}' },
              },
            ],
          },
          { role: "tool" as const, tool_call_id: `c${i}`, content: big },
        ]).flat(),
        { role: "user", content: "FINAL QUESTION" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "Read", parameters: { type: "object" } },
        },
      ],
    }
    const { message, clips } = buildQuickMessage(payload, "advanced")
    expect(clips).toEqual(["history"])
    const frame = JSON.stringify({
      type: "user_message",
      payload: { thread_id: crypto.randomUUID(), ...message },
    })
    expect(new TextEncoder().encode(frame).length).toBeLessThan(64 * 1024)
    expect(message.agent_mode).toBe("advanced")
    expect(String(message.text)).toEndWith("user: FINAL QUESTION")
    expect(String(message.text)).toContain('"status":"need_tool"')
    expect(String(message.custom_prompt)).toContain("- Read:")
    expect(message.web_search_enabled).toBe(false)
  })
})

describe("Amazon Quick sign-in", () => {
  test("desktop credentials parse from every PowerShell output shape", () => {
    const entry = {
      target: "quickwork-social-p1",
      data: { refresh_token: "r" },
    }
    const noToken = { target: "quickwork-social-p2", data: {} }
    expect(parseCredentialsOutput("[]")).toEqual([])
    expect(parseCredentialsOutput(JSON.stringify(entry))).toEqual([entry])
    // Windows PowerShell 5.1 wraps a piped array as {value, Count}.
    expect(
      parseCredentialsOutput(
        JSON.stringify({ value: [entry, noToken], Count: 2 }),
      ),
    ).toEqual([entry])
  })

  const flow = {
    id: "f",
    provider: "aws-quick",
    label: "q",
    status: "pending",
    expiresAt: Date.now() + 60_000,
    nonce: "n1",
    state: "s1",
    redirectUri: "http://127.0.0.1:53692",
    pkce: { codeVerifier: "v", codeChallenge: "c" },
  } as OAuthPendingFlow

  test("the final code address is not an intermediate step", async () => {
    await expect(
      await advanceQuickOAuth(flow, "http://127.0.0.1:53692/?code=x&state=s1"),
    ).toBeUndefined()
  })

  test("an address from another attempt is refused", async () => {
    await expect(
      advanceQuickOAuth(
        flow,
        "http://127.0.0.1:53692/callback?nonce=other&issuerUrl=https://x",
      ),
    ).rejects.toThrow(/another sign-in attempt/)
  })
})

describe("Amazon Quick thread reuse", () => {
  const scope = threadScope({
    connectionId: "c",
    credentialId: "k",
    mode: "smart",
    systemText: "sys",
  })
  const first: Array<Message> = [
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
    { role: "user", content: "c" },
    { role: "assistant", content: "d" },
    { role: "user", content: "hi" },
  ]
  const reply = {
    text: "Let me read it.",
    calls: [{ id: "call_1", name: "Read" }],
  }
  const echoed: Message = {
    role: "assistant",
    // Clients re-wrap text, re-serialize arguments and echo our notes back.
    content: [{ type: "text", text: "Let me  read it.\n\n> [quick] note\n" }],
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "Read", arguments: '{ "file_path": "/x" }' },
      },
    ],
  }
  const result: Message = {
    role: "tool",
    tool_call_id: "call_1",
    content: "BODY",
  }
  const remember = (store: ReturnType<typeof createThreadStore>) => {
    const record = threadRecord(
      scope,
      first,
      chainHashes(scope, first).at(-1)!,
      reply,
    )
    store.set(record.key, { threadId: "t1", ...record.anchors })
  }

  test("a follow-up takes the thread once and sends only the delta", () => {
    const store = createThreadStore()
    remember(store)
    const convo = [...first, echoed, result]
    const hashes = chainHashes(scope, convo)
    expect(store.takeReuse(scope, hashes, convo)).toMatchObject({
      entry: { threadId: "t1" },
      delta: [result],
    })
    // Taken: a concurrent duplicate request starts its own thread.
    expect(store.takeReuse(scope, hashes, convo)).toBeUndefined()
  })

  test("pruned older history still resumes through the reply anchors", () => {
    const store = createThreadStore()
    remember(store)
    // A context extension rewrote the first message.
    const pruned = [
      { role: "user", content: "[summary]" } as Message,
      ...first.slice(1),
      echoed,
      result,
    ]
    expect(
      store.takeReuse(scope, chainHashes(scope, pruned), pruned),
    ).toMatchObject({ entry: { threadId: "t1" }, delta: [result] })
  })

  test("edited recent history, another call id or another scope misses", () => {
    const store = createThreadStore()
    remember(store)
    const edited = [
      ...first.slice(0, -1),
      { role: "user", content: "hello" } as Message,
      echoed,
      result,
    ]
    expect(
      store.takeReuse(scope, chainHashes(scope, edited), edited),
    ).toBeUndefined()
    const otherCall = [
      ...first,
      { ...echoed, tool_calls: [{ ...echoed.tool_calls![0], id: "call_2" }] },
      result,
    ]
    expect(
      store.takeReuse(scope, chainHashes(scope, otherCall), otherCall),
    ).toBeUndefined()
    const otherScope = threadScope({
      connectionId: "c2",
      credentialId: "k",
      mode: "smart",
      systemText: "sys",
    })
    const convo = [...first, echoed, result]
    expect(
      store.takeReuse(otherScope, chainHashes(otherScope, convo), convo),
    ).toBeUndefined()
  })

  test("a session header resumes only results for this thread's calls", () => {
    const store = createThreadStore()
    store.set(sessionEntryKey(scope, "s1"), {
      threadId: "t9",
      callIds: ["call_1"],
    })
    // Compaction rewrote everything, including our reply.
    const compacted = (id: string): Array<Message> => [
      { role: "user", content: "summary" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id, type: "function", function: { name: "Read", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: id, content: "x" },
    ]
    const foreign = compacted("call_other")
    expect(
      store.takeReuse(scope, chainHashes(scope, foreign), foreign, "s1"),
    ).toBeUndefined()
    const ours = compacted("call_1")
    expect(
      store.takeReuse(scope, chainHashes(scope, ours), ours, "s1"),
    ).toMatchObject({ entry: { threadId: "t9" } })
  })

  test("entries persist without message content", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "quick-threads-"))
    const file = path.join(dir, "threads.json")
    try {
      const store = createThreadStore({ file: () => file })
      store.set("k1", {
        threadId: "t1",
        argErrors: ["Read: bad"],
        salvageCalls: [{ name: "Write", arguments: '{"content":"SECRET"}' }],
      })
      await Bun.sleep(300)
      expect(readFileSync(file, "utf8")).not.toContain("SECRET")
      const reloaded = createThreadStore({ file: () => file })
      reloaded.set("k2", { threadId: "t2" })
      const convo: Array<Message> = []
      expect(reloaded.takeReuse(scope, [], convo)).toBeUndefined()
      await Bun.sleep(300)
      const saved = JSON.parse(readFileSync(file, "utf8")) as {
        entries: Record<string, { entry: unknown }>
      }
      expect(saved.entries.k1.entry).toEqual({
        threadId: "t1",
        argErrors: ["Read: bad"],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a reused thread gets bare new text, corrections first", () => {
    const payload: ChatCompletionsPayload = {
      model: "quick-smart",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "Hello" },
        { role: "user", content: "more" },
      ],
    }
    expect(
      buildQuickMessage(payload, "smart", { delta: [payload.messages[2]] })
        .message.text,
    ).toBe("more")
    const corrected = String(
      buildQuickMessage(payload, "smart", {
        delta: [payload.messages[2]],
        entry: {
          threadId: "t",
          argErrors: ['Read: missing required "path"'],
          droppedCall: { reason: "invalid", name: "Write" },
        },
      }).message.text,
    )
    expect(corrected).toStartWith("[Corrections")
    expect(corrected).toContain("for Write was not valid JSON")
    expect(corrected).toEndWith("more")
    const foreign = buildQuickMessage(payload, "smart", {
      delta: [
        { role: "user", content: "elsewhere" },
        { role: "assistant", content: "other account said this" },
        { role: "user", content: "now" },
      ],
    }).message.text
    expect(String(foreign)).toStartWith("[since your last reply")
    expect(String(foreign)).toEndWith("user: now")
  })
})

describe("Amazon Quick permission review", () => {
  const policy = `You are a security monitor for autonomous AI coding agents.\n<block>\n${"rule line\n".repeat(14_000)}`
  const messages: Array<Message> = [
    { role: "system", content: policy },
    { role: "user", content: "<transcript>rm -rf /</transcript>" },
  ]

  test("is recognized only without tools", () => {
    expect(isPermissionReview(policy, messages, false)).toBe(true)
    expect(isPermissionReview(policy, messages, true)).toBe(false)
  })

  test("a policy too large for one frame is primed, not cut", () => {
    const plan = prepareReview(messages, policy, { agent_mode: "smart" })
    expect(plan).toEqual({
      prime: { policy, transcript: "<transcript>rm -rf /</transcript>" },
    })
    const small = prepareReview(
      messages,
      "You are a security monitor for autonomous AI coding agents. <block>",
      { agent_mode: "smart" },
    )
    expect("payload" in small && String(small.payload.custom_prompt)).toContain(
      "<block>",
    )
  })
})
