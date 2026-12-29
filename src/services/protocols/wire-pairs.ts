import { updateMemoryTrace } from "~/lib/memory-diagnostics"
import { measureLocalWork } from "~/lib/upstream-performance"

/**
 * Pair translator for wire combinations without a hand-written wrapper.
 *
 * Three wrappers carry prompt-cache breakpoints, structured stream twins or
 * memory traces; `chat-via-responses` binds the Codex/xAI native Chat methods
 * to this shared translator. Every other direction — `messages ↔ responses`
 * and the six Gemini directions — is dispatched straight to
 * `createTranslatedCall`: each wire contributes a decode/encode codec, and
 * this is the only place that plans the translation, enforces the capability
 * preflight and dispatches.
 */

import type {
  ApiCredential,
  ProviderConnection,
  RouteTarget,
} from "~/lib/provider-connections"
import type { RequestExecutionContext } from "~/services/providers/runtime"
import type {
  IRWire,
  RequestIR,
  ResultIR,
  StreamEvent,
} from "~/services/ir/types"

import { HTTPError, LocalPayloadUnsupportedError } from "~/lib/error"
import {
  clearUsagePricingRounds,
  createUsagePricingRecorder,
} from "~/lib/usage-pricing-rounds"
import {
  addRequestTranslationTime,
  measureTranslatedStream,
} from "~/lib/request-performance"
import { planTranslation, recordTranslationLosses } from "~/services/ir"
import {
  needsSearchOrchestration,
  runSearchAwareResult,
  runSearchAwareStream,
} from "~/services/search/orchestrate"
import { listSearchers } from "~/services/search/searcher"
import {
  decodeChatRequest,
  encodeChatRequest,
} from "~/services/ir/codecs/messages-chat/request"
import {
  decodeChatResponse,
  encodeChatResponse,
} from "~/services/ir/codecs/messages-chat/response"
import {
  decodeChatStream,
  decodeMessagesStream,
  encodeChatStream,
  encodeMessagesStream,
} from "~/services/ir/codecs/messages-chat/stream"
import {
  decodeMessagesRequest,
  encodeMessagesRequest,
} from "~/services/ir/codecs/messages-chat/request"
import {
  decodeMessagesResponse,
  encodeMessagesResponse,
} from "~/services/ir/codecs/messages-chat/response"
import {
  decodeGeminiRequest,
  encodeGeminiRequest,
} from "~/services/ir/codecs/gemini/request"
import {
  decodeGeminiResult,
  encodeGeminiResult,
} from "~/services/ir/codecs/gemini/result"
import {
  decodeGeminiStream,
  encodeGeminiStream,
} from "~/services/ir/codecs/gemini/stream"
import { decodeResponsesRequest } from "~/services/ir/codecs/responses/request"
import { encodeResponsesRequest } from "~/services/ir/codecs/responses/request"
import { decodeResponsesResult } from "~/services/ir/codecs/responses/result"
import { encodeResponsesResult } from "~/services/ir/codecs/responses/result"
import {
  decodeResponsesStream,
  encodeResponsesStream,
} from "~/services/ir/codecs/responses/stream"
import { applyPromptCaching } from "~/services/claude/prompt-cache"
import { streamChatResult } from "~/services/protocols/chat/result-stream"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"
import type { AnthropicMessagesPayload } from "./anthropic"
import { isPlainResult } from "./result-shape"
import { initializeProtocolAdapters } from "./index"
import { getProtocolAdapter } from "./registry"
import { aggregateTranslatedStream } from "./sse-aggregate"
import type { TranslationTraits } from "./types"
import { replaysReasoningText } from "~/services/protocols/reasoning-replay"
import {
  continuationScope,
  continuationSocketSessionId,
  socketKeepsContinuation,
  transcriptScopeOwner,
} from "~/lib/request-scope"
import { hashKeyPart } from "~/lib/cache/persistent-map"
import { ResponsesToolReplay } from "~/services/protocols/responses-tool-replay"
import { GeminiSignatureReplay } from "~/services/protocols/gemini-signature-replay"
import {
  buildStatelessRequestInput,
  getStatelessTranscript,
  normalizeResponsesInputToItems,
  recordStatelessTranscript,
  snoopResponsesStreamForTranscript,
} from "~/services/protocols/openai-responses-transcript"

/** Every codec reads SSE frames off `.data`; the rest of the frame is ignored. */
type SseLike = { data?: string }

