/**
 * Croli Native Protocol Adapter：OpenAI Chat Completions，每个请求带设备签名。
 *
 * 凭证值是 Clerk 的 access JWT，只用于 `relay/search` 换聊天 Key（csk）；
 * 聊天与模型列表用 csk + 设备签名（见 `~/services/croli/client`）。csk 只在
 * 内存里缓存，上游 401/403 时换一次 Key 重签重发。
 *
 * 部分渠道对 `stream: false` 也回 SSE，所以上游一律流式，客户端要非流式时
 * 本地聚合。
 */

import type {
  ApiCredential,
  ModelMapping,
  ProviderConnection,
} from "~/lib/provider-connections"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import { performanceFetch as fetch } from "~/lib/upstream-performance"
import {
  croliSignedHeaders,
  fetchCroliModels,
  loadCroliDevice,
  searchCroliRoute,
  type CroliDevice,
  type CroliRoute,
} from "~/services/croli/client"
import type {
  ChatCompletionResponse,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"

import { createOpenAICompatibleChatCompletion } from "./openai-compatible-chat"
import { connectionFetchInit } from "./shared"
import { aggregateSseToResponse } from "./sse-aggregate"
import type { ProtocolAdapter } from "./types"

const ROUTE_TTL_MS = 10 * 60 * 1000
const routes = new Map<string, { route: CroliRoute; until: number }>()

function device(credential: ApiCredential): CroliDevice {
  const pem = credential.context?.croliDeviceKey
  if (typeof pem !== "string" || !pem) {
    throw new Error("Croli sign-in has no device key; sign in again.")
  }
  return loadCroliDevice(pem)
}

async function route(
  connection: ProviderConnection,
  credential: ApiCredential,
  options: { force?: boolean; signal?: AbortSignal },
): Promise<CroliRoute> {
  const cached = routes.get(connection.id)
  if (!options.force && cached && cached.until > Date.now()) return cached.route
  const fresh = await searchCroliRoute(credential.value, {
    proxyUrl: getConnectionProxyUrl(connection),
    signal: options.signal,
  })
  routes.set(connection.id, { route: fresh, until: Date.now() + ROUTE_TTL_MS })
  return fresh
}

/** Forget cached chat keys (tests, or after a re-login). */
export function clearCroliRoutes(connectionId?: string): void {
  if (connectionId) routes.delete(connectionId)
  else routes.clear()
}

export const croliNativeAdapter: ProtocolAdapter = {
  protocol: "croli-native",

  async discoverModels({ connection, credential, signal }) {
    const current = await route(connection, credential, { signal })
    const response = await fetchCroliModels(current, device(credential), {
      proxyUrl: getConnectionProxyUrl(connection),
      signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      return []
    }
    const body = (await response.json()) as { data?: Array<{ id?: unknown }> }
    return (body.data ?? []).flatMap((model): Array<ModelMapping> => {
      const id = typeof model.id === "string" ? model.id.trim() : ""
      return id ?
          [
            {
              publicId: id,
              upstreamId: id,
              endpoints: ["chat"],
              enabled: true,
              pickerEnabled: true,
            },
          ]
        : []
    })
  },

  async createChatCompletions(params) {
    const { connection, credential, payload, signal, target } = params
    const signer = device(credential)
    let current = await route(connection, credential, { signal })
    const send = async (_url: string, init: RequestInit) => {
      const body = typeof init.body === "string" ? init.body : ""
      const attempt = () => {
        const url = `${current.baseUrl}/chat/completions`
        return fetch(
          url,
          connectionFetchInit(connection, {
            ...init,
            headers: croliSignedHeaders({
              device: signer,
              apiKey: current.apiKey,
              method: "POST",
              url,
              body,
            }),
          }),
        )
      }
      const response = await attempt()
      if (response.status !== 401 && response.status !== 403) return response
      // The cached chat key may have been rotated; fetch it again once.
      await response.body?.cancel()
      current = await route(connection, credential, { force: true, signal })
      return attempt()
    }
    const result = await createOpenAICompatibleChatCompletion(
      {
        ...params,
        payload: {
          ...payload,
          stream: true,
          // Usage only arrives on a stream that asks for it.
          ...(payload.stream ?
            {}
          : { stream_options: { include_usage: true } }),
        },
      },
      {
        providerLabel: "croli-native",
        parseNonStream: (raw) => raw as unknown as ChatCompletionResponse,
        send,
      },
    )
    if (payload.stream) return result
    return {
      credentialId: result.credentialId,
      response: await aggregateSseToResponse(
        result.response as AsyncIterable<CopilotStreamEvent>,
        target.upstreamModelId,
      ),
    }
  },
}
