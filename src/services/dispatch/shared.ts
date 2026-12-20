/**
 * Shared dispatch logic for chat-completions, messages, responses, and gemini routes.
 */

import type { Context } from "hono"

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import type { RequestAdmission } from "~/lib/request-admission"
import type { IRWire } from "~/services/ir/types"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import type { ResponsesPayload } from "~/services/protocols/responses/types"
import type {
  AdapterChatResult,
  AdapterGeminiResult,
  AdapterMessagesResult,
  AdapterResponsesResult,
  AnthropicMessagesPayload,
} from "~/services/protocols"
import type { GeminiGenerateContentRequest } from "~/services/protocols/gemini"
import type { RequestExecutionContext } from "~/services/providers/runtime"

import { LocalPayloadUnsupportedError } from "~/lib/error"
import { beginStreamDiagnostics } from "~/lib/stream-diagnostics"
import { runRedactedCall } from "~/lib/redaction/context"
import { connectionProvider } from "~/lib/provider-connections"
import {
  clearUsagePricingRounds,
  createUsagePricingRecorder,
} from "~/lib/usage-pricing-rounds"
import {
  observeUpstreamResponseModel,
  observeUpstreamResponseModelFromSseData,
  patchRequestLog,
} from "~/lib/request-log"
import { FALLBACK_ENDPOINTS } from "~/lib/route-target/model-support"
import {
  getSensitiveWordMatcherFromEnv,
  obfuscateOpenAiMessages,
  obfuscateResponsesPayload,
} from "~/lib/sensitive-words"
import { isAsyncIterable } from "~/services/dispatch/concurrency"
import {
  chatRequestsWebSearch,
  decodeChatRequest,
} from "~/services/ir/codecs/messages-chat/request"
import {
  getProtocolAdapter,
  initializeProtocolAdapters,
} from "~/services/protocols"
import {
  createTranslatedCall,
  wireSpec,
  type WireExecutor,
} from "~/services/protocols/wire-pairs"
import {
  runSearchAwareResult,
  runSearchAwareStream,
  type SearchAwareExecutor,
} from "~/services/search/orchestrate"
import { listSearchers } from "~/services/search/searcher"

import { executeWithFailover } from "./failover"

type Adapter = ReturnType<typeof getProtocolAdapter>

/**
 * Binds the adapter method that serves an endpoint, for the table-driven
 * translation path. Returns `undefined` when the endpoint has no wire (or the
 * protocol does not implement it), so the caller reports an unsupported
 * target instead of dispatching into a missing method.
 */
function wireExecutor(
  adapter: Adapter,
  endpoint: RouteTarget["endpoint"],
): { wire: IRWire; executor: WireExecutor } | undefined {
  if (
    endpoint !== "chat"
    && endpoint !== "messages"
    && endpoint !== "responses"
    && endpoint !== "gemini"
  ) {
    return undefined
  }
  const executor =
    endpoint === "chat" ? adapter?.createChatCompletions?.bind(adapter)
    : endpoint === "messages" ? adapter?.createMessages?.bind(adapter)
    : endpoint === "responses" ? adapter?.createResponses?.bind(adapter)
    : adapter?.createGeminiGenerateContent?.bind(adapter)
  return executor ?
      { wire: endpoint, executor: executor as unknown as WireExecutor }
    : undefined
}

/**
 * First wire the adapter implements, in the source wire's fallback order.
 * Only consulted when the wire routing selected (`source === target.endpoint`,
 * not translated) is missing on the adapter — e.g. an endpoint connection
 * whose model still declares `responses` while the protocol has no Responses
 * method. A translated target whose own endpoint the adapter lacks is refused
 * instead: routing chose that wire deliberately, and quietly serving the
 * model on another one would skip failover to an account that can.
 */
function findFallbackWireExecutor(
  adapter: Adapter,
  source: IRWire,
): { wire: IRWire; executor: WireExecutor } | undefined {
  for (const endpoint of FALLBACK_ENDPOINTS[source] ?? []) {
    const bound = wireExecutor(adapter, endpoint)
    if (bound) return bound
  }
  return undefined
}