interface RequestEncodeContext {
  stream?: boolean
  issuer?: string
  /** Some targets reject historical reasoning in the transcript. */
  preserveHistoricalReasoning?: boolean
  /** Native Chat extensions can retain the source's ordered thinking blocks. */
  preserveReasoningOrder?: boolean
  /** Target selects its model tier from the Messages effort; do not narrow it. */
  preserveReasoningEffort?: boolean
  replayReasoningText?: boolean
}

interface ResultDecodeContext {
  model: string
  request?: RequestIR
  /** Connection that produced the upstream reply (or receives the request). */
  issuer?: string
}

interface StreamEncodeContext extends ResultDecodeContext {
  estimatedInputTokens: number
}

export interface WireSpec {
  /** `true` when the value is a whole response rather than a stream. */
  isResult(value: unknown): boolean
  decodeRequest(payload: unknown): RequestIR
  encodeRequest(ir: RequestIR, ctx: RequestEncodeContext): unknown
  decodeResult(response: unknown, ctx: ResultDecodeContext): ResultIR
  encodeResult(ir: ResultIR, ctx: ResultDecodeContext): unknown
  decodeStream(
    stream: AsyncIterable<SseLike>,
    ctx: ResultDecodeContext,
  ): AsyncIterable<StreamEvent>
  encodeStream(
    stream: AsyncIterable<StreamEvent>,
    ctx: StreamEncodeContext,
  ): AsyncIterable<unknown>
}

/** Char/4 heuristic over the IR text, wire-agnostic. */
function estimateIrTokens(ir: RequestIR): number {
  let chars = 0
  for (const instruction of ir.instructions)
    for (const part of instruction.parts) chars += part.text.length
  for (const turn of ir.turns)
    for (const part of turn.parts)
      if (part.type === "text") chars += part.text.length
      else if (part.type === "tool_call") chars += part.arguments.length
  return Math.ceil(chars / 4)
}

const chatSpec: WireSpec = {
  isResult: isPlainResult,
  decodeRequest: (payload) =>
    decodeChatRequest(payload as Parameters<typeof decodeChatRequest>[0]),
  encodeRequest: (ir, ctx) =>
    encodeChatRequest(ir, {
      stream: ctx.stream,
      preserveHistoricalReasoning: ctx.preserveHistoricalReasoning,
      preserveReasoningOrder: ctx.preserveReasoningOrder,
      issuer: ctx.issuer,
    }),
  decodeResult: (response, ctx) =>
    decodeChatResponse(response as Parameters<typeof decodeChatResponse>[0], {
      issuer: ctx.issuer,
    }),
  encodeResult: (result) => encodeChatResponse(result),
  decodeStream: (stream, ctx) =>
    decodeChatStream(stream as Parameters<typeof decodeChatStream>[0], {
      issuer: ctx.issuer,
    }),
  encodeStream: (stream) => encodeChatStream(stream),
}

const messagesSpec: WireSpec = {
  isResult: isPlainResult,
  decodeRequest: (payload) =>
    decodeMessagesRequest(
      payload as Parameters<typeof decodeMessagesRequest>[0],
    ),
  encodeRequest: (ir, ctx) =>
    encodeMessagesRequest(ir, {
      stream: ctx.stream,
      issuer: ctx.issuer,
      replayReasoningText: ctx.replayReasoningText,
      preserveReasoningEffort: ctx.preserveReasoningEffort,
    }),
  decodeResult: (response, ctx) =>
    decodeMessagesResponse(
      response as Parameters<typeof decodeMessagesResponse>[0],
      { issuer: ctx.issuer },
    ),
  encodeResult: (result) => encodeMessagesResponse(result),
  decodeStream: (stream, ctx) =>
    decodeMessagesStream(stream, {
      issuer: ctx.issuer,
    }),
  // The messages route and its sibling wrappers consume SSE frames, not raw
  // Anthropic events.
  encodeStream: async function* (stream, ctx) {
    for await (const event of encodeMessagesStream(
      stream,
      ctx.estimatedInputTokens,
    ))
      yield { data: JSON.stringify(event), event: event.type }
  },
}

