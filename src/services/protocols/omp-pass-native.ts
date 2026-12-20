/**
 * OMP Pass (Stencil Cloud) 的原生协议适配器。
 *
 * Cloud 的模型按族分协议（omp 的 `api-routes` 规则）：
 *
 * | 模型前缀 | 协议 | 路径 |
 * | --- | --- | --- |
 * | `openai/…` | OpenAI Responses | `/v1/responses` |
 * | `anthropic/…` | Anthropic Messages | `/v1/messages` |
 * | 其他（`google/…`、`deepseek/…`） | Chat Completions | `/v1/chat/completions` |
 *
 * 一个连接同时挂三个模型族，所以**协议由模型决定，不是由连接决定**。
 * 路由层按 `model.endpoints` 选端点，这里按上游 id 再选一次路径：模型 id
 * 带前缀，路由到 Messages 端点的模型如果仍按 Chat 打，上游会拒。
 *
 * 鉴权与指纹跟 omp 一致：Bearer、`X-Stencil-Client: omp/<版本> (<os>-<arch>)`、
 * 会话头 `X-Session-ID`（Messages 上另带 `X-Claude-Code-Session-Id`）。
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import type { ModelMapping } from "~/lib/provider-connections"

import {
  performanceFetch as fetch,
  readUpstreamJson,
  serializeUpstreamBody,
} from "~/lib/upstream-performance"
import {
  ompPassClientIdentity,
  OMP_PASS_API_BASE_URL,
} from "~/services/oauth/omp-pass"
import {
  buildBaseHeaders,
  connectionFetchInit,
  detectAnthropicStreamError,
  detectOpenAIStreamError,
  detectResponsesStreamError,
  handleUpstreamFailure,
  joinUrl,
  safeSseStream,
  setHeader,
} from "~/services/protocols/shared"

import type {
  AdapterChatResult,
  AdapterMessagesResult,
  AdapterParams,
  AdapterResponsesResult,
  ProtocolAdapter,
} from "./types"
import type { AnthropicMessagesPayload } from "./anthropic/types"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "./chat/types"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "./responses/types"

/** Cloud 的一次会话标识。用请求里的会话头，缺了就自己造一个。 */
function sessionIdOf(
  connection: ProviderConnection,
  headers: Record<string, string>,
): string {
  for (const name of [
    "x-session-id",
    "x-claude-code-session-id",
    "x-opencode-session",
    "session_id",
    "session-id",
    "x-conversation-id",
  ]) {
    const value = headers[name] ?? headers[name.toLowerCase()]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return `omp-${connection.id}`
}

/**
 * Cloud 的请求头。
 *
 * `X-Stencil-Client` 是协议的一部分，不进连接的 headers：用户改了它就会
 * 被上游按「另一个客户端」处理，拿到的模型集合和额度都不一样。
 */
function ompPassHeaders(
  connection: ProviderConnection,
  credential: { value?: string; authMode?: string },
  wire: "chat" | "messages" | "responses",
  extra?: Record<string, string>,
): Record<string, string> {
  const headers = buildBaseHeaders(
    connection,
    credential as Parameters<typeof buildBaseHeaders>[1],
  )
  setHeader(headers, "Authorization", `Bearer ${credential.value ?? ""}`)
  setHeader(headers, "X-Stencil-Client", ompPassClientIdentity())
  const session = sessionIdOf(connection, headers)
  setHeader(headers, "X-Session-ID", session)
  if (wire === "messages")
    setHeader(headers, "X-Claude-Code-Session-Id", session)
  for (const [name, value] of Object.entries(extra ?? {}))
    setHeader(headers, name, value)
  return headers
}

function ompPassUrl(connection: ProviderConnection, path: string): string {
  const base = connection.baseUrl.trim() || OMP_PASS_API_BASE_URL
  return joinUrl(base, path)
}

/**
 * 模型 id 属于哪个协议。
 *
 * omp 的规则是大小写敏感的前缀：`openai/` → Responses，`anthropic/` →
 * Messages，其余 → Chat Completions。
 */
export function ompPassWireOf(
  modelId: string,
): "chat" | "messages" | "responses" {
  if (modelId.startsWith("openai/")) return "responses"
  if (modelId.startsWith("anthropic/")) return "messages"
  return "chat"
}

/** 这个模型支持哪些端点（客户端可以走哪几条线到它）。 */
export function ompPassEndpointsOf(
  modelId: string,
): Array<"chat" | "messages" | "responses"> {
  return [ompPassWireOf(modelId)]
}

/**
 * Cloud ��� 403 `grant_client_restricted`。
 *
 * 这个回答说的是「这个模型不给你用」（Stencil 只把它发给别的客户端或别的
 * 登录），不是账号出问题。所以它被改写成模型不可用：让路由换模型或换账号，
 * 而不是给整个账号记冷却。
 */
const GRANT_CLIENT_RESTRICTED =
  "This model is not available for this sign-in (grant_client_restricted). "
  + "Pick another model, or sign in to OMP Pass with the browser."

async function rewriteRestricted(response: Response): Promise<Response> {
  const raw = await response.text()
  if (!raw.includes("grant_client_restricted")) {
    return new Response(raw, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
  const headers = new Headers(response.headers)
  headers.set("Content-Type", "application/json")
  return new Response(
    JSON.stringify({
      error: {
        type: "model_not_available",
        code: "grant_client_restricted",
        message: GRANT_CLIENT_RESTRICTED,
      },
    }),
    { status: 403, statusText: response.statusText, headers },
  )
}

/** 上游失败：403 先改写，再按常规失败处理。 */
async function failUpstream(
  response: Response,
  credential: Parameters<typeof handleUpstreamFailure>[1],
  message: string,
): Promise<never> {
  if (response.status === 403) {
    const rewritten = await rewriteRestricted(response)
    return handleUpstreamFailure(
      rewritten,
      credential,
      message,
      "omp-pass-native",
    )
  }
  return handleUpstreamFailure(response, credential, message, "omp-pass-native")
}

interface CloudModelEntry {
  id?: string
  name?: string
  available?: boolean
  contextWindow?: number
  capabilities?: Array<string>
  listPrice?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
  /**
   * Which pool the row belongs to: `free` (any account) or `included` (the
   * paid pass). Cloud reports the pool per row, and an account without a
   * pass only gets the free slice of the roster.
   */
  poolTier?: string
}

/**
 * A model the upstream serves without a paid pass.
 *
 * Cloud marks these rows `poolTier: "free"`; a paid row is `included`. The
 * roster itself is already account-specific, so this only tells the UI and
 * the picker which slice a model came from.
 */
function ompPassIsFreePool(entry: CloudModelEntry): boolean {
  return entry.poolTier === "free"
}

/**
 * 目录里的模型 → 连接模型映射。
 *
 * Cloud 自己的 `capabilities` 决定这个模型能走哪条线；没有 `streaming` 的
 * 模型（如 Spotlight 的排序模型）不发。
 *
 * `poolTier` 记进 metadata：免费池的模型对任何账号可用，`included` 的
 * 只对买了 pass 的账号可用。上游的清单本身就按账号给，所以这里不做过滤
 * —— 过滤会把上游已经算好的结果改掉。
 */
export function ompPassModelMappings(
  entries: Array<CloudModelEntry>,
): Array<ModelMapping> {
  const mappings: Array<ModelMapping> = []
  for (const entry of entries) {
    const id = typeof entry.id === "string" ? entry.id.trim() : ""
    if (!id) continue
    if (entry.available === false) continue
    const capabilities =
      Array.isArray(entry.capabilities) ? entry.capabilities : []
    if (!capabilities.includes("streaming")) continue
    const context =
      typeof entry.contextWindow === "number" && entry.contextWindow > 0 ?
        entry.contextWindow
      : undefined
    const free = ompPassIsFreePool(entry)
    mappings.push({
      publicId: id,
      upstreamId: id,
      endpoints: ompPassEndpointsOf(id),
      enabled: true,
      pickerEnabled: true,
      ...(entry.name ? { name: entry.name } : {}),
      metadata: {
        ...(context !== undefined ? { contextWindow: context } : {}),
        // 免费池 vs 付费 pass：上游清单按账号给，这两个值告诉页面这个
        // 模型属于哪一池。没有 poolTier 的行不是免费行。
        poolTier: free ? "free" : "included",
      },
    })
  }
  return mappings
}

export const ompPassNativeAdapter: ProtocolAdapter = {
  protocol: "omp-pass-native",

  async discoverModels({ connection, credential, signal }) {
    const response = await fetch(
      ompPassUrl(connection, "/models"),
      connectionFetchInit(connection, {
        headers: ompPassHeaders(connection, credential, "chat", {
          Accept: "application/json",
        }),
        signal,
      }),
    )
    if (!response.ok) {
      await failUpstream(
        response,
        credential,
        "Failed to discover OMP Pass models",
      )
    }
    const body = (await response.json()) as { data?: CloudModelEntry[] }
    if (!Array.isArray(body.data)) return []
    return ompPassModelMappings(body.data)
  },

  async createChatCompletions(
    params: AdapterParams<ChatCompletionsPayload>,
  ): Promise<AdapterChatResult> {
    const { target, connection, credential, payload, signal } = params
    const upstreamPayload = {
      ...(payload as unknown as Record<string, unknown>),
      model: target.upstreamModelId,
    }
    const response = await fetch(
      ompPassUrl(connection, "/chat/completions"),
      connectionFetchInit(connection, {
        method: "POST",
        headers: ompPassHeaders(connection, credential, "chat", {
          Accept: payload.stream ? "text/event-stream" : "application/json",
        }),
        body: serializeUpstreamBody(upstreamPayload),
        signal,
      }),
    )
    if (!response.ok) {
      await failUpstream(
        response,
        credential,
        "Failed to create OMP Pass chat completions",
      )
    }
    if (!payload.stream) {
      const raw = (await readUpstreamJson(response)) as Record<string, unknown>
      return {
        credentialId: credential.id,
        response: raw as unknown as ChatCompletionResponse,
      }
    }
    const stream = await safeSseStream(response, detectOpenAIStreamError)
    return {
      credentialId: credential.id,
      response: stream as unknown as AsyncIterable<CopilotStreamEvent>,
    }
  },

  async createMessages(
    params: AdapterParams<AnthropicMessagesPayload>,
  ): Promise<AdapterMessagesResult> {
    const { target, connection, credential, payload, signal } = params
    const upstreamPayload = {
      ...(payload as unknown as Record<string, unknown>),
      model: target.upstreamModelId,
    }
    const response = await fetch(
      ompPassUrl(connection, "/messages"),
      connectionFetchInit(connection, {
        method: "POST",
        headers: ompPassHeaders(connection, credential, "messages", {
          Accept: payload.stream ? "text/event-stream" : "application/json",
        }),
        body: serializeUpstreamBody(upstreamPayload),
        signal,
      }),
    )
    if (!response.ok) {
      await failUpstream(
        response,
        credential,
        "Failed to create OMP Pass messages",
      )
    }
    if (!payload.stream) {
      return {
        credentialId: credential.id,
        response: (await response.json()) as Record<string, unknown>,
      }
    }
    const stream = await safeSseStream(response, (event) =>
      detectAnthropicStreamError(event as { data?: string }),
    )
    return {
      credentialId: credential.id,
      response: stream as unknown as AsyncIterable<unknown>,
    }
  },

  async createResponses(
    params: AdapterParams<ResponsesPayload>,
  ): Promise<AdapterResponsesResult> {
    const { target, connection, credential, payload, signal } = params
    const upstreamPayload = {
      ...(payload as unknown as Record<string, unknown>),
      model: target.upstreamModelId,
    }
    const response = await fetch(
      ompPassUrl(connection, "/responses"),
      connectionFetchInit(connection, {
        method: "POST",
        headers: ompPassHeaders(connection, credential, "responses", {
          Accept: payload.stream ? "text/event-stream" : "application/json",
        }),
        body: serializeUpstreamBody(upstreamPayload),
        signal,
      }),
    )
    if (!response.ok) {
      await failUpstream(
        response,
        credential,
        "Failed to create OMP Pass responses",
      )
    }
    if (!payload.stream) {
      const raw = (await readUpstreamJson(response)) as ResponsesResponse
      return {
        credentialId: credential.id,
        response: raw,
      }
    }
    const stream = await safeSseStream(response, detectResponsesStreamError)
    return {
      credentialId: credential.id,
      response: stream as unknown as AsyncIterable<CopilotStreamEventLike>,
    }
  },
}
