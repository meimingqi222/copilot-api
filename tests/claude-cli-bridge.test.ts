import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Hono } from "hono"

import { HTTPError } from "~/lib/error"
import {
  __resetProviderConnectionsForTest,
  getProviderConnection,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import { claudeLimitHeaders } from "~/services/claude/limit-headers"
import { claudeMcpRoutes } from "~/routes/claude-mcp/route"
import { ClaudeCliUnavailableError } from "~/services/claude/cli/errors"
import { runRegistry } from "~/services/claude/cli/run-registry"
import {
  resetClaudeCallbackBaseUrlForTest,
  setClaudeCallbackBaseUrl,
} from "~/services/claude/cli/server-address"
import {
  collectClaudeCliMessages,
  streamClaudeCliMessages,
  type ClaudeCliRunContext,
} from "~/services/claude/cli/bridge"
import { setClaudeCliTestHooks } from "~/services/claude/cli/binary"

import {
  drain,
  installFakeClaude,
  testConnection,
  testCredential,
} from "./claude-cli-fixtures"
import { loopbackTest } from "./helpers/loopback-test"

const TOOL_USE_ID = "toolu_fake_1"

let context: ClaudeCliRunContext
let callbackServer: ReturnType<typeof Bun.serve> | undefined

/**
 * The fake CLI really POSTs its `tools/call` back, so the test mounts the real
 * callback route. That exercises parking, delivery and resume end to end.
 */
function startCallbackGateway(): string {
  const app = new Hono()
  app.route("/_internal/claude-mcp", claudeMcpRoutes)
  callbackServer = Bun.serve({ port: 0, fetch: app.fetch })
  return `http://127.0.0.1:${callbackServer.port}`
}

function useCallbackGateway(): void {
  setClaudeCallbackBaseUrl(startCallbackGateway())
}

beforeEach(async () => {
  runRegistry.clear()
  // Most scenarios do not call a tool; only tool scenarios need a listener.
  setClaudeCallbackBaseUrl("http://127.0.0.1:1")
  const launcher = await installFakeClaude()
  setClaudeCliTestHooks({
    findBinary: () => launcher,
    probeVersion: () => "9.9.9",
  })
  context = {
    connection: testConnection(),
    credential: testCredential(),
    model: "claude-sonnet-4-6",
    accessToken: "test-token",
  }
})

afterEach(() => {
  runRegistry.clear()
  callbackServer?.stop(true)
  callbackServer = undefined
  resetClaudeCallbackBaseUrlForTest()
  setClaudeCliTestHooks({})
  delete process.env.FAKE_CLAUDE_SCENARIO
  delete process.env.FAKE_CLAUDE_TOOL_ID
})

function userPayload(text: string, stream = true) {
  return {
    model: "claude-sonnet-4-6",
    max_tokens: 1024,
    stream,
    messages: [{ role: "user" as const, content: text }],
  }
}

function toolResultPayload(toolUseId: string, text: string, stream = true) {
  return {
    model: "claude-sonnet-4-6",
    max_tokens: 1024,
    stream,
    messages: [
      { role: "user" as const, content: "weather?" },
      {
        role: "assistant" as const,
        content: [
          {
            type: "tool_use" as const,
            id: toolUseId,
            name: "get_weather",
            input: { city: "SF" },
          },
        ],
      },
      {
        role: "user" as const,
        content: [
          {
            type: "tool_result" as const,
            tool_use_id: toolUseId,
            content: text,
          },
        ],
      },
    ],
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("timed out waiting for condition")
}

function textOf(events: Array<{ type: string }>): string {
  return events
    .map((event) => {
      if (event.type !== "content_block_delta") return ""
      const delta = (event as { delta?: { type?: string; text?: string } })
        .delta
      return delta?.type === "text_delta" ? (delta.text ?? "") : ""
    })
    .join("")
}

// ── happy paths ─────────────────────────────────────────────────────────────

describe("claude cli bridge", () => {
  loopbackTest(
    "tool_choice none refuses the callback without exposing or parking the tool",
    async () => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool"
      const reply = await collectClaudeCliMessages(context, {
        ...userPayload("answer in words"),
        tool_choice: { type: "none" },
        tools: [{ name: "get_weather", input_schema: { type: "object" } }],
      })
      expect(reply.stop_reason).toBe("end_turn")
      expect(reply.content.some((block) => block.type === "tool_use")).toBe(
        false,
      )
      expect(JSON.stringify(reply.content)).toContain(
        "not allowed for this turn",
      )
      expect(
        runRegistry.findParked([TOOL_USE_ID], {
          connectionId: context.connection.id,
          credentialId: context.credential.id,
        }),
      ).toBeUndefined()
    },
  )
  loopbackTest.each(["text", "image"])(
    "replays a mixed tool continuation instead of dropping new instructions (%s)",
    async (kind) => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool"
      await drain(
        await streamClaudeCliMessages(context, userPayload("weather?")),
      )
      const resumed = toolResultPayload(TOOL_USE_ID, "sunny")
      const mixed = {
        ...resumed,
        messages: [
          ...resumed.messages.slice(0, -1),
          {
            role: "user" as const,
            content: [
              {
                type: "tool_result" as const,
                tool_use_id: TOOL_USE_ID,
                content: "sunny",
              },
              ...(kind === "text" ?
                [
                  {
                    type: "text" as const,
                    text: "New instruction: answer in Chinese",
                  },
                ]
              : [
                  {
                    type: "image" as const,
                    source: {
                      type: "base64" as const,
                      media_type: "image/png" as const,
                      data: "new-image-content",
                    },
                  },
                ]),
            ],
          },
        ],
      }
      process.env.FAKE_CLAUDE_SCENARIO = "persistent"
      const response = await collectClaudeCliMessages(context, mixed)
      expect(JSON.stringify(response.content)).toContain(
        kind === "text" ?
          "New instruction: answer in Chinese"
        : "new-image-content",
      )
      expect(JSON.stringify(response.content)).toContain("sunny")
    },
  )
  loopbackTest(
    "accepts an immediate tool result before the callback and adds tools to the same run",
    async () => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool-delayed"
      const tools = [{ name: "get_weather", input_schema: { type: "object" } }]
      const first = await drain(
        await streamClaudeCliMessages(context, {
          ...userPayload("weather?"),
          tools,
        }),
      )
      expect(first.at(-1)?.type).toBe("message_stop")
      const parked = runRegistry.findParked([TOOL_USE_ID], {
        connectionId: context.connection.id,
        credentialId: context.credential.id,
      })
      expect(parked).toBeDefined()
      expect(parked?.run.hasPending(TOOL_USE_ID)).toBe(false)
      const second = await drain(
        await streamClaudeCliMessages(context, {
          ...toolResultPayload(TOOL_USE_ID, "sunny"),
          tools: [
            ...tools,
            { name: "extra", input_schema: { type: "object" } },
          ],
        }),
      )
      expect(textOf(second)).toContain("sunny")
      expect(textOf(second)).toContain('"name":"extra"')
      expect(runRegistry.size).toBeLessThanOrEqual(1)
    },
  )
  test("streams a text turn", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    const events = await drain(
      await streamClaudeCliMessages(context, userPayload("hi")),
    )
    expect(events.map((event) => event.type)).toContain("message_start")
    expect(events.at(-1)?.type).toBe("message_stop")
    expect(textOf(events)).toContain("hello")
  })

  test("the turn's rate_limit_event reaches the account's quota", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    const resetsAt = Math.floor(Date.now() / 1000) + 3600
    process.env.FAKE_CLAUDE_RATE_LIMIT = JSON.stringify({
      status: "allowed",
      unifiedWindows: { five_hour: { utilization: 0.37, resetsAt } },
    })
    upsertProviderConnection(context.connection)
    try {
      await drain(await streamClaudeCliMessages(context, userPayload("hi")))
      expect(
        claudeLimitHeaders(
          getProviderConnection(context.connection.id)?.credentials[0].quota
            ?.details,
        ),
      ).toEqual({
        "anthropic-ratelimit-unified-5h-utilization": "0.37",
        "anthropic-ratelimit-unified-5h-reset": String(resetsAt),
      })
    } finally {
      delete process.env.FAKE_CLAUDE_RATE_LIMIT
      __resetProviderConnectionsForTest()
    }
  }, 15_000)

  /**
   * Privacy: Claude Code writes full conversation transcripts under its config
   * dir. Pointing `CLAUDE_CONFIG_DIR` at our own data dir keeps them out of the
   * user's real `~/.claude` (and makes them ours to prune — see transcripts.ts).
   */
  test("points the CLI at our own config dir, not the user's ~/.claude", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    const events = await drain(
      await streamClaudeCliMessages(context, userPayload("hi")),
    )
    expect(textOf(events)).toContain("configDir=set")
  })

  test("returns a complete response for a non-streaming request", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    const response = await collectClaudeCliMessages(
      context,
      userPayload("hi", false),
    )
    expect(response.role).toBe("assistant")
    expect(response.content[0]).toMatchObject({ type: "text" })
    expect(response.usage.input_tokens).toBe(10)
    expect(response.usage.cache_read_input_tokens).toBe(7)
  })

  test("rewrites the model to the one the caller asked for", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    const events = await drain(
      await streamClaudeCliMessages(context, userPayload("hi")),
    )
    const start = events.find((event) => event.type === "message_start")
    expect(
      start?.type === "message_start" ? start.message.model : undefined,
    ).toBe("claude-sonnet-4-6")
  })

  loopbackTest("strips the MCP prefix from the tool name", async () => {
    useCallbackGateway()
    process.env.FAKE_CLAUDE_SCENARIO = "tool"
    process.env.FAKE_CLAUDE_TOOL_ID = TOOL_USE_ID
    const events = await drain(
      await streamClaudeCliMessages(context, userPayload("weather?")),
    )
    const start = events.find(
      (event) =>
        event.type === "content_block_start"
        && event.content_block.type === "tool_use",
    )
    expect(
      start?.type === "content_block_start" ? start.content_block : undefined,
    ).toMatchObject({ type: "tool_use", name: "get_weather", id: TOOL_USE_ID })
  })

  /**
   * The whole point of the bridge: the CLI parks on the tool call, the caller's
   * next request delivers the result, and the *same* run finishes the turn.
   * If the bridge had restarted a process, `findParked` would not have matched
   * and the registry would hold two runs.
   */
  loopbackTest(
    "resumes the same run when the caller returns the tool result",
    async () => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool"
      process.env.FAKE_CLAUDE_TOOL_ID = TOOL_USE_ID

      const first = await drain(
        await streamClaudeCliMessages(context, userPayload("weather?")),
      )
      expect(first.at(-1)?.type).toBe("message_stop")

      await waitFor(
        () =>
          runRegistry.findParked([TOOL_USE_ID], {
            connectionId: context.connection.id,
            credentialId: context.credential.id,
          }) !== undefined,
      )
      expect(runRegistry.size).toBe(1)

      const second = await drain(
        await streamClaudeCliMessages(
          context,
          toolResultPayload(TOOL_USE_ID, "sunny"),
        ),
      )
      expect(runRegistry.size).toBe(1)
      expect(textOf(second)).toContain("sunny")
    },
  )

  loopbackTest(
    "collects the resumed turn for a non-streaming caller",
    async () => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool"
      process.env.FAKE_CLAUDE_TOOL_ID = TOOL_USE_ID

      await collectClaudeCliMessages(context, userPayload("weather?", false))
      await waitFor(
        () =>
          runRegistry.findParked([TOOL_USE_ID], {
            connectionId: context.connection.id,
            credentialId: context.credential.id,
          }) !== undefined,
      )
      const response = await collectClaudeCliMessages(
        context,
        toolResultPayload(TOOL_USE_ID, "sunny", false),
      )
      expect(response.content[0]).toMatchObject({ type: "text" })
      expect(JSON.stringify(response.content)).toContain("sunny")
    },
  )

  test("starts a fresh run when the tool result matches nothing parked", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    const events = await drain(
      await streamClaudeCliMessages(
        context,
        toolResultPayload("toolu_unknown", "stale"),
      ),
    )
    expect(events.at(-1)?.type).toBe("message_stop")
  })
})

