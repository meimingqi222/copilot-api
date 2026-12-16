import type { Context } from "hono"

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"

import {
  canonicalModelId,
  parseModelReference,
} from "~/lib/route-target/model-reference"
import {
  inferInitiatorFromChatMessages,
  inferInitiatorFromResponsesPayload,
} from "~/lib/initiator-header"
import {
  accountManagedModelPrefix,
  isAccountManagedConnection,
} from "~/lib/provider-connections"
import { runRedactedCall } from "~/lib/redaction/context"
import { connectionModelSupportsEndpoint } from "~/lib/route-target/model-support"
import { hasVisionInput } from "~/services/copilot/create-responses-once"
import {
  getProtocolAdapter,
  initializeProtocolAdapters,
} from "~/services/protocols"
import { createResponsesViaChat } from "~/services/protocols/responses-via-chat"
import { normalizeResponsesStreamIds } from "~/services/protocols/responses/normalize-stream"
import { isAsyncIterable } from "~/services/protocols/result-shape"
import { createTranslatedCall } from "~/services/protocols/wire-pairs"
import type { RequestExecutionContext } from "~/services/providers/runtime"
import { buildDirectAdapterTarget } from "~/services/providers/adapter-target"

interface CreateResponsesOptions {
  connection: ProviderConnection
  credential: ApiCredential
  /**
   * The model id the route target resolved. An endpoint connection maps its
   * public ids itself, so it needs this rather than a provider prefix.
   */
  upstreamModelId?: string
  signal?: AbortSignal
  initiatorOverride?: "agent" | "user"
  forwardedHeaders?: Record<string, string | undefined>
  c?: Context
  /** Client used Responses WebSocket transport. */
  downstreamWebsocket?: boolean
  /** Sticky key for upstream WS connection reuse. */
  executionSessionId?: string
  /** Isolation scope for reconnectable in-memory Responses transcripts. */
  transcriptScopeId?: string
  /** Correlates memory diagnostics for one Responses WebSocket turn. */
  memoryTraceId?: string
  /**
   * Force upstream HTTP POST (skip the WS path) for this call. Used by the WS
   * handler's same-account recovery after a lazy connection failure.
   */
  forceUpstreamHttp?: boolean
  /**
   * V2 内联压缩 turn（`compaction_trigger` 随普通 /responses 进来，含 WS
   * 路径）：adapter 侧走 compact 分支（跳上游 WS、不注入 replay、不记
   * transcript、不链 previous_response_id），上游一律 HTTP。
   */
  compact?: boolean
}

/**
 * The route target has already resolved the upstream model id (model mapping,
 * public aliases, provider prefix), so prefer it for every connection. Prefix
 * parsing stays as a fallback for callers that do not pass a target.
 */
function nativeModelIdFor(model: string, options: CreateResponsesOptions) {
  if (options.upstreamModelId) return options.upstreamModelId
  const { connection } = options
  return parseModelReference(
    model,
    isAccountManagedConnection(connection) ?
      accountManagedModelPrefix(connection)
    : connection.modelPrefix,
  ).nativeModelId
}

export function createResponses(
  payload: ResponsesPayload,
  options: CreateResponsesOptions,
): ReturnType<typeof createPreparedResponses> {
  return runRedactedCall(payload, options.c, async (prepared) => {
    const result = await createPreparedResponses(prepared, options)
    return {
      ...result,
      // Every Responses stream leaving the proxy carries stable item ids and
      // part indexes, whichever adapter or translation produced it.
      response:
        isAsyncIterable<CopilotStreamEventLike>(result.response) ?
          normalizeResponsesStreamIds(result.response)
        : result.response,
    }
  })
}

