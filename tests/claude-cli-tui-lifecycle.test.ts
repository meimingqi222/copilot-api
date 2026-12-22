import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Hono } from "hono"

import { claudeMcpRoutes } from "~/routes/claude-mcp/route"
import {
  collectClaudeCliMessages,
  type ClaudeCliRunContext,
} from "~/services/claude/cli/bridge"
import { ClaudeCliUnavailableError } from "~/services/claude/cli/errors"
import { runRegistry } from "~/services/claude/cli/run-registry"
import { setClaudeCallbackBaseUrl } from "~/services/claude/cli/server-address"
import type { AnthropicMessagesPayload } from "~/services/protocols/anthropic/types"
import { loopbackTest } from "./helpers/loopback-test"
import {
  setupClaudeTuiFixture,
  teardownClaudeTuiFixture,
  tuiNext as next,
  tuiPayload,
  tuiText as text,
  type ClaudeTuiTestState,
} from "./claude-cli-tui-helpers"

let context: ClaudeCliRunContext
let launcherDir: string
let server: ReturnType<typeof Bun.serve> | undefined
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
  launcherDir = tuiFixture.launcherDir
})
afterEach(async () => {
  tuiFixture.server = server
  await teardownClaudeTuiFixture(tuiFixture, originalEntry)
})

loopbackTest(
  "interactive tool calls park and resume through the existing MCP callback",
  async () => {
    process.env.FAKE_TUI_SCENARIO = "tool"
    const app = new Hono().route("/_internal/claude-mcp", claudeMcpRoutes)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    setClaudeCallbackBaseUrl(`http://127.0.0.1:${server.port}`)
    const first = {
      ...payload(),
      tools: [
        {
          name: "echo",
          description: "echo",
          input_schema: {
            type: "object",
            properties: { word: { type: "string" } },
          },
        },
      ],
    } satisfies AnthropicMessagesPayload
    const reply = await collectClaudeCliMessages(context, first)
    expect(reply.stop_reason).toBe("tool_use")
    expect(reply.content[0]).toMatchObject({
      type: "tool_use",
      name: "echo",
      input: { word: "hello" },
    })
    const follow = next(first, reply)
    follow.messages[follow.messages.length - 1] = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_tui",
          content: "tool result delivered",
        },
      ],
    }
    const result = await collectClaudeCliMessages(context, follow)
    expect(text(result)).toContain("tool result delivered")
  },
  30_000,
)

loopbackTest(
  "an interactive tool answer branches from its saved call after a restart",
  async () => {
    process.env.FAKE_TUI_SCENARIO = "tool"
    context.callerId = "restart-parked-caller"
    const app = new Hono().route("/_internal/claude-mcp", claudeMcpRoutes)
    server = Bun.serve({ port: 0, fetch: app.fetch })
    setClaudeCallbackBaseUrl(`http://127.0.0.1:${server.port}`)
    const first: AnthropicMessagesPayload = {
      ...payload(),
      tools: [{ name: "echo", input_schema: { type: "object" } }],
    }
    const reply = await collectClaudeCliMessages(context, first)
    expect(reply.stop_reason).toBe("tool_use")
    const follow = next(first, reply)
    follow.messages[2] = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_tui",
          content: "recovered result",
        },
      ],
    }
    runRegistry.clear()
    const result = JSON.parse(
      text(await collectClaudeCliMessages(context, follow)),
    )
    expect(result.args).toContain("--resume")
    expect(result.input).toContain("Assistant: \n[tool call echo id=toolu_tui")
    expect(result.input).toContain(
      "[tool result id=toolu_tui]\nrecovered result",
    )
    expect(result.input).not.toContain("hi 中文")
  },
  20_000,
)

test("interactive startup failure never launches a print request", async () => {
  process.env.FAKE_TUI_SCENARIO = "startup-fail"
  await expect(
    collectClaudeCliMessages(context, payload()),
  ).rejects.toBeInstanceOf(ClaudeCliUnavailableError)
}, 30_000)

