/**
 * Fireworks Nexus Native Protocol Adapter。
 *
 * Nexus 的 Chat、Responses 与 Anthropic Messages 共用
 * `https://api.fireworks.ai/inference/v1`（`joinUrl` 对 `/messages` 等路径
 * 不再重复注入 `/v1`），鉴权 `Authorization: Bearer fw_…`。不重新实现 wire：
 * 改写 baseUrl 与鉴权后委托给既有 compatible adapter。
 */

import type {
  ApiCredential,
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import { FIREWORKS_NEXUS_BASE } from "~/services/fireworks-nexus/client"
import { anthropicCompatibleAdapter } from "./anthropic-compatible"
import { openAICompatibleAdapter } from "./openai-compatible"
import { openAIResponsesCompatibleAdapter } from "./openai-responses"
import { createRewrittenAdapter } from "./rewritten-adapter"

/** A saved base (e.g. us.api.fireworks.ai for US residency) wins. */
function fireworksNexusBaseUrl(connection: ProviderConnection): string {
  return connection.baseUrl.trim() || FIREWORKS_NEXUS_BASE
}

function withFireworksNexus(
  connection: ProviderConnection,
  credential: ApiCredential,
): { connection: ProviderConnection; credential: ApiCredential } {
  return {
    connection: { ...connection, baseUrl: fireworksNexusBaseUrl(connection) },
    credential: { ...credential, authMode: "bearer" },
  }
}

/** Nexus has no model list (Pro/Team refuse every model but `auto`). */
export function fireworksNexusModels(): Array<ModelMapping> {
  return [
    {
      publicId: "auto",
      upstreamId: "auto",
      name: "Nexus Auto",
      vendor: "fireworks-nexus",
      endpoints: ["chat", "responses", "messages"],
      enabled: true,
      pickerEnabled: true,
      metadata: {
        contextWindow: 1_048_575,
        maxOutputTokens: 131_072,
        inputModalities: ["text", "image"],
        supportsVision: true,
      },
    },
  ]
}

export const fireworksNexusNativeAdapter = createRewrittenAdapter({
  protocol: "fireworks-nexus-native",

  rewrite: (_wire, { connection, credential }) =>
    withFireworksNexus(connection, credential),

  wires: ["chat", "responses", "messages"],
  adapters: () => ({
    chat: openAICompatibleAdapter,
    responses: openAIResponsesCompatibleAdapter,
    messages: anthropicCompatibleAdapter,
  }),

  discoverModels: () => Promise.resolve(fireworksNexusModels()),
})
