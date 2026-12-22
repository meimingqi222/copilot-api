import { afterEach, beforeEach, expect, test } from "bun:test"

import { adminRoutes } from "~/routes/admin/route"
import { state } from "~/lib/state"
import {
  collectClaudeCliMessages,
  streamClaudeCliMessages,
  type ClaudeCliRunContext,
} from "~/services/claude/cli/bridge"
import { claudeCliArgs } from "~/services/claude/cli/args"
import { startClaudeSafeguards } from "~/services/claude/cli/env"
import { selectClaudeCliMode } from "~/services/claude/cli/mode"
import {
  bracketClaudePaste,
  claudePasteGroups,
  cleanClaudePaste,
  interactiveClaudeArgs,
} from "~/services/claude/cli/tui-args"
import { runRegistry } from "~/services/claude/cli/run-registry"
import { testConnection } from "./claude-cli-fixtures"
import {
  setupClaudeTuiFixture,
  teardownClaudeTuiFixture,
  tuiNext as next,
  tuiPayload,
  tuiText as text,
  type ClaudeTuiTestState,
} from "./claude-cli-tui-helpers"

let context: ClaudeCliRunContext
const originalEntry = process.argv[1]
const tuiFixture: ClaudeTuiTestState = {
  context: undefined as unknown as ClaudeCliRunContext,
  launcherDir: "",
  server: undefined,
}
const payload = () => tuiPayload(context)
beforeEach(async () => {
  await setupClaudeTuiFixture(tuiFixture)
  context = tuiFixture.context
})
afterEach(async () => {
  await teardownClaudeTuiFixture(tuiFixture, originalEntry)
})

test("mode selection defaults to interactive and keeps explicit -p and SDK-only contracts", () => {
  const request = payload()
  // An account with no saved choice runs interactive, as in Magpie.
  expect(
    selectClaudeCliMode(testConnection({ metadata: {} }), request).mode,
  ).toBe("interactive")
  expect(selectClaudeCliMode(testConnection(), request).mode).toBe("print")
  expect(selectClaudeCliMode(context.connection, request).mode).toBe(
    "interactive",
  )
  for (const change of [
    {
      output_config: {
        format: { type: "json_schema" as const, schema: { type: "object" } },
      },
    },
    { tools: [{ type: "web_search_20250305", name: "web_search" }] },
    { messages: [{ role: "user" as const, content: "a".repeat(410 * 1024) }] },
  ])
    expect(() =>
      selectClaudeCliMode(context.connection, { ...request, ...change }),
    ).toThrow("Interactive mode")
  const args = interactiveClaudeArgs(
    claudeCliArgs({ model: "m", mcpConfigPath: "mcp.json", effort: "xhigh" }),
    "sid",
  )
  expect(args).not.toContain("-p")
  expect(args).not.toContain("--no-session-persistence")
  expect(args).not.toContain("--dangerously-skip-permissions")
  expect(args).toContain("xhigh")
  expect(args).toContain("mcp__copilotapi")
  expect(
    bracketClaudePaste(
      cleanClaudePaste("\u2066\u200b/clear\x1b[201~\x03", true),
    ),
  ).toBe("\x1b[200~\n/clear[201~\x1b[201~")
  expect(cleanClaudePaste("👩‍💻\u2028next\u2029line\u202e", true)).toBe(
    "👩‍💻\nnext\nline",
  )
  expect(cleanClaudePaste("ex\u200bit", true)).toBe("[user message]\nexit")
})

