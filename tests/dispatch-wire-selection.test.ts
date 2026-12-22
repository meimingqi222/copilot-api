import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import { Hono } from "hono"
import type { Context } from "hono"

import { bunWebsocket } from "~/lib/bun-websocket"
import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import {
  removeProviderConnection,
  upsertProviderConnection,
} from "~/lib/provider-connections"
import type { ProviderAdmission } from "~/lib/request-admission"
import { server } from "~/server"

import { LocalPayloadUnsupportedError } from "~/lib/error"
import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import {
  bindRequestLogContext,
  createDetachedRequestLog,
} from "~/lib/request-log"
import { dispatchRequest } from "~/services/dispatch/shared"
import {
  getProtocolAdapter,
  initializeProtocolAdapters,
} from "~/services/protocols"

import { loopbackTest } from "./helpers/loopback-test"
import { setTestAccounts } from "./helpers/set-accounts"

/**
 * A model that serves one wire must not be sent on another.
 *
 * The route builder falls back to an endpoint the model does serve and marks
 * the target `isTranslated`. The dispatch then has to translate the request
 * onto that endpoint. Using the adapter's method for the wire the client
 * asked for instead reaches an upstream that does not serve that model on
 * that wire, and the answer is an upstream refusal — for OMP Pass a free
 * model only served on Chat Completions answered a `/v1/responses` request
 * with "previous_response_id and conversation are not supported".
 */
afterEach(() => {
  resetAdaptiveRateLimiterForTest()
})

beforeEach(() => {
  resetAdaptiveRateLimiterForTest()
  initializeProtocolAdapters()
})

function fixture(
  protocol: ProviderConnection["protocol"] = "openai-compatible",
): {
  connection: ProviderConnection
  credential: ApiCredential
  admission(
    endpoint: RouteTarget["endpoint"],
    isTranslated?: boolean,
  ): ProviderAdmission
} {
  const credential: ApiCredential = {
    id: "cred-1",
    authMode: "bearer",
    value: "cred-value-1",
    enabled: true,
    priority: 0,
    status: "ready",
    createdAt: Date.now(),
  }
  const connection: ProviderConnection = {
    id: "conn-1",
    name: "conn-1",
    protocol,
    baseUrl: "https://example.test",
    enabled: true,
    priority: 0,
    credentials: [credential],
    createdAt: Date.now(),
  }
  const admission = (
    endpoint: RouteTarget["endpoint"],
    isTranslated?: boolean,
  ): ProviderAdmission => ({
    target: {
      connectionId: "conn-1",
      connectionName: "conn-1",
      protocol,
      credentialId: "cred-1",
      publicModelId: "public-model",
      upstreamModelId: "upstream-model",
      endpoint,
      connectionPriority: 0,
      connectionWeight: 1,
      credentialPriority: 0,
      credentialWeight: 1,
      ...(isTranslated !== undefined ? { isTranslated } : {}),
    },
    connection,
    credential,
    initiator: "user",
  })
  return { connection, credential, admission }
}