// ── lifecycle ───────────────────────────────────────────────────────────────

describe("claude cli run lifecycle", () => {
  test("a finished run leaves the registry", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "text"
    await drain(await streamClaudeCliMessages(context, userPayload("hi")))
    await waitFor(() => runRegistry.size === 0)
    expect(runRegistry.size).toBe(0)
  })

  /**
   * Each run is a whole node process, so a connection must be capped. A parked
   * run still counts: it is holding a process while it waits for the caller.
   */
  loopbackTest(
    "refuses a new run once the connection is at its cap",
    async () => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool"
      process.env.FAKE_CLAUDE_TOOL_ID = TOOL_USE_ID
      process.env.COPILOT_API_CLAUDE_MAX_RUNS = "1"
      try {
        await drain(await streamClaudeCliMessages(context, userPayload("a")))
        await waitFor(() => runRegistry.size === 1)
        await expect(
          streamClaudeCliMessages(context, userPayload("b")),
        ).rejects.toThrow(/concurrency limit reached/)
      } finally {
        delete process.env.COPILOT_API_CLAUDE_MAX_RUNS
      }
    },
  )

  loopbackTest(
    "the cap is per connection, not global",
    async () => {
      useCallbackGateway()
      process.env.FAKE_CLAUDE_SCENARIO = "tool"
      process.env.FAKE_CLAUDE_TOOL_ID = TOOL_USE_ID
      process.env.COPILOT_API_CLAUDE_MAX_RUNS = "1"
      try {
        await drain(await streamClaudeCliMessages(context, userPayload("a")))
        await waitFor(() => runRegistry.size === 1)
        const other = {
          ...context,
          connection: testConnection({ id: "conn-other" }),
        }
        const events = await drain(
          await streamClaudeCliMessages(other, userPayload("b")),
        )
        expect(events.at(-1)?.type).toBe("message_stop")
      } finally {
        delete process.env.COPILOT_API_CLAUDE_MAX_RUNS
      }
      // Two sequential fake-CLI spawns; each costs ~2.4s on Windows, which
      // straddles the default 5s timeout.
    },
    15_000,
  )
})

