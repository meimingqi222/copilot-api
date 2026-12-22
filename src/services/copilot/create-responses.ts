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

import { inferInitiatorFromResponsesPayload } from "~/lib/initiator-header"
import { runRedactedCall } from "~/lib/redaction/context"
import { executeRouteTargetCall } from "~/services/dispatch/shared"
import {
  getProtocolAdapter,
  initializeProtocolAdapters,
} from "~/services/protocols"
import { normalizeResponsesStreamIds } from "~/services/protocols/responses/normalize-stream"
import { isAsyncIterable } from "~/services/protocols/result-shape"
import type { RequestExecutionContext } from "~/services/providers/runtime"

interface CreateResponsesOptions {
  connection: ProviderConnection
  credential: ApiCredential
  /**
   * The route target the admission resolved: upstream model id, the endpoint
   * the model serves, and the translation flag — the same inputs HTTP
   * dispatch uses, so a WebSocket turn picks its wire identically.
   */
  target: RouteTarget
  /**
   * Invoked with the effective target when wire translation resolves the
   * executing wire (including a fallback wire), so the caller can log what
   * actually ran.
   */
  onTargetResolved?: (target: RouteTarget) => void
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
  initializeProtocolAdapters()
  const adapter = getProtocolAdapter(options.target.protocol)
  const ctx: RequestExecutionContext = {
    initiator:
      options.initiatorOverride ?? inferInitiatorFromResponsesPayload(payload),
    forwardedHeaders: options.forwardedHeaders,
    c: options.c,
    // The translated continuation keeps a socket's turns by socket.
    downstreamWebsocket: options.downstreamWebsocket,
    executionSessionId: options.executionSessionId,
    transcriptScopeId: options.transcriptScopeId,
    memoryTraceId: options.memoryTraceId,
    forceUpstreamHttp: options.forceUpstreamHttp || options.compact,
    compact: options.compact,
  }
  const result = await executeRouteTargetCall({
    source: "responses",
    adapter,
    target: options.target,
    connection: options.connection,
    credential: options.credential,
    payload,
    ctx,
    signal: options.signal,
    onTargetResolved: options.onTargetResolved,
  })
  return {
    accountId: options.connection.id,
    response: result.response as
      | ResponsesResponse
      | AsyncIterable<CopilotStreamEventLike>,
  }
}