const responsesSpec: WireSpec = {
  isResult: isPlainResult,
  decodeRequest: (payload) =>
    decodeResponsesRequest(
      payload as Parameters<typeof decodeResponsesRequest>[0],
    ),
  encodeRequest: (ir, ctx) => ({
    ...encodeResponsesRequest(ir, {
      replayReasoningText: ctx.replayReasoningText,
      issuer: ctx.issuer,
    }),
    ...(ctx.stream !== undefined && { stream: ctx.stream }),
  }),
  decodeResult: (response, ctx) =>
    decodeResponsesResult(
      response as Parameters<typeof decodeResponsesResult>[0],
      { issuer: ctx.issuer },
    ),
  encodeResult: (result, ctx) => encodeResponsesResult(result, ctx.request),
  decodeStream: (stream, ctx) =>
    decodeResponsesStream(
      stream as Parameters<typeof decodeResponsesStream>[0],
      ctx.model,
      { issuer: ctx.issuer },
    ),
  encodeStream: (stream, ctx) => encodeResponsesStream(stream, ctx.request),
}

const geminiSpec: WireSpec = {
  isResult: isPlainResult,
  decodeRequest: (payload) =>
    decodeGeminiRequest(payload as Parameters<typeof decodeGeminiRequest>[0]),
  encodeRequest: (ir, ctx) =>
    encodeGeminiRequest(ir, { stream: ctx.stream, issuer: ctx.issuer }),
  decodeResult: (response, ctx) =>
    decodeGeminiResult(response as Parameters<typeof decodeGeminiResult>[0], {
      issuer: ctx.issuer,
    }),
  encodeResult: (result, ctx) =>
    encodeGeminiResult(result, { issuer: ctx.issuer }),
  decodeStream: (stream, ctx) =>
    decodeGeminiStream(stream, ctx.model, { issuer: ctx.issuer }),
  encodeStream: (stream, ctx) =>
    encodeGeminiStream(stream, ctx.model, { issuer: ctx.issuer }),
}

const WIRE_SPECS: Readonly<Record<IRWire, WireSpec>> = {
  chat: chatSpec,
  messages: messagesSpec,
  responses: responsesSpec,
  gemini: geminiSpec,
}

export function wireSpec(wire: IRWire): WireSpec {
  return WIRE_SPECS[wire]
}

interface ExecutorParams {
  target: RouteTarget
  connection: ProviderConnection
  credential: ApiCredential
  payload: unknown
  signal?: AbortSignal
  ctx?: RequestExecutionContext
}

export type WireExecutor = (params: ExecutorParams) => Promise<{
  credentialId: string
  response: unknown
}>

/** Observability hooks the cross-endpoint wrappers attach to the pipeline. */
type TranslationPhase =
  | "request_decoded"
  | "request_encoded"
  | "result_decoded"
  | "complete"

interface TranslationPhaseDetails {
  request?: RequestIR
  /** The encoded target request, available from `request_encoded` on. */
  targetPayload?: unknown
}