/**
 * Detours a native chat call through the IR whenever the payload carries a web
 * search intent the chat wire cannot express.
 */
function chatSearchDetour(params: {
  payload: ChatCompletionsPayload
  target: RouteTarget
  execute: SearchAwareExecutor
  ctx?: RequestExecutionContext
}): Promise<{ credentialId: string; response: unknown }> | undefined {
  clearUsagePricingRounds(params.ctx?.c)
  if (!chatRequestsWebSearch(params.payload)) return undefined
  const searchers = listSearchers()
  if (searchers.length === 0) return undefined
  const request = decodeChatRequest(params.payload)

  const spec = wireSpec("chat")
  const searchParams = {
    request,
    spec,
    searchers,
    execute: params.execute,
    onUsage: createUsagePricingRecorder(
      params.ctx?.c,
      params.target.connectionId,
    ),
  }
  if (params.payload.stream === true) {
    return Promise.resolve({
      credentialId: params.target.credentialId,
      response: spec.encodeStream(runSearchAwareStream(searchParams), {
        model: params.target.upstreamModelId,
        request,
        estimatedInputTokens: 0,
      }),
    })
  }
  return runSearchAwareResult(searchParams).then(
    ({ credentialId, result }) => ({
      credentialId,
      response: spec.encodeResult(result, {
        model: params.target.upstreamModelId,
        request,
      }),
    }),
  )
}

function translatedCall(
  source: IRWire,
  bound: { wire: IRWire; executor: WireExecutor },
  params: {
    target: RouteTarget
    payload: unknown
    connection: RequestAdmission["connection"]
    credential: RequestAdmission["credential"]
    signal?: AbortSignal
    ctx?: RequestExecutionContext
  },
) {
  return createTranslatedCall({
    source,
    target: bound.wire,
    targetPayload: params.payload,
    connection: params.connection,
    credential: params.credential,
    routeTarget: params.target,
    signal: params.signal,
    ctx: params.ctx,
    executor: bound.executor,
  })
}

interface ChatDispatchOptions {
  routeKind: "chat"
  payload: ChatCompletionsPayload
  c?: Context
  executionContext?: RequestExecutionContext
}

interface MessagesDispatchOptions {
  routeKind: "messages"
  payload: AnthropicMessagesPayload
  forwardedHeaders?: Record<string, string | undefined>
  c?: Context
}

interface ResponsesDispatchOptions {
  routeKind: "responses"
  payload: ResponsesPayload
  c?: Context
  executionContext?: RequestExecutionContext
}

interface GeminiDispatchOptions {
  routeKind: "gemini"
  /** `model` is resolved from the URL path by the route, never from the body. */
  payload: GeminiGenerateContentRequest & { model: string }
  c?: Context
  executionContext?: RequestExecutionContext
}

type DispatchOptions =
  | ChatDispatchOptions
  | MessagesDispatchOptions
  | ResponsesDispatchOptions
  | GeminiDispatchOptions

export interface DispatchIdentity {
  ownerId: string
  connectionId: string
  credentialId: string
  provider: string
}

type DispatchResult =
  | (AdapterChatResult & { identity: DispatchIdentity })
  | (AdapterMessagesResult & { identity: DispatchIdentity })
  | (AdapterResponsesResult & { identity: DispatchIdentity })
  | (AdapterGeminiResult & { identity: DispatchIdentity })

function decorateResult(
  result: { credentialId: string; response: unknown },
  current: RequestAdmission,
  c?: Context,
): DispatchResult {
  const identity: DispatchIdentity = {
    ownerId: current.connection.id,
    connectionId: current.target.connectionId,
    credentialId: current.target.credentialId,
    provider: connectionProvider(current.connection),
  }
  const decorated = { ...result, identity } as DispatchResult
  return c ? withUpstreamModelAudit(c, decorated) : decorated
}

function withUpstreamModelAudit<T extends { response: unknown }>(
  c: Context,
  result: T,
): T {
  const response = result.response
  if (isAsyncIterable<{ data?: string; event?: string }>(response)) {
    return {
      ...result,
      response: observeUpstreamModelStream(c, response),
    }
  }
  observeUpstreamResponseModel(c, response)
  return result
}

