/**
 * OpenKodo Native Protocol Adapter。
 *
 * OpenKodo 的 Chat、Responses 与 Anthropic Messages 共用 `{base}/v1`，
 * 鉴权 `Authorization: Bearer ok_live_…`。不重新实现 wire：改写 baseUrl
 * 与鉴权后委托给既有 compatible adapter。
 */

import {
  getConnectionProxyUrl,
  type ApiCredential,
  type ProviderConnection,
} from "~/lib/provider-connections"
import {
  discoverOpenKodoModels,
  OPENKODO_BASE,
} from "~/services/openkodo/client"

import { anthropicCompatibleAdapter } from "./anthropic-compatible"
import { openAICompatibleAdapter } from "./openai-compatible"
import { openAIResponsesCompatibleAdapter } from "./openai-responses"
import { createRewrittenAdapter } from "./rewritten-adapter"

/** A saved base (such as api.openkodo.ai) wins over the official default. */
function openKodoBaseUrl(connection: ProviderConnection): string {
  return connection.baseUrl.trim() || OPENKODO_BASE
}

function withOpenKodo(
  connection: ProviderConnection,
  credential: ApiCredential,
): { connection: ProviderConnection; credential: ApiCredential } {
  return {
    connection: { ...connection, baseUrl: openKodoBaseUrl(connection) },
    credential: { ...credential, authMode: "bearer" },
  }
}

export const openkodoNativeAdapter = createRewrittenAdapter({
  protocol: "openkodo-native",

  rewrite: (_wire, { connection, credential }) =>
    withOpenKodo(connection, credential),

  wires: ["chat", "responses", "messages"],
  adapters: () => ({
    chat: openAICompatibleAdapter,
    responses: openAIResponsesCompatibleAdapter,
    messages: anthropicCompatibleAdapter,
  }),

  discoverModels: ({ connection, credential, signal }) =>
    discoverOpenKodoModels(credential.value, openKodoBaseUrl(connection), {
      proxyUrl: getConnectionProxyUrl(connection),
      signal,
    }),
})
