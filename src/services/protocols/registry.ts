/**
 * Protocol Adapter 注册表(Wire Adapters)。
 *
 * 本注册表注册的是 **wire adapters**(协议适配层),按 ProviderProtocol 注册,
 * connection 根据自身 protocol 字段查找。既有通用 `*-compatible`
 * (openai / openai-responses / anthropic / gemini),也有各家 `*-native`
 * (copilot / claude / codex / xai / kimi / antigravity / windsurf / codebuff /
 * mimo / minimax / codebuddy / lobsterai / qoder / factory / zcode /
 * commandcode / zed / dimagent / gemini-native 等)。
 * 具体清单以 `services/protocols/index.ts` 的注册调用为准。
 *
 * 与 services/providers/registry.ts 的区别:
 * - 本注册表 → wire adapters(协议适配:请求/响应格式转换)
 * - providers/registry → runtimes(生命周期管理:token/quota/model 刷新)
 * 两者是正交维度,不合并。
 */

import type { ProviderProtocol } from "~/lib/provider-connections"
import { withStreamDiagnosticAttempt } from "~/lib/stream-diagnostics"
import {
  bindRedactionStream,
  maskUpstream,
  withRedactionIssuer,
  withRedactionUpstream,
} from "~/lib/redaction/context"

import type { ProtocolAdapter } from "./types"
import type { CopilotStreamEventLike } from "./responses/types"
import { normalizeResponsesStreamIds } from "./responses/normalize-stream"
import { collectResponsesFromEventStream } from "~/services/responses/sse-collector"
import { isAsyncIterable } from "./result-shape"

const registry = new Map<ProviderProtocol, ProtocolAdapter>()

export function registerProtocolAdapter(adapter: ProtocolAdapter): void {
  if (registry.has(adapter.protocol)) {
    throw new Error(`Protocol adapter already registered: ${adapter.protocol}`)
  }
  Object.assign(adapter, {
    createChatCompletions:
      adapter.createChatCompletions
      && protect(adapter.createChatCompletions.bind(adapter)),
    createMessages:
      adapter.createMessages && protect(adapter.createMessages.bind(adapter)),
    createResponses:
      adapter.createResponses
      && responsesBoundary(adapter.createResponses.bind(adapter)),
    createGeminiGenerateContent:
      adapter.createGeminiGenerateContent
      && protect(adapter.createGeminiGenerateContent.bind(adapter)),
    createEmbeddings:
      adapter.createEmbeddings
      && protect(adapter.createEmbeddings.bind(adapter)),
  })
  registry.set(adapter.protocol, adapter)
}

type CreateResponses = NonNullable<ProtocolAdapter["createResponses"]>

// Normalize before diagnostics and redaction bind their context iterables.
// The transport recorder still sees raw frames. Collect outside the bindings
// so unary SSE is observed and cancelled exactly like a streaming response.
function responsesBoundary(create: CreateResponses): CreateResponses {
  const protectedCreate = protect(
    async (params: Parameters<CreateResponses>[0]) => {
      const result = await create(params)
      if (!isAsyncIterable<CopilotStreamEventLike>(result.response))
        return result
      return {
        ...result,
        response: normalizeResponsesStreamIds(result.response),
      }
    },
  )
  return async (params) => {
    const result = await protectedCreate(params)
    if (
      params.payload.stream
      || !isAsyncIterable<CopilotStreamEventLike>(result.response)
    )
      return result
    return {
      ...result,
      response: await collectResponsesFromEventStream(
        result.response,
        params.target.upstreamModelId,
      ),
    }
  }
}

function protect<
  P extends {
    payload: unknown
    connection: { id: string; name: string; protocol: string }
    target: { upstreamModelId: string }
  },
  R extends { response: unknown },
>(call: (params: P) => Promise<R>): (params: P) => Promise<R> {
  return (params) => {
    const model =
      (
        params.payload
        && typeof params.payload === "object"
        && "model" in params.payload
      ) ?
        params.payload.model
      : params.target.upstreamModelId
    return withStreamDiagnosticAttempt(params, () =>
      withRedactionIssuer(params.connection.id, () => {
        const payload = maskUpstream(params.payload)
        return withRedactionUpstream(
          {
            id: params.connection.id,
            name: params.connection.name,
            protocol: params.connection.protocol,
            model: typeof model === "string" ? model : "",
          },
          payload,
          async () => {
            const result = await call({
              ...params,
              payload,
            })
            const response = result.response
            return (
                response
                  && typeof response === "object"
                  && Symbol.asyncIterator in response
              ) ?
                {
                  ...result,
                  response: bindRedactionStream(
                    response as AsyncIterable<unknown>,
                  ),
                }
              : result
          },
        )
      }),
    )
  }
}

export function getProtocolAdapter(
  protocol: ProviderProtocol,
): ProtocolAdapter | undefined {
  return registry.get(protocol)
}