async function* observeUpstreamModelStream(
  c: Context,
  stream: AsyncIterable<{ data?: string; event?: string }>,
): AsyncIterable<{ data?: string; event?: string }> {
  for await (const event of stream) {
    observeUpstreamResponseModelFromSseData(c, event?.data, event?.event)
    yield event
  }
}

/**
 * Dispatch-time model id for a route target.
 *
 * Windsurf collapses thinking-effort variants into one head (e.g. `swe-2`)
 * whose `upstreamModelId` is the default-effort SKU (`swe-2-high`). The real
 * SKU must be selected inside the adapter from `reasoning_effort`
 * (`resolveWindsurfRequestModel`).
 */
export function resolveDispatchModel(
  target: RouteTarget,
  adapter?: Adapter,
): string {
  if (!adapter) initializeProtocolAdapters()
  const resolvedAdapter = adapter ?? getProtocolAdapter(target.protocol)
  if (resolvedAdapter?.resolveDispatchModel) {
    return resolvedAdapter.resolveDispatchModel(target)
  }
  return target.upstreamModelId
}

export async function dispatchRequest(
  options: DispatchOptions,
  admission: RequestAdmission,
  signal?: AbortSignal,
): Promise<DispatchResult> {
  beginStreamDiagnostics(options.c, options.payload)
  return runRedactedCall(options.payload, options.c, (payload) =>
    dispatchPreparedRequest(
      { ...options, payload } as DispatchOptions,
      admission,
      signal,
    ),
  )
}

function buildExecutionContext(
  options: DispatchOptions,
  current: RequestAdmission,
): RequestExecutionContext {
  return {
    initiator: current.initiator,
    c: options.c,
    conversationScopeId: current.fallbackSessionId ?? current.sessionId,
    ...("store" in options.payload
      && options.payload.store === false && { disableContinuation: true }),
    ...(options.routeKind === "messages" ?
      { forwardedHeaders: options.forwardedHeaders }
    : options.executionContext),
  }
}

function unsupportedTargetMessage(source: IRWire, target: RouteTarget): string {
  switch (source) {
    case "chat":
      return `Protocol "${target.protocol}" does not support chat completions via ${target.endpoint}`
    case "responses":
      return `Protocol "${target.protocol}" does not support /responses`
    case "messages":
      return `Protocol "${target.protocol}" does not support /messages via ${target.endpoint}`
    case "gemini":
      return `Protocol "${target.protocol}" does not support the Gemini generateContent endpoint via ${target.endpoint}`
  }
}

/**
 * Executes one route target on the wire the client asked for (`source`),
 * either natively or through IR translation onto the wire the model
 * actually serves. Shared by HTTP dispatch (`dispatchPreparedRequest`) and
 * the Responses WebSocket path (`createResponses`), which has already
 * resolved its connection/credential pair.
 */