const createPreparedResponses = async (
  payload: ResponsesPayload,
  options: CreateResponsesOptions,
): Promise<{
  accountId: string
  response: ResponsesResponse | AsyncIterable<CopilotStreamEventLike>
}> => {
  const routedPayload = {
    ...payload,
    model: canonicalModelId(payload.model),
  }
  const { connection, credential } = options
  const nativeModelId = nativeModelIdFor(routedPayload.model, options)
  // HTTP dispatch hands adapters the route target's upstream model id; the
  // WebSocket path must do the same or a publicId → upstreamId model mapping
  // is ignored by adapters that read the payload's model.
  const upstreamPayload = { ...routedPayload, model: nativeModelId }

  initializeProtocolAdapters()
  const adapter = getProtocolAdapter(connection.protocol)

  // 该模型在这个 connection 上不支持 responses 端点时，走共享的
  // Responses→Chat 翻译路径（IR codec），而不是 adapter 私有翻译器。
  // A model may declare `responses` on a protocol whose adapter has no
  // Responses method (an endpoint connection switched to openai-compatible
  // keeps the declaration); translate through Chat then too.
  if (
    !adapter?.createResponses
    || !connectionModelSupportsEndpoint(
      routedPayload.model,
      connection,
      "responses",
    )
  ) {
    const createChat = adapter?.createChatCompletions?.bind(adapter)
    if (!createChat)
      return createResponsesViaOtherWire(upstreamPayload, options)

    const target = buildDirectAdapterTarget({
      connection,
      credential,
      payloadModel: routedPayload.model,
      nativeModelId,
      endpoint: "chat",
    })

    const result = await createResponsesViaChat({
      target,
      connection,
      credential,
      payload: upstreamPayload,
      signal: options.signal,
      ctx: {
        initiator:
          options.initiatorOverride
          ?? inferInitiatorFromResponsesPayload(routedPayload),
        forwardedHeaders: options.forwardedHeaders,
        c: options.c,
        // The translated continuation keeps a socket's turns by socket.
        downstreamWebsocket: options.downstreamWebsocket,
        executionSessionId: options.executionSessionId,
        transcriptScopeId: options.transcriptScopeId,
        memoryTraceId: options.memoryTraceId,
      },
      executor: ({ payload: chatPayload }) =>
        createChat({
          target,
          connection,
          credential,
          payload: chatPayload,
          signal: options.signal,
          ctx: {
            initiator:
              options.initiatorOverride
              ?? inferInitiatorFromChatMessages(chatPayload.messages),
            enableVision: chatPayload.messages.some(
              (message) =>
                typeof message.content !== "string"
                && message.content?.some(
                  (content) => content.type === "image_url",
                ),
            ),
            forwardedHeaders: options.forwardedHeaders,
            c: options.c,
            memoryTraceId: options.memoryTraceId,
          },
        }),
    })

    return { accountId: connection.id, response: result.response }
  }

  const enableVision = hasVisionInput(routedPayload)
  const initiator =
    options.initiatorOverride
    ?? inferInitiatorFromResponsesPayload(routedPayload)

  if (!adapter?.createResponses) {
    throw new Error(
      `Protocol "${connection.protocol}" does not support responses`,
    )
  }

  const target = buildDirectAdapterTarget({
    connection,
    credential,
    payloadModel: routedPayload.model,
    nativeModelId,
    endpoint: "responses",
  })

  const result = await adapter.createResponses({
    target,
    connection,
    credential,
    payload: upstreamPayload,
    signal: options.signal,
    ctx: {
      initiator,
      enableVision,
      forwardedHeaders: options.forwardedHeaders,
      c: options.c,
      downstreamWebsocket: options.downstreamWebsocket,
      executionSessionId: options.executionSessionId,
      transcriptScopeId: options.transcriptScopeId,
      memoryTraceId: options.memoryTraceId,
      forceUpstreamHttp: options.forceUpstreamHttp || options.compact,
      compact: options.compact,
    },
  })

  return {
    accountId: connection.id,
    response: result.response,
  }
}

/**
 * A Messages- or Gemini-only upstream (a WebSocket turn rotated there from
 * another protocol) is served through the shared IR translation.
 */
async function createResponsesViaOtherWire(
  payload: ResponsesPayload,
  options: CreateResponsesOptions,
): Promise<{
  accountId: string
  response: ResponsesResponse | AsyncIterable<CopilotStreamEventLike>
}> {
  const { connection, credential } = options
  const adapter = getProtocolAdapter(connection.protocol)
  const via =
    adapter?.createMessages ? ("messages" as const)
    : adapter?.createGeminiGenerateContent ? ("gemini" as const)
    : undefined
  if (!adapter || !via) {
    throw new Error(
      `Protocol "${connection.protocol}" does not support responses`,
    )
  }
  const execute = (
    via === "messages" ?
      adapter.createMessages!
    : adapter.createGeminiGenerateContent!).bind(adapter) as (params: {
    target: RouteTarget
    connection: ProviderConnection
    credential: ApiCredential
    payload: unknown
    signal?: AbortSignal
    ctx?: RequestExecutionContext
  }) => Promise<{ credentialId: string; response: unknown }>
  const target = buildDirectAdapterTarget({
    connection,
    credential,
    payloadModel: payload.model,
    nativeModelId: nativeModelIdFor(payload.model, options),
    endpoint: via,
  })
  const ctx: RequestExecutionContext = {
    initiator:
      options.initiatorOverride ?? inferInitiatorFromResponsesPayload(payload),
    forwardedHeaders: options.forwardedHeaders,
    c: options.c,
    downstreamWebsocket: options.downstreamWebsocket,
    executionSessionId: options.executionSessionId,
    transcriptScopeId: options.transcriptScopeId,
    memoryTraceId: options.memoryTraceId,
  }
  const result = await createTranslatedCall({
    source: "responses",
    target: via,
    targetPayload: payload,
    connection,
    credential,
    routeTarget: target,
    signal: options.signal,
    ctx,
    executor: (params) => execute({ ...params, ctx: params.ctx ?? ctx }),
  })
  return {
    accountId: connection.id,
    response: result.response as
      | ResponsesResponse
      | AsyncIterable<CopilotStreamEventLike>,
  }
}
