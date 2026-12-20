import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import type { ProviderAdmission } from "~/lib/request-admission"

import { resetAdaptiveRateLimiterForTest } from "~/lib/rate-limit"
import { dispatchRequest } from "~/services/dispatch/shared"
import {
  getProtocolAdapter,
  initializeProtocolAdapters,
} from "~/services/protocols"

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

function fixture(): {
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
    protocol: "openai-compatible",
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
      protocol: "openai-compatible",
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
})