test.each(["bypass", "startup-fail", "undrawn"])(
  "interactive startup diagnostics explain %s without exposing process arguments",
  async (scenario) => {
    if (scenario === "undrawn" && process.platform === "win32") return
    const waitCommand = path.join(launcherDir, "security")
    if (scenario === "undrawn") {
      await fs.writeFile(
        waitCommand,
        "#!/bin/sh\nsleep 60 &\ntrap 'kill $!' TERM HUP EXIT\nwait\n",
      )
      await fs.chmod(waitCommand, 0o755)
    }
    const config = path.join(launcherDir, "tui.json")
    await fs.writeFile(
      config,
      JSON.stringify({
        command: [
          process.execPath,
          path.resolve("tests/fixtures/claude-cli/tui.ts"),
        ],
        args: ["--mcp-config", path.join(launcherDir, "mcp.json")],
        cwd: launcherDir,
        configDir: launcherDir,
        tmpDir: launcherDir,
      }),
    )
    const child = Bun.spawn(
      [process.execPath, process.argv[1], "claude-tui-helper", config],
      {
        env: {
          ...process.env,
          FAKE_TUI_SCENARIO: scenario,
          FAKE_TUI_WAIT_COMMAND: waitCommand,
          CLAUDE_CONFIG_DIR: launcherDir,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code).toBe(1)
      expect(stdout).toContain("copilot_tui_unavailable")
      expect(stdout).not.toContain('"subtype":"init"')
      expect(stdout).not.toContain("UNSAFE_ACCEPTED")
      if (scenario === "bypass") expect(stderr).toContain("Bypass Permissions")
      if (scenario === "startup-fail") {
        expect(stderr).toContain("startup explanation from Claude Code")
        expect(stdout).toContain("startup explanation from Claude Code")
      }
      if (scenario === "undrawn") {
        expect(stderr).toContain("0 bytes read")
        if (process.platform === "darwin")
          expect(stderr).toContain("macOS Keychain")
        else
          // Linux ps names the shell interpreter, not necessarily its script.
          expect(stderr).toMatch(/it waits on .+, \d+ MiB resident/)
        expect(stderr).not.toContain("private-diagnostic-argument")
      }
    } finally {
      child.kill()
      child.stdin.end()
      await child.exited
    }
  },
  60_000,
)

test("changing the account mode cannot reuse the previous interactive process", async () => {
  const first = payload()
  const reply = await collectClaudeCliMessages(context, first)
  context.connection.metadata!.claudeCliMode = "print"
  // The interactive-only fixture refuses -p: success would mean a stale run was reused.
  await expect(
    collectClaudeCliMessages(context, next(first, reply)),
  ).rejects.toThrow()
}, 30_000)

test("cancellation ends the real PTY child and releases its run", async () => {
  const pidFile = path.join(launcherDir, "pid")
  process.env.FAKE_TUI_SCENARIO = "hang"
  process.env.FAKE_TUI_PID_FILE = pidFile
  const controller = new AbortController()
  const pending = collectClaudeCliMessages(
    { ...context, signal: controller.signal },
    payload(),
  )
  // Attach the rejection handler before aborting so it is never unhandled.
  const rejection = pending.catch((error: unknown) => error)
  const readyBy = Date.now() + 15_000
  while (!(await Bun.file(pidFile).exists()) && Date.now() < readyBy)
    await Bun.sleep(20)
  expect(await Bun.file(pidFile).exists()).toBe(true)
  const pid = Number(await Bun.file(pidFile).text())
  controller.abort(new Error("cancel tui test"))
  expect(await rejection).toBeInstanceOf(Error)
  const deadBy = Date.now() + 8000
  let live = true
  while (live && Date.now() < deadBy) {
    try {
      process.kill(pid, 0)
      await Bun.sleep(30)
    } catch {
      live = false
    }
  }
  expect(live).toBe(false)
}, 30_000)