describe("dispatch wire selection", () => {
  test("a translated target uses the endpoint the model serves, not the one the client asked for", async () => {
    const adapter = getProtocolAdapter("openai-compatible")!
    const originalChat = adapter.createChatCompletions
    const originalResponses = adapter.createResponses
    const calls: Array<string> = []
    adapter.createChatCompletions = (async () => {
      calls.push("chat")
      return {
        credentialId: "cred-1",
        response: {
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "upstream-model",
          choices: [
            {
              index: 0,
              logprobs: null,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        },
      }
    }) as typeof adapter.createChatCompletions
    adapter.createResponses = (async () => {
      calls.push("responses")
      return { credentialId: "cred-1", response: { id: "r", model: "m" } }
    }) as typeof adapter.createResponses

    try {
      const { admission } = fixture()
      // The client asked for /v1/responses, the model serves chat only.
      await dispatchRequest(
        {
          routeKind: "responses",
          payload: { model: "public-model", input: [] },
        },
        admission("chat", true),
      )
      // The request went to the chat wire, which is the one the model serves.
      expect(calls).toEqual(["chat"])
    } finally {
      adapter.createChatCompletions = originalChat
      adapter.createResponses = originalResponses
    }
  })

  test("a native target still uses the client's own wire", async () => {
    const adapter = getProtocolAdapter("openai-compatible")!
    const originalChat = adapter.createChatCompletions
    const originalResponses = adapter.createResponses
    const calls: Array<string> = []
    adapter.createChatCompletions = (async () => {
      calls.push("chat")
      return {
        credentialId: "cred-1",
        response: {
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "upstream-model",
          choices: [
            {
              index: 0,
              logprobs: null,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        },
      }
    }) as typeof adapter.createChatCompletions
    adapter.createResponses = (async () => {
      calls.push("responses")
      return { credentialId: "cred-1", response: { id: "r", model: "m" } }
    }) as typeof adapter.createResponses

    try {
      const { admission } = fixture()
      await dispatchRequest(
        {
          routeKind: "responses",
          payload: { model: "public-model", input: [] },
        },
        admission("responses"),
      )
      expect(calls).toEqual(["responses"])
    } finally {
      adapter.createChatCompletions = originalChat
      adapter.createResponses = originalResponses
    }
  })

  test("an adapter without the requested wire translates via its fallback wire", async () => {
    const adapter = getProtocolAdapter("openai-compatible")!
    const originalChat = adapter.createChatCompletions
    const targets: Array<{
      endpoint?: string
      isTranslated?: boolean
    }> = []
    adapter.createChatCompletions = (async (params) => {
      targets.push({
        endpoint: params.target.endpoint,
        isTranslated: params.target.isTranslated,
      })
      return {
        credentialId: "cred-1",
        response: {
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "upstream-model",
          choices: [
            {
              index: 0,
              logprobs: null,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        },
      }
    }) as typeof adapter.createChatCompletions

    try {
      const { admission } = fixture()
      // openai-compatible has no createResponses: a responses target on it
      // must translate onto the adapter's chat wire, marked isTranslated.
      await dispatchRequest(
        {
          routeKind: "responses",
          payload: { model: "public-model", input: [] },
        },
        admission("responses"),
      )
      expect(targets).toEqual([{ endpoint: "chat", isTranslated: true }])

      // The live trace entry and the recorded attempt name the wire that
      // ran, not the wire admission selected.
      const trace = createDetachedRequestLog({ endpoint: "responses" })
      let c: Context | undefined
      const app = new Hono().post("/v1/responses", (ctx) => {
        c = ctx
        return ctx.text("ok")
      })
      await app.request("/v1/responses", { method: "POST" })
      if (!c) throw new Error("Missing test request context")
      bindRequestLogContext(c, trace)
      targets.length = 0
      await dispatchRequest(
        {
          routeKind: "responses",
          payload: { model: "public-model", input: [] },
          c,
        },
        admission("responses"),
      )
      expect(targets).toEqual([{ endpoint: "chat", isTranslated: true }])
      expect(trace.entry.endpoint).toBe("chat")
      expect(trace.entry.isTranslated).toBe(true)
      expect(trace.entry.attempts?.[0]?.endpoint).toBe("chat")
    } finally {
      adapter.createChatCompletions = originalChat
    }
  })

  test("a translated target the adapter cannot serve is refused, not silently rerouted", async () => {
    const adapter = getProtocolAdapter("openai-compatible")!
    const originalChat = adapter.createChatCompletions
    let chatCalls = 0
    adapter.createChatCompletions = (async () => {
      chatCalls += 1
      return {
        credentialId: "cred-1",
        response: {
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "upstream-model",
          choices: [
            {
              index: 0,
              logprobs: null,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        },
      }
    }) as typeof adapter.createChatCompletions

    try {
      const { admission } = fixture()
      // Routing deliberately chose messages for this model; openai-compatible
      // only implements chat. Serving it on chat anyway would skip failover
      // to an account that can run messages, so the attempt is refused.
      await expect(
        dispatchRequest(
          {
            routeKind: "responses",
            payload: { model: "public-model", input: [] },
          },
          admission("messages", true),
        ),
      ).rejects.toBeInstanceOf(LocalPayloadUnsupportedError)
      expect(chatCalls).toBe(0)
    } finally {
      adapter.createChatCompletions = originalChat
    }
  })

  test("a compact request refuses fallback-wire translation", async () => {
    const adapter = getProtocolAdapter("openai-compatible")!
    const originalChat = adapter.createChatCompletions
    let chatCalls = 0
    adapter.createChatCompletions = (async () => {
      chatCalls += 1
      return {
        credentialId: "cred-1",
        response: {
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "upstream-model",
          choices: [
            {
              index: 0,
              logprobs: null,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        },
      }
    }) as typeof adapter.createChatCompletions

    try {
      const { admission } = fixture()
      // compact can only run on a native responses wire; translating it onto
      // chat would silently change the contract, so it must be refused.
      await expect(
        dispatchRequest(
          {
            routeKind: "responses",
            payload: { model: "public-model", input: [] },
            executionContext: { compact: true },
          },
          admission("responses"),
        ),
      ).rejects.toBeInstanceOf(LocalPayloadUnsupportedError)
      expect(chatCalls).toBe(0)
    } finally {
      adapter.createChatCompletions = originalChat
    }
  })

  test("a multi-wire adapter dispatches a translated target to the endpoint's own method", async () => {
    const adapter = getProtocolAdapter("omp-pass-native")!
    const originalChat = adapter.createChatCompletions
    const originalMessages = adapter.createMessages
    const originalResponses = adapter.createResponses
    const calls: Array<string> = []
    adapter.createChatCompletions = (async () => {
      calls.push("chat")
      return {
        credentialId: "cred-1",
        response: {
          id: "c",
          object: "chat.completion",
          created: 0,
          model: "upstream-model",
          choices: [
            {
              index: 0,
              logprobs: null,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        },
      }
    }) as typeof adapter.createChatCompletions
    adapter.createMessages = (async () => {
      calls.push("messages")
      return {
        credentialId: "cred-1",
        response: {
          id: "messages-response",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "messages-fallback" }],
          model: "upstream-model",
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      }
    }) as typeof adapter.createMessages
    adapter.createResponses = (async () => {
      calls.push("responses")
      return { credentialId: "cred-1", response: { id: "r", model: "m" } }
    }) as typeof adapter.createResponses

    try {
      const { admission } = fixture("omp-pass-native")
      // The client asked for /v1/responses; the model serves messages only.
      // A multi-wire adapter must take the messages method, not whichever
      // wire happens to be first in its fallback order.
      const result = await dispatchRequest(
        {
          routeKind: "responses",
          payload: { model: "public-model", input: [] },
        },
        admission("messages", true),
      )
      expect(calls).toEqual(["messages"])
      expect(result.response).toBeDefined()
    } finally {
      adapter.createChatCompletions = originalChat
      adapter.createMessages = originalMessages
      adapter.createResponses = originalResponses
    }
  })

  loopbackTest(
    "WS /v1/responses honors a Messages-only model endpoint on a multi-wire connection",
    async () => {
      // omp-pass-native implements chat, messages and responses; the model only
      // serves messages, so the turn must be translated onto /v1/messages —
      // not sent to /v1/chat/completions or /v1/responses.
      setTestAccounts([])
      upsertProviderConnection({
        id: "omp-ws",
        name: "omp-ws",
        baseUrl: "https://omp-ws.invalid/v1",
        protocol: "omp-pass-native",
        enabled: true,
        priority: 0,
        weight: 1,
        createdAt: 1,
        credentials: [
          {
            id: "omp-ws-key",
            authMode: "bearer",
            value: "fake",
            enabled: true,
            status: "ready",
            createdAt: 1,
          },
        ],
        models: [
          {
            publicId: "anthropic/claude-opus-5-5",
            upstreamId: "anthropic/claude-opus-5-5",
            enabled: true,
            endpoints: ["messages"],
          },
        ],
        metadata: { provider: "omp-pass" },
      })
      const originalFetch = globalThis.fetch
      const fetchMock = mock(
        (_url: string, _init?: RequestInit) =>
          new Response(messagesFallbackBody(), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      )
      globalThis.fetch = fetchMock as unknown as typeof fetch
      try {
        using appServer = Bun.serve({
          port: 0,
          fetch: server.fetch,
          websocket: bunWebsocket,
        })
        const { ws, queue } = await openSocket(
          `ws://localhost:${appServer.port}/v1/responses`,
        )
        ws.send(
          JSON.stringify({
            type: "response.create",
            response: {
              model: "anthropic/claude-opus-5-5",
              input: "hi",
              stream: true,
            },
          }),
        )
        const types: Array<string> = []
        for (;;) {
          const message = JSON.parse(await queue.next()) as {
            type: string
            error?: { message?: string }
          }
          types.push(message.type)
          if (message.type === "error") throw new Error(message.error?.message)
          if (message.type === "response.completed") break
        }
        expect(types).toContain("response.output_text.delta")
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const url = new URL(String(fetchMock.mock.calls[0]![0]))
        expect(url.host).toBe("omp-ws.invalid")
        expect(url.pathname).toBe("/v1/messages")
        ws.close()
      } finally {
        removeProviderConnection("omp-ws")
        setTestAccounts([])
        globalThis.fetch = originalFetch
      }
    },
  )
})

const messagesFallbackBody = () =>
  [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "relay-model",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hello" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("")

interface SocketQueue {
  next: (timeoutMs?: number) => Promise<string>
}

async function openSocket(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket
  queue: SocketQueue
}> {
  const ws = new WebSocket(url, { headers })
  const queue = createSocketQueue(ws)

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Timed out waiting for websocket open"))
    }, 2_000)

    ws.addEventListener("open", () => {
      clearTimeout(timeout)
      resolve()
    })

    ws.addEventListener("error", () => {
      clearTimeout(timeout)
      reject(new Error("WebSocket failed to connect"))
    })
  })

  return { ws, queue }
}

function createSocketQueue(ws: WebSocket): SocketQueue {
  const buffered: Array<string> = []
  const waiters: Array<(value: string) => void> = []

  ws.addEventListener(
    "message",
    (event: MessageEvent<string | Blob | ArrayBuffer>) => {
      void toText(event.data).then((text) => {
        const waiter = waiters.shift()
        if (waiter) {
          waiter(text)
          return
        }

        buffered.push(text)
      })
    },
  )

  return {
    next(timeoutMs = 2_000) {
      if (buffered.length > 0) {
        return Promise.resolve(buffered.shift() ?? "")
      }

      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          const index = waiters.indexOf(resolve)
          if (index !== -1) {
            waiters.splice(index, 1)
          }
          reject(new Error("Timed out waiting for websocket message"))
        }, timeoutMs)

        waiters.push((value) => {
          clearTimeout(timeout)
          resolve(value)
        })
      })
    },
  }
}

async function toText(data: string | Blob | ArrayBuffer): Promise<string> {
  if (typeof data === "string") {
    return data
  }

  if (data instanceof Blob) {
    return await data.text()
  }

  return Buffer.from(data).toString("utf8")
}