test("interactive attaches a system prompt file and types bounded text without an image-path paste", async () => {
  const input = `${"a".repeat(779)}e\u0301\n${"界".repeat(490)}\na.png\nb.JPEG\n${"\t".repeat(220)}end of the user request`
  const request = {
    ...payload(),
    system: "Keep it short",
    messages: [{ role: "user" as const, content: input }],
  }
  const reply = await collectClaudeCliMessages(context, request)
  const detail = JSON.parse(text(reply)) as {
    input: string
    pastes: string[]
    system: unknown
  }
  expect(detail.system).toEqual({
    flag: "--append-system-prompt-file",
    text: "Keep it short",
  })
  expect(detail.input).toBe(input)
  expect(detail.pastes.length).toBeGreaterThan(1)
  expect(detail.pastes[0]).toBe("a".repeat(779))
  for (const part of detail.pastes) {
    expect(part.replaceAll("\t", "    ").length).toBeLessThanOrEqual(780)
    expect(Buffer.byteLength(part) + 12).toBeLessThanOrEqual(1000)
    expect(part.split("\n").length).toBeLessThanOrEqual(3)
    expect(part).not.toMatch(/\.(?:png|jpe?g|gif|webp)["']?[ \t]*$/im)
  }
})

test("the oversized paste keeps the head and tail typed in order", () => {
  const input = "begin!\n" + "中文alpha βeta\n".repeat(19_000) + "end!"
  const [head, middle, tail] = claudePasteGroups(input)
  expect(head.parts.length).toBe(500)
  expect(middle.collapsed).toBe(true)
  expect(middle.parts).toHaveLength(1)
  expect(tail.parts.length).toBe(1500)
  expect([...head.parts, ...middle.parts, ...tail.parts].join("")).toBe(input)
  const withImageName =
    input.slice(0, 40_000) + "\nexample.jpg\n" + input.slice(40_000)
  const middlePastes = claudePasteGroups(withImageName)
    .slice(1, -1)
    .flatMap((group) => group.parts)
  expect(middlePastes).toHaveLength(2)
  expect(middlePastes[0].endsWith("example.")).toBe(true)
  expect(middlePastes[1].startsWith("jpg\n")).toBe(true)
})

test.each(["tap", "transcript", "trust", "chrome"])(
  "real PTY %s output keeps text, usage and a persistent second turn",
  async (scenario) => {
    process.env.FAKE_TUI_SCENARIO = scenario
    const first = payload()
    const reply = await collectClaudeCliMessages(context, first)
    const detail = JSON.parse(text(reply)) as {
      pid: number
      turn: number
      args: Array<string>
      input: string
      entrypoint: unknown
      tap: unknown
    }
    expect(detail.args).not.toContain("-p")
    expect(detail.input).toContain("hi 中文")
    expect(detail.entrypoint).toBeNull()
    expect(detail.tap).toBeNull()
    expect(reply.usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 4,
      cache_read_input_tokens: 7,
    })
    const second = JSON.parse(
      text(await collectClaudeCliMessages(context, next(first, reply))),
    ) as { pid: number; turn: number }
    expect(second).toMatchObject({ pid: detail.pid, turn: 2 })
  },
  30_000,
)

test("the first interactive prompt waits for the MCP tool list", async () => {
  process.env.FAKE_TUI_SCENARIO = "slow-mcp"
  const request = {
    ...payload(),
    tools: [{ name: "echo", input_schema: { type: "object" } }],
  }
  const reply = await collectClaudeCliMessages(context, request)
  expect(JSON.parse(text(reply))).toMatchObject({ toolsListed: true })
})

test("an interactive authentication failure from the transcript becomes a 401", async () => {
  process.env.FAKE_TUI_SCENARIO = "auth"
  await expect(
    collectClaudeCliMessages(context, payload()),
  ).rejects.toMatchObject({
    response: { status: 401 },
    message:
      "Account sign-in refused · Sign in to this Claude account again in copilot-api",
  })
  expect(runRegistry.size).toBe(0)
})

test("the interactive cold resume tails only new rows and sends only the new turn", async () => {
  context.callerId = "interactive-restart-caller"
  const first = payload()
  const answer = await collectClaudeCliMessages(context, first)
  runRegistry.clear()
  const resumed = JSON.parse(
    text(await collectClaudeCliMessages(context, next(first, answer))),
  )
  expect(resumed.args).toContain("--resume")
  expect(resumed.args).not.toContain("--session-id")
  expect(resumed.input).toBe("second turn")
}, 20_000)

test.each(["cut", "wrapped"])(
  "console transcript verification handles %s input before exposing any reply",
  async (scenario) => {
    process.env.COPILOT_API_CLAUDE_VERIFY_TUI_INPUT = "1"
    process.env.FAKE_TUI_SCENARIO = scenario
    if (scenario === "cut") {
      await expect(streamClaudeCliMessages(context, payload())).rejects.toThrow(
        "did not deliver the complete Claude Code message",
      )
    } else {
      expect(
        JSON.parse(text(await collectClaudeCliMessages(context, payload())))
          .input,
      ).toBe("hi 中文")
    }
  },
  15_000,
)

test("live terminal snapshots redact the account token and are denied to non-admin requests", async () => {
  process.env.FAKE_TUI_SCENARIO = "screen"
  await collectClaudeCliMessages(context, payload())
  const screens = await runRegistry.screens()
  expect(screens).toHaveLength(1)
  expect(screens[0].text).toContain("Live screen with [REDACTED:oauth]")
  expect(screens[0].text).not.toContain(context.accessToken)
  expect(
    (await adminRoutes.request("/api/diagnostics/claude-screens")).status,
  ).toBe(403)
  const priorToken = state.adminSessionToken
  const priorExpiry = state.adminSessionExpiresAt
  try {
    state.adminSessionToken = "screen-admin-fixture"
    state.adminSessionExpiresAt = Date.now() + 60_000
    const response = await adminRoutes.request(
      "/api/diagnostics/claude-screens",
      { headers: { cookie: "copilot_api_admin=screen-admin-fixture" } },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.json()).toMatchObject({
      screens: [{ connectionId: context.connection.id }],
    })
  } finally {
    state.adminSessionToken = priorToken
    state.adminSessionExpiresAt = priorExpiry
  }
  runRegistry.clear()
  expect(await runRegistry.screens()).toEqual([])
})

test("interactive safeguards reach the child and changed safety context starts a fresh run", async () => {
  const first = {
    ...payload(),
    safeguards: [
      {
        dangerous_tool_use: {
          classifier_context: { purpose: "fictional-test" },
        },
      },
    ],
  }
  const reply = await collectClaudeCliMessages(context, first)
  const detail = JSON.parse(text(reply)) as { pid: number; extraBody: unknown }
  expect(detail.extraBody).toEqual({ safeguards: first.safeguards })
  const follow = { ...next(first, reply), safeguards: [] }
  const second = JSON.parse(
    text(await collectClaudeCliMessages(context, follow)),
  ) as { pid: number; extraBody: unknown }
  expect(second.pid).not.toBe(detail.pid)
  expect(second.extraBody).toEqual({ safeguards: [] })
}, 30_000)

test("an oversized interactive safeguard gets only a bounded startup stand-in", () => {
  const large = "界".repeat(6500)
  const safeguards = [
    {
      classifier_context: {
        mode: "fixture",
        artifacts: [large],
        chrome_navigation: { tabs: [large], state: "open" },
        git_state: { branch: "example", status: large },
      },
    },
  ]
  expect(JSON.parse(startClaudeSafeguards(safeguards))).toEqual({
    safeguards: [
      {
        classifier_context: {
          mode: "fixture",
          chrome_navigation: { state: "open" },
          git_state: { branch: "example" },
        },
      },
    ],
  })
  expect(safeguards[0].classifier_context.artifacts).toEqual([large])
  expect(
    JSON.parse(
      startClaudeSafeguards([{ classifier_context: { rules: large } }]),
    ),
  ).toEqual({ safeguards: [] })
})