export function executeRouteTargetCall(params: {
  source: IRWire
  adapter: Adapter
  target: RouteTarget
  connection: ProviderConnection
  credential: ApiCredential
  payload: { model: string }
  ctx: RequestExecutionContext
  signal?: AbortSignal
  /**
   * Invoked with the effective target when the call is served through IR
   * translation, after fallback-wire resolution — callers logging the
   * executed wire (e.g. the Responses WebSocket attempt row) read it here.
   * Native passthrough keeps `target`, so no callback fires for it.
   */
  onTargetResolved?: (target: RouteTarget) => void
}): Promise<{ credentialId: string; response: unknown }> {
  const {
    source,
    adapter,
    target,
    connection,
    credential,
    payload,
    ctx,
    signal,
  } = params
  const modelPayload = {
    ...payload,
    model: resolveDispatchModel(target, adapter),
  }

  // 1. Native passthrough when source wire matches target endpoint.
  // The adapter's method for the wire the client asked for is only the
  // right one when the model serves that wire. A target that carries
  // `isTranslated` means the model does not: `resolveEndpoints` fell back
  // to another endpoint for it, and the request has to be translated to
  // that endpoint. Sending it on the requested wire anyway reaches an
  // upstream that does not serve that model on that wire — the answer is
  // an upstream refusal, not a translation.
  if (source === target.endpoint && !target.isTranslated) {
    if (source === "chat" && adapter?.createChatCompletions) {
      const createChat = adapter.createChatCompletions.bind(adapter)
      const chatPayload = modelPayload as ChatCompletionsPayload
      const searchAware = chatSearchDetour({
        payload: chatPayload,
        target,
        ctx,
        execute: (nextPayload: unknown) =>
          createChat({
            target,
            connection,
            credential,
            payload: nextPayload as ChatCompletionsPayload,
            signal,
            ctx,
          }),
      })
      return (
        searchAware
        ?? createChat({
          target,
          connection,
          credential,
          payload: chatPayload,
          signal,
          ctx,
        })
      )
    }
    const native = wireExecutor(adapter, source)
    if (native) {
      return native.executor({
        target,
        connection,
        credential,
        payload: modelPayload,
        signal,
        ctx,
      })
    }
  }

  // 2. Cross-wire IR translation (direction-specific hooks live in wire-pairs.ts)
  const bound =
    target.endpoint !== source ? wireExecutor(adapter, target.endpoint)
      // compact 请求绝不能翻译:候选池已预过滤到原生 responses 直通,
      // 这里再挡一次,防止 fallback 把 compact 请求翻成别的 wire。
    : !target.isTranslated && !ctx.compact ?
      findFallbackWireExecutor(adapter, source)
    : undefined
  if (bound) {
    const effectiveTarget =
      bound.wire === target.endpoint && target.isTranslated ?
        target
      : { ...target, endpoint: bound.wire, isTranslated: true }
    // The announced target still names the originally selected wire; when
    // translation lands elsewhere the live trace and request log must show
    // what actually executes (`target` itself is not mutated — it feeds
    // `routeTargetLoadKey` and failover bookkeeping).
    if (
      ctx.c
      && (effectiveTarget.endpoint !== target.endpoint
        || effectiveTarget.isTranslated !== target.isTranslated)
    ) {
      patchRequestLog(ctx.c, {
        endpoint: effectiveTarget.endpoint,
        isTranslated: effectiveTarget.isTranslated,
      })
    }
    params.onTargetResolved?.(effectiveTarget)
    return translatedCall(source, bound, {
      target: effectiveTarget,
      payload: modelPayload,
      connection,
      credential,
      signal,
      ctx,
    })
  }

  throw new LocalPayloadUnsupportedError(
    unsupportedTargetMessage(source, target),
  )
}

async function dispatchPreparedRequest(
  options: DispatchOptions,
  admission: RequestAdmission,
  signal?: AbortSignal,
): Promise<DispatchResult> {
  const sensitiveMatcher = getSensitiveWordMatcherFromEnv()
  const payload = applySensitiveWords(
    options.payload,
    options.routeKind,
    sensitiveMatcher,
  )
  return executeWithFailover({
    payload,
    admission,
    signal,
    routeKind: options.routeKind,
    logPrefix: `[dispatch/${options.routeKind}]`,
    c: options.c,
    execute: (adapter, target: RouteTarget, current, hasFallback) =>
      executeRouteTargetCall({
        source: options.routeKind,
        adapter,
        target,
        connection: current.connection,
        credential: current.credential,
        payload,
        ctx: { ...buildExecutionContext(options, current), hasFallback },
        signal,
      }).then((r) => decorateResult(r, current, options.c)),
  })
}

/**
 * 对 dispatch 入口的 payload 做敏感词混淆。
 * 泛型 T 保持原始 payload 类型，混淆函数只改文本不改结构。
 */
function applySensitiveWords<T>(
  payload: T,
  routeKind: "chat" | "messages" | "responses" | "gemini",
  matcher: ReturnType<typeof getSensitiveWordMatcherFromEnv>,
): T {
  if (!matcher || routeKind === "gemini") return payload
  const record = payload as unknown as Record<string, unknown>
  if (routeKind === "chat" || routeKind === "messages") {
    return obfuscateOpenAiMessages(record, matcher) as unknown as T
  }
  return obfuscateResponsesPayload(record, matcher) as unknown as T
}