function withPromptCacheBreakpoints(
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload {
  const next: AnthropicMessagesPayload = {
    ...payload,
    ...(typeof payload.system === "string"
      && payload.system.length > 0 && {
        system: [{ type: "text" as const, text: payload.system }],
      }),
  }
  applyPromptCaching(
    next as unknown as Parameters<typeof applyPromptCaching>[0],
    {
      type: "ephemeral",
    },
  )
  return next
}

interface DirectionDefaults {
  cacheControlPolicy?: "caller" | "target"
  transformTargetRequest?: (payload: unknown) => unknown
  decorateExecutorContext?: (
    ctx: RequestExecutionContext | undefined,
  ) => RequestExecutionContext | undefined
  onPhase?: (phase: TranslationPhase, details: TranslationPhaseDetails) => void
}

function defaultDirectionHooks(
  source: IRWire,
  target: IRWire,
  traits: TranslationTraits,
  targetPayload: unknown,
  ctx?: RequestExecutionContext,
): DirectionDefaults {
  if (source === "chat" && target === "messages") {
    const selfCaching = traits.ownsPromptCache === true
    return {
      cacheControlPolicy: selfCaching ? "target" : "caller",
      transformTargetRequest: (encoded) =>
        selfCaching ? encoded : (
          withPromptCacheBreakpoints(encoded as AnthropicMessagesPayload)
        ),
    }
  }
  if (source === "messages" && target === "chat") {
    return {
      decorateExecutorContext: (c) => ({ ...c, collectChatStreamTwin: true }),
    }
  }
  if (source === "responses" && target === "chat") {
    const responsesPayload = targetPayload as ResponsesPayload | undefined
    return {
      decorateExecutorContext: (c) => ({ ...c, collectChatStreamTwin: true }),
      onPhase: (phase, details) => {
        if (phase === "request_decoded")
          updateMemoryTrace(ctx?.memoryTraceId, "responses_to_chat_start", {
            inputItems:
              Array.isArray(responsesPayload?.input) ?
                responsesPayload.input.length
              : 1,
          })
        else if (phase === "request_encoded") {
          const chat = details.targetPayload as ChatCompletionsPayload
          updateMemoryTrace(ctx?.memoryTraceId, "responses_to_chat_complete", {
            messageCount: chat.messages.length,
            toolCount: chat.tools?.length ?? 0,
          })
        } else if (phase === "result_decoded")
          updateMemoryTrace(ctx?.memoryTraceId, "chat_to_responses_start", {
            responseMode: "non_streaming",
          })
        else if (phase === "complete")
          updateMemoryTrace(ctx?.memoryTraceId, "chat_to_responses_complete", {
            responseMode: "non_streaming",
          })
      },
    }
  }
  return {}
}

interface TranslatedCallParams {
  /** Wire the client speaks. */
  source: IRWire
  /** Wire the selected target speaks. */
  target: IRWire
  targetPayload: unknown
  connection: ProviderConnection
  credential: ApiCredential
  routeTarget: RouteTarget
  signal?: AbortSignal
  ctx?: RequestExecutionContext
  executor: WireExecutor
  preserveHistoricalReasoning?: boolean
  /**
   * Who owns prompt-cache breakpoints on the target wire. Forwarded to
   * `planTranslation`; omitted means "the caller decides".
   */
  cacheControlPolicy?: "caller" | "target"
  /**
   * Rewrites the encoded target request before dispatch — used by
   * `chat-via-messages` to inject Anthropic cache breakpoints the Chat schema
   * cannot express.
   */
  transformTargetRequest?: (payload: unknown) => unknown
  /** Adjusts the ctx handed to the executor (e.g. request the stream twin). */
  decorateExecutorContext?: (
    ctx: RequestExecutionContext | undefined,
  ) => RequestExecutionContext | undefined
  /** Observes translation phases (memory diagnostics). */
  onPhase?: (phase: TranslationPhase, details: TranslationPhaseDetails) => void
}

function encodePromptedJsonObjectResult(result: ResultIR) {
  const response = encodeChatResponse(result)
  const choice = response.choices[0]!
  if (result.stop?.reason === "refusal") {
    choice.finish_reason = "content_filter"
    return response
  }
  if (
    choice.finish_reason === "tool_calls"
    && choice.message.tool_calls?.length
  )
    return response

  // Validate the public answer, not thinking. JSON-mode content has to be a
  // string even when the upstream interleaves text and thinking blocks.
  const text = result.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      choice.message.content = text
      return response
    }
  } catch {
    // Invalid model output is retryable, not a successful free-text response.
  }
  const message =
    "The upstream did not return a JSON object for response_format"
  const body = JSON.stringify({ error: { type: "upstream_error", message } })
  const error = new HTTPError(
    message,
    new Response(body, { status: 502 }),
    body,
  )
  error.reportedUsage = result.usage
  throw error
}

/**
 * Translates `targetPayload` from the client wire into `target`'s wire,
 * delegates to `executor`, then translates the upstream result back.
 *
 * The client-visible stream shape is whatever the source wire's encoder
 * produces, which is exactly what that route's consumer already expects.
 *
 * The four `*-via-*` wrappers delegate to this function; per-direction behavior
 * is expressed through the optional hooks
 * above, so there is exactly one place that plans, enforces the capability
 * preflight, and dispatches a translation.
 */
