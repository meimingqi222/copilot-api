import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Hono, type Context } from "hono"

import { PATHS, redirectPathsToDir } from "~/lib/paths"
import { managedConnectionFromInput } from "~/lib/provider-connections"
import { antigravityMcpRoutes } from "~/routes/antigravity-mcp/route"
import { createAntigravityAcpChatCompletionsOnce } from "~/services/antigravity/acp/bridge"
import { runRegistry } from "~/services/antigravity/acp/run-registry"
import {
  antigravityCallbackBaseUrl,
  setAntigravityCallbackBaseUrl,
} from "~/services/antigravity/acp/server-address"
import type {
  ChatCompletionResponse,
  ChatCompletionChunk,
  ChatCompletionsPayload,
  Message,
} from "~/services/protocols/chat/types"

const originalDir = PATHS.APP_DIR
const originalBinary = process.env.AGY_CLI_PATH
const originalCallback = antigravityCallbackBaseUrl()
let dataDir = ""
let launcherDir = ""
let launcherPath = ""
let server: ReturnType<typeof Bun.serve>
export const connection = managedConnectionFromInput({
  id: "synthetic-acp",
  provider: "antigravity",
  name: "Synthetic ACP",
})
connection.credentials[0].value = "synthetic-token"
connection.credentials[0].context = { expiresAt: Date.now() + 3600000 }
export const tools: ChatCompletionsPayload["tools"] = [
  {
    type: "function",
    function: {
      name: "lookup_probe",
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    },
  },
]

/** Current per-test data dir; valid inside a test after beforeEach ran. */
export function acpDataDir(): string {
  return dataDir
}

/**
 * Registers the shared ACP bridge fixture hooks (launcher, callback server,
 * per-test data dir) for the calling test file.
 */
export function registerAcpBridgeHooks(): void {
  beforeAll(() => {
    launcherDir = mkdtempSync(path.join(os.tmpdir(), "acp-bridge-launcher-"))
    const agentScript = path.join(
      import.meta.dir,
      "fixtures/antigravity-acp-agent.ts",
    )
    if (process.platform === "win32") {
      launcherPath = path.join(launcherDir, "agy.cmd")
      writeFileSync(
        launcherPath,
        `@echo off\r\n"${process.execPath}" "${agentScript}" %*\r\n`,
      )
    } else {
      launcherPath = agentScript
    }
    const app = new Hono().route(
      "/_internal/antigravity-mcp",
      antigravityMcpRoutes,
    )
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch })
  })

  afterAll(async () => {
    server?.stop(true)
    await removeTempDir(launcherDir)
  })

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), "acp-bridge-"))
    redirectPathsToDir(dataDir)
    process.env.AGY_CLI_PATH = launcherPath
    setAntigravityCallbackBaseUrl(`http://127.0.0.1:${server.port}`)
  })

  afterEach(async () => {
    runRegistry.disposeAll()
    redirectPathsToDir(originalDir)
    setAntigravityCallbackBaseUrl(originalCallback)
    if (originalBinary === undefined) delete process.env.AGY_CLI_PATH
    else process.env.AGY_CLI_PATH = originalBinary
    if (dataDir) await removeTempDir(dataDir)
  })
}

async function removeTempDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code === "EBUSY" || code === "EPERM") && attempt < 19) {
        await Bun.sleep(25)
        continue
      }
      throw error
    }
  }
}

export async function complete(
  messages: Message[],
  withTools = false,
  stream = false,
  c?: Context,
): Promise<ChatCompletionResponse> {
  const result = await createAntigravityAcpChatCompletionsOnce(
    { connection, credential: connection.credentials[0], c },
    {
      model: "gemini-3.8-flash",
      messages,
      tools: withTools ? tools : undefined,
      stream,
    },
  )
  if (!stream) return result as ChatCompletionResponse
  const response: ChatCompletionResponse = {
    id: "",
    object: "chat.completion",
    created: 0,
    model: "gemini-3.8-flash",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "" },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
  }
  for await (const event of result as AsyncIterable<{ data?: string }>) {
    if (!event.data || event.data === "[DONE]") continue
    const chunk = JSON.parse(event.data) as ChatCompletionChunk
    if (chunk.usage) response.usage = chunk.usage
    const choice = chunk.choices[0]
    if (!choice) continue
    if (typeof choice.delta.content === "string")
      response.choices[0].message.content =
        String(response.choices[0].message.content ?? "") + choice.delta.content
    if (choice.delta.tool_calls)
      response.choices[0].message.tool_calls = choice.delta.tool_calls.map(
        (call) => ({
          id: call.id!,
          type: "function",
          function: {
            name: call.function!.name!,
            arguments: call.function!.arguments!,
          },
        }),
      )
    if (choice.finish_reason)
      response.choices[0].finish_reason = choice.finish_reason
  }
  return response
}

export function assistant(response: ChatCompletionResponse): Message {
  return { ...response.choices[0].message, role: "assistant" }
}

export async function requestContext(userId?: string): Promise<Context> {
  let context!: Context
  await new Hono()
    .get("/", (c) => {
      context = c
      if (userId) c.set("userId", userId)
      return c.text("ok")
    })
    .request("/")
  return context
}
