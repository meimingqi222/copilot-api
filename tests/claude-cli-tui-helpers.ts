import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { ClaudeCliRunContext } from "~/services/claude/cli/bridge"
import { setClaudeCliTestHooks } from "~/services/claude/cli/binary"
import {
  resetClaudeCallbackBaseUrlForTest,
  setClaudeCallbackBaseUrl,
} from "~/services/claude/cli/server-address"
import { runRegistry } from "~/services/claude/cli/run-registry"
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/services/protocols/anthropic/types"

import { testConnection, testCredential } from "./claude-cli-fixtures"

/** Mutable per-test fixture state owned by a claude-cli-tui test file. */
export interface ClaudeTuiTestState {
  context: ClaudeCliRunContext
  launcherDir: string
  server: ReturnType<typeof Bun.serve> | undefined
}

export async function setupClaudeTuiFixture(
  state: ClaudeTuiTestState,
): Promise<void> {
  process.argv[1] = path.resolve(
    process.env.COPILOT_API_TEST_CLAUDE_ENTRY ?? "src/main.ts",
  )
  runRegistry.clear()
  state.launcherDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "fake claude tui "),
  )
  const fixture = path.join(import.meta.dir, "fixtures/claude-cli/tui.ts")
  const launcher = path.join(
    state.launcherDir,
    process.platform === "win32" ? "claude.cmd" : "claude",
  )
  await fs.writeFile(
    launcher,
    process.platform === "win32" ?
      `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
  )
  if (process.platform !== "win32") await fs.chmod(launcher, 0o755)
  setClaudeCliTestHooks({ findBinary: () => launcher })
  setClaudeCallbackBaseUrl("http://127.0.0.1:1")
  state.context = {
    connection: testConnection({
      id: `tui-${Date.now()}`,
      metadata: { claudeCliMode: "interactive" },
    }),
    credential: testCredential(),
    model: "claude-sonnet-4-6",
    accessToken: "test-token",
  }
  process.env.COPILOT_API_CLAUDE_TUI_FAST_POLL = "1"
}

export async function teardownClaudeTuiFixture(
  state: ClaudeTuiTestState,
  originalEntry: string,
): Promise<void> {
  process.argv[1] = originalEntry
  runRegistry.clear()
  state.server?.stop(true)
  state.server = undefined
  resetClaudeCallbackBaseUrlForTest()
  setClaudeCliTestHooks({})
  delete process.env.FAKE_TUI_SCENARIO
  delete process.env.FAKE_TUI_PID_FILE
  delete process.env.COPILOT_API_CLAUDE_VERIFY_TUI_INPUT
  delete process.env.COPILOT_API_CLAUDE_TUI_FAST_POLL
  await fs.rm(state.launcherDir, { recursive: true, force: true })
}

export function tuiPayload(
  context: ClaudeCliRunContext,
): AnthropicMessagesPayload {
  return {
    model: context.model,
    max_tokens: 100,
    messages: [{ role: "user", content: "hi 中文" }],
  }
}

export function tuiText(response: AnthropicResponse): string {
  return response.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
}

export function tuiNext(
  first: AnthropicMessagesPayload,
  response: AnthropicResponse,
): AnthropicMessagesPayload {
  return {
    ...first,
    messages: [
      ...first.messages,
      {
        role: "assistant",
        content: response.content as Extract<
          AnthropicMessagesPayload["messages"][number],
          { role: "assistant" }
        >["content"],
      },
      { role: "user", content: "second turn" },
    ],
  }
}