// ── failure paths ───────────────────────────────────────────────────────────

describe("claude cli bridge failures", () => {
  test.each([
    ["auth-expired", 401],
    ["auth-kind", 401],
    ["auth-temporary", 502],
    ["auth-forbidden", 502],
  ])(
    "classifies Claude Code's %s failure before streaming as %d",
    async (scenario, status) => {
      process.env.FAKE_CLAUDE_SCENARIO = scenario
      const error = await streamClaudeCliMessages(
        context,
        userPayload("hi"),
      ).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(HTTPError)
      const response = (error as HTTPError).response
      expect(response.status).toBe(status)
      const body = (await response.json()) as {
        error: { type: string; message: string }
      }
      expect(body.error.type).toBe(
        status === 401 ? "authentication_error" : "api_error",
      )
      expect(
        body.error.message.includes("Sign in to this Claude account again"),
      ).toBe(status === 401)
      expect(runRegistry.size).toBe(0)
    },
    15_000,
  )

  test("turns a quota error before the first token into a retryable 429", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "error"
    await expect(
      streamClaudeCliMessages(context, userPayload("hi")),
    ).rejects.toThrow(/usage limit reached/)
    try {
      await streamClaudeCliMessages(context, userPayload("hi"))
    } catch (error) {
      expect(error).toBeInstanceOf(HTTPError)
      expect((error as HTTPError).response.status).toBe(429)
    }
    // Two sequential fake-CLI spawns; each costs ~2.4s on Windows.
  }, 15_000)

  test("Claude Code's own too-long check is a 400 that says whose check it was", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "too-long"
    const error = await streamClaudeCliMessages(
      context,
      userPayload("hi"),
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(HTTPError)
    const response = (error as HTTPError).response
    // A 400 is not failed over or retried; the client compacts instead.
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      error: { type: string; message: string }
    }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain("Prompt is too long")
    expect(body.error.message).toContain("Claude Code's own check")
  }, 15_000)

  /**
   * The CLI's stderr is an external process's output: it may carry tokens,
   * paths or user content. It is logged for the operator but must never be
   * forwarded to the API client.
   */
  test.each(["fail", "empty-exit"])(
    "reports a silent %s without leaking stderr to the client",
    async (scenario) => {
      process.env.FAKE_CLAUDE_SCENARIO = scenario
      try {
        await streamClaudeCliMessages(context, userPayload("hi"))
        throw new Error("expected a throw")
      } catch (error) {
        const message = (error as Error).message
        expect(message).toContain(
          scenario === "fail" ? "exited with code 1" : "without an answer",
        )
        expect(message).not.toContain("not signed in")
        expect(message).not.toContain("fake claude")
      }
    },
  )

  test("a failed run leaves no registered run behind", async () => {
    process.env.FAKE_CLAUDE_SCENARIO = "error"
    await expect(
      streamClaudeCliMessages(context, userPayload("hi")),
    ).rejects.toThrow()
    expect(runRegistry.size).toBe(0)
  })

  test("throws a clear error when no claude binary is installed", async () => {
    setClaudeCliTestHooks({ findBinary: () => undefined })
    await expect(
      streamClaudeCliMessages(context, userPayload("hi")),
    ).rejects.toThrow(ClaudeCliUnavailableError)
  })

  test("the failure names the install command", async () => {
    setClaudeCliTestHooks({ findBinary: () => undefined })
    try {
      await streamClaudeCliMessages(context, userPayload("hi"))
      throw new Error("expected a throw")
    } catch (error) {
      expect((error as Error).message).toContain("claude auth login")
    }
  })
})

test("Print acknowledges oversized JSON schema and safeguards before sending the user turn", async () => {
  process.env.FAKE_CLAUDE_SCENARIO = "startup-values"
  const schema = {
    type: "object",
    description: "界".repeat(6500),
    properties: { nested: { type: "string" } },
  }
  const safeguards = [
    {
      classifier_context: {
        artifacts: ["界".repeat(6100)],
        purpose: "fixture",
      },
    },
  ]
  const reply = await collectClaudeCliMessages(context, {
    ...userPayload("hi", false),
    output_config: {
      format: {
        type: "json_schema",
        schema: { ...schema, $schema: "unused dialect" },
      },
    },
    safeguards,
  })
  expect(reply.content).toEqual([
    {
      type: "text",
      text: JSON.stringify({
        schema,
        extraBody: { safeguards },
        startupHadSchema: false,
        startupHadBody: false,
      }),
    },
  ])
}, 20_000)