export async function createTranslatedCall(
  params: TranslatedCallParams,
): Promise<{ credentialId: string; response: unknown }> {
  if (params.source !== "responses" || params.target === "responses")
    return translateCall(params)
  // A Chat/Messages/Gemini target keeps no server-side state, so the proxy
  // keeps each turn's full history under the response id the client saw,
  // scoped to the caller, and expands a continuation from it. A miss still
  // asks the client for a full replay (translateCall rejects the id).
  const payload = params.targetPayload as ResponsesPayload
  // A socket's history is that socket's (Magpie's responses_ws.go), so two
  // sockets of one caller never resolve each other's turns. Shared with the
  // native Responses continuation so both transports scope identically.
  const scope = continuationScope(params.ctx)
  const previousId =
    typeof payload.previous_response_id === "string" ?
      payload.previous_response_id.trim()
    : ""
  const cached =
    previousId ? getStatelessTranscript(scope, previousId) : undefined
  const delta = normalizeResponsesInputToItems(payload.input)
  const input = cached ? buildStatelessRequestInput(cached.input, delta) : delta
  const instructions = payload.instructions ?? cached?.instructions
  const targetPayload: ResponsesPayload =
    cached ?
      {
        ...payload,
        input: input as ResponsesPayload["input"],
        ...(instructions !== undefined && { instructions }),
        previous_response_id: undefined,
      }
    : payload
  const result = await translateCall({ ...params, targetPayload })
  // As in Magpie: over HTTP store false keeps nothing. A socket keeps its
  // turns whatever store says: Codex sends store false on every socket
  // request and still continues by previous_response_id.
  if (payload.store === false && !socketKeepsContinuation(params.ctx))
    return result
  const executionSessionId = continuationSocketSessionId(params.ctx)
  const record = {
    connectionId: scope,
    input,
    instructions,
    ...(executionSessionId ? { executionSessionId } : {}),
  }
  const { response } = result
  if (
    response
    && typeof response === "object"
    && Symbol.asyncIterator in response
  ) {
    return {
      ...result,
      response: snoopResponsesStreamForTranscript(
        response as AsyncIterable<CopilotStreamEventLike>,
        record,
      ),
    }
  }
  const body = response as ResponsesResponse
  if (body.id && body.id !== "resp_unknown" && body.status !== "failed")
    recordStatelessTranscript({
      ...record,
      responseId: body.id,
      output: Array.isArray(body.output) ? body.output : [],
    })
  return result
}

function resolveTranslationSearchers(
  requestIR: RequestIR,
  target: IRWire,
  connection: ProviderConnection,
  ctx?: RequestExecutionContext,
) {
  if (!needsSearchOrchestration(requestIR, target)) return []
  return listSearchers(connection.ownerUserId ?? ctx?.c?.get("userId"))
}

async function translateCall(
  params: TranslatedCallParams,
): Promise<{ credentialId: string; response: unknown }> {
  const { source, target, targetPayload, connection, routeTarget } = params
  // The adapter's declared traits steer translation, so they must be loaded
  // even when a translation runs before anything else registered adapters.
  initializeProtocolAdapters()
  const traits = getProtocolAdapter(connection.protocol)?.translation ?? {}
  const defaults = defaultDirectionHooks(
    source,
    target,
    traits,
    targetPayload,
    params.ctx,
  )
  const cacheControlPolicy =
    params.cacheControlPolicy ?? defaults.cacheControlPolicy
  const transformTargetRequest =
    params.transformTargetRequest ?? defaults.transformTargetRequest
  const decorateExecutorContext =
    params.decorateExecutorContext ?? defaults.decorateExecutorContext
  const onPhase = params.onPhase ?? defaults.onPhase
  clearUsagePricingRounds(params.ctx?.c)
  const translationStarted = performance.now()
  const sourceSpec = WIRE_SPECS[source]
  const targetSpec = WIRE_SPECS[target]
  const geminiSignatures =
    target === "gemini" ?
      new GeminiSignatureReplay(
        translationReplayScope({
          ctx: params.ctx,
          connection,
          credential: params.credential,
          upstreamModelId: routeTarget.upstreamModelId,
        }),
      )
    : undefined
  const decodedRequest = sourceSpec.decodeRequest(targetPayload)
  const promptedJsonObject =
    source === "chat"
    && target === "messages"
    && traits.promptsForJsonObject === true
    && decodedRequest.generation?.textFormat?.type === "json_object"
  // Upstreams without a native JSON mode: prompt for the shape, then validate the
  // resulting object before sending anything to the client.
  let requestIR: RequestIR =
    promptedJsonObject ?
      {
        ...decodedRequest,
        instructions: [
          ...decodedRequest.instructions,
          {
            role: "system",
            parts: [
              {
                type: "text",
                text: "When giving the final answer, return exactly one valid JSON object, without Markdown fences or surrounding text.",
              },
            ],
          },
        ],
        generation: { ...decodedRequest.generation, textFormat: undefined },
      }
    : decodedRequest
  if (geminiSignatures) requestIR = geminiSignatures.restoreRequest(requestIR)
  if (
    source === "responses"
    && target !== "responses"
    && requestIR.generation?.previousResponseId
  ) {
    // A Chat/Messages/Gemini target cannot resolve a Responses continuation ID.
    // Codex recognizes this code and can retry with the complete transcript.
    const errorBody = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "previous_response_not_found",
        param: "previous_response_id",
        message:
          "This translated Responses request requires full input replay without previous_response_id.",
      },
    })
    throw new HTTPError(
      "previous_response_not_found: full input replay required",
      new Response(errorBody, { status: 400 }),
      errorBody,
    )
  }
  if (
    source === "responses"
    && target !== "responses"
    && (targetPayload as ResponsesPayload).conversation != null
  ) {
    // Items from a server-side Responses conversation are prepended upstream;
    // a translated target cannot resolve it, so only the delta would arrive.
    const errorBody = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "conversation_not_found",
        param: "conversation",
        message:
          "This translated Responses request requires full input replay without conversation.",
      },
    })
    throw new HTTPError(
      "conversation_not_found: full input replay required",
      new Response(errorBody, { status: 400 }),
      errorBody,
    )
  }
  onPhase?.("request_decoded", { request: requestIR })
  // Only a search intent on a wire that cannot carry it pays for the searcher
  // lookup.
  const searchers = resolveTranslationSearchers(
    requestIR,
    target,
    connection,
    params.ctx,
  )
  const orchestrate = searchers.length > 0
  const replayReasoningText = replaysReasoningText(
    connection,
    routeTarget.upstreamModelId,
  )
  const plan = planTranslation(requestIR, {
    wire: target,
    providerId: connection.protocol,
    model: routeTarget.upstreamModelId,
    issuer: connection.id,
    replayReasoningText,
    ...(traits.preservesReasoningEffort && { preserveReasoningEffort: true }),
    ...(traits.acceptsFiles && { supports: { files: true } }),
    ...(cacheControlPolicy && {
      cacheControlPolicy,
    }),
    ...(orchestrate && { orchestratedWebSearch: true }),
  })
  recordTranslationLosses(params.ctx?.c, plan.losses)
  if (!plan.accepted) {
    throw new LocalPayloadUnsupportedError(
      plan.losses.records
        .filter((record) => record.action === "reject")
        .map((record) => record.reason)
        .join("; ") || `${target} target cannot preserve the request`,
    )
  }
  const stream = requestIRStream(requestIR, targetPayload)
  const upstreamStream = promptedJsonObject ? false : stream
  const preserveHistoricalReasoning =
    params.preserveHistoricalReasoning
    ?? traits.rejectsHistoricalReasoning !== true
  const executor = (payload: unknown) =>
    params.executor({
      target: routeTarget,
      connection,
      credential: params.credential,
      payload,
      signal: params.signal,
      ctx: {
        ...(decorateExecutorContext ?
          decorateExecutorContext(params.ctx)
        : params.ctx),
        preferStreamingResponse: true,
      },
    })

  // A chat target cannot carry web search, so the proxy runs the search itself
  // before the client-wire encoder ever sees the result.
  if (orchestrate) {
    addRequestTranslationTime(
      params.ctx?.c,
      performance.now() - translationStarted,
    )
    const searchParams = {
      request: requestIR,
      spec: targetSpec,
      searchers,
      execute: executor,
      signal: params.signal,
      initiator: params.ctx?.initiator,
      onUsage: createUsagePricingRecorder(params.ctx?.c, connection.id),
    }
    if (stream === true) {
      // The credential is known up front (it is the one the engine selected);
      // the first upstream call happens lazily inside the generator.
      return {
        credentialId: routeTarget.credentialId,
        response: sourceSpec.encodeStream(runSearchAwareStream(searchParams), {
          model: routeTarget.upstreamModelId,
          request: requestIR,
          estimatedInputTokens: estimateIrTokens(requestIR),
        }),
      }
    }
    const { credentialId, result: orchestrated } =
      await runSearchAwareResult(searchParams)
    return {
      credentialId,
      response: sourceSpec.encodeResult(orchestrated, {
        model: routeTarget.upstreamModelId,
        request: requestIR,
      }),
    }
  }

  const encoded = targetSpec.encodeRequest(requestIR, {
    stream: upstreamStream,
    issuer: connection.id,
    preserveHistoricalReasoning,
    preserveReasoningOrder: traits.preservesReasoningOrder === true,
    preserveReasoningEffort: traits.preservesReasoningEffort === true,
    replayReasoningText,
  })
  let targetRequest =
    transformTargetRequest ? transformTargetRequest(encoded) : encoded
  const replay =
    (
      (source === "chat" || source === "messages")
      && target === "responses"
      && !replayReasoningText
    ) ?
      new ResponsesToolReplay(
        translationReplayScope({
          ctx: params.ctx,
          connection,
          credential: params.credential,
          upstreamModelId: routeTarget.upstreamModelId,
        }),
      )
    : undefined
  if (replay)
    targetRequest = await replay.restore(targetRequest as ResponsesPayload)
  onPhase?.("request_encoded", {
    request: requestIR,
    targetPayload: targetRequest,
  })
  addRequestTranslationTime(
    params.ctx?.c,
    performance.now() - translationStarted,
  )
  const result = await executor(targetRequest)
  const isResult = targetSpec.isResult(result.response)
  if (isResult || !upstreamStream) {
    const upstreamResponse =
      !replay ? result.response
      : isResult ? await replay.response(result.response as ResponsesResponse)
      : replay.stream(result.response as AsyncIterable<SseLike>)
    const context = {
      model: routeTarget.upstreamModelId,
      request: requestIR,
      issuer: connection.id,
    }
    const decoded =
      isResult ?
        measureLocalWork("responseTranslationMs", () =>
          targetSpec.decodeResult(upstreamResponse, context),
        )
      : await aggregateTranslatedStream(
          measureTranslatedStream(
            upstreamResponse as AsyncIterable<SseLike>,
            (upstream) => {
              const decodedStream = targetSpec.decodeStream(upstream, context)
              return geminiSignatures ?
                  geminiSignatures.observeStream(decodedStream)
                : decodedStream
            },
            params.ctx?.c,
          ),
        )
    if (geminiSignatures) geminiSignatures.observeResult(decoded)
    onPhase?.("result_decoded", { request: requestIR })
    const response = measureLocalWork("responseTranslationMs", () => {
      if (promptedJsonObject) {
        const validated = encodePromptedJsonObjectResult(decoded)
        return stream ? streamChatResult(validated) : validated
      }
      return sourceSpec.encodeResult(decoded, {
        model: routeTarget.upstreamModelId,
        request: requestIR,
        issuer: connection.id,
      })
    })
    onPhase?.("complete", { request: requestIR })
    return { credentialId: result.credentialId, response }
  }
  return {
    credentialId: result.credentialId,
    response: measureTranslatedStream(
      replay ?
        replay.stream(result.response as AsyncIterable<SseLike>)
      : (result.response as AsyncIterable<SseLike>),
      (upstream) => {
        const decodedStream = targetSpec.decodeStream(upstream, {
          model: routeTarget.upstreamModelId,
          request: requestIR,
          issuer: connection.id,
        })
        return sourceSpec.encodeStream(
          geminiSignatures ?
            geminiSignatures.observeStream(decodedStream)
          : decodedStream,
          {
            model: routeTarget.upstreamModelId,
            request: requestIR,
            estimatedInputTokens: estimateIrTokens(requestIR),
            issuer: connection.id,
          },
        )
      },
      params.ctx?.c,
    ),
  }
}

function translationReplayScope(input: {
  ctx?: TranslatedCallParams["ctx"]
  connection: ProviderConnection
  credential: ApiCredential
  upstreamModelId: string
}): string {
  return JSON.stringify([
    transcriptScopeOwner(input.ctx),
    input.connection.id,
    input.connection.protocol,
    input.connection.baseUrl,
    input.credential.id,
    hashKeyPart(input.credential.value),
    input.upstreamModelId,
  ])
}

/**
 * Streaming is a client choice, not an IR field: read it off the source wire's
 * own payload (Gemini encodes it on both the body and the method name).
 */
function requestIRStream(
  _ir: RequestIR,
  sourcePayload: unknown,
): boolean | undefined {
  if (
    sourcePayload
    && typeof sourcePayload === "object"
    && "stream" in sourcePayload
  ) {
    const value = (sourcePayload as { stream?: unknown }).stream
    if (typeof value === "boolean") return value
  }
  return undefined
}
