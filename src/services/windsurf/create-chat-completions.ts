import { randomUUID } from "node:crypto"

import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import type { RequestExecutionContext } from "~/services/providers/runtime"
import type { AnthropicMessagesPayload } from "~/services/protocols/anthropic/types"

import { HTTPError, LocalPayloadUnsupportedError } from "~/lib/error"
import { currentLogContext } from "~/lib/log-context"
import { WindsurfAttemptDiagnostics } from "~/services/windsurf/diagnostics"
import { canonicalNativeModelId } from "~/lib/route-target/model-reference"
import { isDebugLoggingEnabled, logger } from "~/lib/logger"
import { updateMemoryTrace } from "~/lib/memory-diagnostics"
import { getRemainingCooldownSeconds } from "~/lib/rate-limit"
import { state } from "~/lib/state"
import { patchRequestLog } from "~/lib/request-log"
import { connectionFetchInit } from "~/services/protocols/shared"
import { isAbortError, sleep } from "~/lib/utils"
import {
  resolveEffortRequestModel,
  type RequestedEffort,
} from "~/lib/effort-variants"

import {
  createWindsurfAttempt,
  invalidateWindsurfAttemptAuthOnError,
  type WindsurfAttempt,
  type WindsurfCacheDebugContext,
} from "./attempt"
import {
  chunkFromText,
  chunkFromToolCallInit,
  chunkFromToolCallArgs,
  doneChunk,
  toOpenAIChunkUsage,
} from "./chunk-builders"
import {
  collectChatCompletion,
  type WindsurfStreamEvent,
} from "./collect-response"
import { beginWindsurfAccountRequest } from "./concurrency"
import {
  getWindsurfFirstFrameRetries,
  getWindsurfFirstFrameTimeoutMs,
  getWindsurfStreamIdleTimeoutMs,
  getWindsurfStreamProgressTimeoutMs,
} from "./config"
import {
  WindsurfUpstreamError,
  classifyWindsurfErrorText,
  classifyWindsurfFrameError,
} from "./error-classifier"
import { decodeConnectFrames } from "./protobuf"
import {
  type ChatStreamFrame,
  mergeRawUsageSignals,
  type WindsurfRawUsageSignals,
  parseChatStreamFrame,
} from "./response-parsers"
import { resolveWindsurfRuntimeSettings } from "./settings"
import { createWindsurfStructuredOutput } from "~/services/windsurf/structured-output"
import {
  isSweContinuationEnabled,
  planSweContinuation,
  sumSweUsage,
  type SweTurn,
} from "~/services/windsurf/swe-continuation"
import { WindsurfThinkingSignatures } from "~/services/windsurf/thinking-signatures"
import {
  primeWindsurfStream,
  WindsurfFirstFrameTimeoutError,
  withWindsurfStreamCleanup,
} from "./stream-start"
import { readWindsurfVariants } from "./variant-collapse"

// ── Model resolution ───────────────────────────────────────────────────────────

/**
 * Windsurf has no request-level thinking parameter: an effort tier is expressed
 * only by picking a variant's model id. The shared resolver handles head/pin
 * selection and warns when a requested tier is not honored.
 */
export function resolveWindsurfRequestModel(
  connection: ProviderConnection,
  modelId: string,
  effort?: RequestedEffort | null,
): string {
  return resolveEffortRequestModel(connection, modelId, effort, {
    readVariants: readWindsurfVariants,
    formatUpstreamId: formatWindsurfUpstreamId,
    logLabel: "windsurf",
  })
}

function formatWindsurfUpstreamId(upstreamId: string): string {
  return /^model(?:_private)?_/i.test(upstreamId) ?
      upstreamId.toUpperCase()
    : canonicalNativeModelId(upstreamId)
}

// ── Fetch-level retry for transient errors ────────────────────────────────────
// Mirrors the Devin CLI's Tower `retry::budget` + `ExponentialBackoff`:
// transient network/5xx errors get retried on the same account (preserving
// session/cache affinity) before escalating to application-level failover.
// Windsurf's per-model message quota counts every HTTP request, so retries
// compound the violation. Keep attempts low (2) — one initial try + one
// retry for genuine transients. Higher counts amplify a rate limit event.
const FETCH_MAX_ATTEMPTS = 2
export { FETCH_MAX_ATTEMPTS }
const FETCH_BASE_DELAY_MS = 1_000
const FETCH_MAX_DELAY_MS = 5_000

function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof HTTPError)) return true
  const status = error.response.status
  // Windsurf rate limits come as in-stream error frames (200 OK), not HTTP
  // 429. If a genuine HTTP 429 arrives, retrying would compound the rate
  // limit violation — each retry counts as another "message" toward the
  // per-model message quota that triggered the limit.
  if (status === 429) {
    const body = error.responseBody.toLowerCase()
    if (
      body.includes("windsurf")
      || body.includes("message rate limit")
      || body.includes("resets in")
      || body.includes("codeium")
    ) {
      return false
    }
    // Unknown 429 — don't retry either. The cooldown mechanism handles this.
    return false
  }
  return status >= 500
}

let retryDelayOverrideMs: number | undefined

export function setWindsurfRetryDelayForTest(ms?: number): void {
  retryDelayOverrideMs = ms
}

function computeRetryDelayMs(attempt: number): number {
  if (retryDelayOverrideMs !== undefined) return retryDelayOverrideMs
  const base = FETCH_BASE_DELAY_MS * 2 ** (attempt - 1)
  const capped = Math.min(base, FETCH_MAX_DELAY_MS)
  // ±25% jitter to avoid thundering herd
  const jitter = capped * (0.75 + Math.random() * 0.5)
  return Math.round(jitter)
}

async function* decodeWindsurfFrames(
  stream: ReadableStream<Uint8Array>,
  memoryTraceId?: string,
  opts?: { onEndStream?: () => void; diagnostics?: WindsurfAttemptDiagnostics },
): AsyncIterable<Uint8Array> {
  try {
    for await (const frame of decodeConnectFrames(stream, {
      onRead: (bytes) => opts?.diagnostics?.read(bytes),
      onFirstRead: (upstreamReadBytes) => {
        updateMemoryTrace(memoryTraceId, "windsurf_first_upstream_bytes", {
          upstreamReadBytes,
        })
      },
      onFirstFrame: (upstreamFrameBytes) => {
        updateMemoryTrace(memoryTraceId, "windsurf_first_connect_frame", {
          upstreamFrameBytes,
        })
      },
      onEndStream: () => {
        updateMemoryTrace(memoryTraceId, "windsurf_end_stream_trailer", {})
        opts?.onEndStream?.()
      },
    })) {
      yield frame
    }
  } catch (error) {
    if (
      error instanceof Error
      && error.message.startsWith("Windsurf stream error")
    ) {
      const detail = error.message.slice("Windsurf stream error".length).trim()
      const separator = detail.indexOf(":")
      const classified = classifyWindsurfErrorText(
        separator !== -1 ? detail.slice(0, separator).trim() : undefined,
        separator !== -1 ? detail.slice(separator + 1).trim() : detail,
      )
      throw new WindsurfUpstreamError(classified, new Uint8Array())
    }
    throw error
  }
}

interface FetchOptions {
  connection?: ProviderConnection
  onSent?: (at: number) => void
  url: string
  headers: Record<string, string>
  body: Uint8Array
  signal?: AbortSignal
  accountLabel: string
  diagnostics?: WindsurfAttemptDiagnostics
}

export async function fetchWithRetry(opts: FetchOptions): Promise<Response> {
  let lastError: unknown
  for (let attempt = 1; attempt <= FETCH_MAX_ATTEMPTS; attempt++) {
    let response: Response
    opts.diagnostics?.enter("headers", {
      fetchAttempt: attempt,
      wireBytes: opts.body.byteLength,
    })
    try {
      const init: RequestInit = {
        method: "POST",
        headers: opts.headers,
        body: opts.body,
        signal: opts.signal,
      }
      opts.onSent?.(Date.now())
      response = await fetch(
        opts.url,
        opts.connection ? connectionFetchInit(opts.connection, init) : init,
      )
    } catch (error) {
      opts.signal?.throwIfAborted()
      if (isAbortError(error)) throw error
      // Network error (TypeError from fetch) — transient, retry
      lastError = error
      if (attempt < FETCH_MAX_ATTEMPTS) {
        const delayMs = computeRetryDelayMs(attempt)
        logger.warn(
          `[windsurf] network error for ${opts.accountLabel}, retry ${attempt}/${FETCH_MAX_ATTEMPTS - 1} in ${delayMs}ms`,
        )
        opts.diagnostics?.enter("retry_delay", {
          fetchAttempt: attempt,
          delayMs,
        })
        await sleep(delayMs, opts.signal)
        continue
      }
      throw lastError
    }

    opts.diagnostics?.enter(response.ok ? "first_output" : "error_body", {
      httpStatus: response.status,
    })
    if (response.ok) return response

    // Read body once for both retry-decision and error reporting
    const errorBody = await response.text().catch(() => "(unreadable)")
    opts.signal?.throwIfAborted()
    const httpError = new HTTPError(
      "Failed to create Windsurf chat completion",
      response,
      errorBody,
    )

    // Non-transient (4xx except 429) — return for caller to handle/classify.
    // We stash the parsed body on a clone so the caller can re-read it.
    if (!isTransientFetchError(httpError)) {
      return new Response(errorBody, {
        status: response.status,
        headers: response.headers,
      })
    }

    // Transient (5xx/429) — retry if attempts remain
    lastError = httpError
    if (attempt < FETCH_MAX_ATTEMPTS) {
      const delayMs = computeRetryDelayMs(attempt)
      logger.warn(
        `[windsurf] HTTP ${response.status} for ${opts.accountLabel}, retry ${attempt}/${FETCH_MAX_ATTEMPTS - 1} in ${delayMs}ms`,
      )
      opts.diagnostics?.enter("retry_delay", { fetchAttempt: attempt, delayMs })
      await sleep(delayMs, opts.signal)
      continue
    }
    throw lastError
  }
  throw lastError
}

// ── Streaming → OpenAI SSE ─────────────────────────────────────────────────────

type WindsurfFinishReason = "stop" | "length" | "tool_calls" | "content_filter"

function applyWindsurfStopReason(
  parsed: ChatStreamFrame,
  frame: Uint8Array,
  state: {
    finish?: "stop" | "length" | "content_filter"
    toolCallsDone: boolean
  },
): boolean {
  if (parsed.stopReason === undefined) return false
  if (parsed.stopReason === 13) {
    // STOP_REASON_ERROR: the turn failed even though the Connect stream itself
    // ended cleanly. Never let it pass as a completed response.
    throw new WindsurfUpstreamError(
      {
        kind: "server_error",
        message: "upstream stopped with STOP_REASON_ERROR",
      },
      frame,
    )
  }
  if (parsed.stopReason > 13) {
    throw new WindsurfUpstreamError(
      {
        kind: "server_error",
        message: `upstream reported unknown stop reason ${parsed.stopReason}`,
      },
      frame,
    )
  }
  if (parsed.toolCallsDone) state.toolCallsDone = true
  if (parsed.finishReason) state.finish = parsed.finishReason
  return true
}

function resolveWindsurfFinishReason(opts: {
  sawStopReason: boolean
  stopReasonFinish?: "stop" | "length" | "content_filter"
  sawToolCallFinish: boolean
  toolCount: number
  decodedDeltaCount: number
  sawEndStream: boolean
  upstreamFrameCount: number
  upstreamFrameBytes: number
  requestId: string
  model: string
}): WindsurfFinishReason {
  // A clean EOS trailer only proves the RPC completed; it says nothing about
  // whether the turn completed. Every normal upstream turn reports a field-5
  // StopReason (2/4/6/7/8/12 for text, 10 for tool calls). A stream that
  // delivered payload without one is truncated — reporting it as "stop" is
  // what used to turn half answers into response.completed.
  if (!opts.sawStopReason && opts.decodedDeltaCount > 0) {
    logger.warn("[windsurf] stream ended without a stop reason", {
      req: opts.requestId,
      model: opts.model,
      upstreamFrameCount: opts.upstreamFrameCount,
      upstreamFrameBytes: opts.upstreamFrameBytes,
      decodedDeltaCount: opts.decodedDeltaCount,
      sawEndStream: opts.sawEndStream,
    })
    throw new WindsurfUpstreamError(
      {
        kind: "server_error",
        message:
          opts.sawEndStream ?
            "upstream stream ended without a stop reason"
          : "upstream stream ended without an EOS trailer or stop reason",
      },
      new Uint8Array(),
    )
  }
  if (
    opts.stopReasonFinish === "content_filter"
    || opts.stopReasonFinish === "length"
  ) {
    return opts.stopReasonFinish
  }
  if (opts.sawToolCallFinish || opts.toolCount > 0) return "tool_calls"
  return "stop"
}

async function* streamToOpenAI(
  response: Response,
  model: string,
  cacheDebug?: WindsurfCacheDebugContext,
  memoryTraceId?: string,
  streamOpts?: {
    collect?: boolean
    diagnostics?: WindsurfAttemptDiagnostics
    sweTurn?: SweTurn
  },
): AsyncIterable<WindsurfStreamEvent> {
  const stream = response.body
  if (!stream) throw new Error("Windsurf response body is empty")

  const sweTurn = streamOpts?.sweTurn
  const previous = sweTurn?.previous
  const requestId =
    previous?.requestId ?? `chatcmpl-${randomUUID().replaceAll("-", "")}`
  // OpenAI `created` is request time, not per-token time. Hoisting saves a
  // Date.now() per delta on long streams.
  const created = previous?.created ?? Math.floor(Date.now() / 1000)
  // Non-streaming `collectChatCompletion` needs the structured `collected`
  // twin; pure streaming only forwards `data`, so skip the extra objects.
  const collect = streamOpts?.collect ?? true
  // Single place that decides whether an event carries the twin, so the
  // per-delta sites below stay free of the same ternary.
  function emitEvent(
    data: string,
    collected: WindsurfStreamEvent["collected"],
  ): WindsurfStreamEvent {
    if (collected?.content !== undefined)
      streamOpts?.diagnostics?.output("content")
    else if (
      collected?.reasoningText !== undefined
      || collected?.reasoningOpaque !== undefined
    )
      streamOpts?.diagnostics?.output("reasoning")
    else if (collected?.toolCalls !== undefined)
      streamOpts?.diagnostics?.output("tool")
    return collect ? { data, collected } : { data }
  }
  let usage: ChatStreamFrame["usage"] | undefined
  let rawUsage: WindsurfRawUsageSignals | undefined
  let finishReason: WindsurfFinishReason = "stop"
  const stopState: {
    finish?: "stop" | "length" | "content_filter"
    toolCallsDone: boolean
  } = { toolCallsDone: false }
  let sawStopReason = false
  let sawStopPattern = false
  let sawOtherStopReason = false
  let currentToolCallIndex = -1
  const toolIdToIndex = new Map<string, number>()
  const toolArguments = new Map<number, string>()
  let lastToolCallId: string | undefined
  let upstreamFrameCount = 0
  let upstreamFrameBytes = 0
  let decodedDeltaCount = 0
  let nextCheckpointBytes = 1024 * 1024
  const thinkingSignatures = new WindsurfThinkingSignatures()
  const replyBuf = new BoundedText()
  const reasoningBuf = new BoundedText()
  const signatureBuf = new BoundedText()
  const captureFirstSweReasoning = Boolean(sweTurn && !previous)

  // Hoisted: this is checked once per stream, not once per frame.
  const debugLogging = isDebugLoggingEnabled()

  updateMemoryTrace(memoryTraceId, "windsurf_stream_decode_start", {
    provider: "windsurf",
  })

  let sawEndStream = false
  for await (const frame of decodeWindsurfFrames(stream, memoryTraceId, {
    diagnostics: streamOpts?.diagnostics,
    onEndStream: () => {
      sawEndStream = true
      streamOpts?.diagnostics?.endStream()
    },
  })) {
    upstreamFrameCount += 1
    upstreamFrameBytes += frame.byteLength
    streamOpts?.diagnostics?.frame(frame.byteLength)
    const classified = classifyWindsurfFrameError(frame)
    if (classified) throw new WindsurfUpstreamError(classified, frame)

    const parsed = parseChatStreamFrame(frame)
    if (parsed.stopReason !== undefined) {
      if (parsed.stopReason === 2) sawStopPattern = true
      else sawOtherStopReason = true
      streamOpts?.diagnostics?.stop(parsed.stopReason)
    }
    decodedDeltaCount += parsed.deltas.length
    if (
      upstreamFrameCount % 256 === 0
      || upstreamFrameBytes >= nextCheckpointBytes
    ) {
      updateMemoryTrace(memoryTraceId, "windsurf_stream_decode", {
        upstreamFrameCount,
        upstreamFrameBytes,
        decodedDeltaCount,
      })
      nextCheckpointBytes = upstreamFrameBytes + 1024 * 1024
    }
    const rawFrame = parsed.rawUsage
    if (rawFrame) {
      rawUsage = mergeRawUsageSignals(rawUsage, rawFrame)
      // Per-frame: only build the meta object when it will actually be logged.
      if (debugLogging) {
        logger.debug("[windsurf] cache raw frame", {
          req: requestId,
          model,
          ...cacheDebug,
          raw: rawFrame,
          parsedUsage: parsed.usage,
        })
      }
    }

    for (const delta of parsed.deltas) {
      thinkingSignatures.accept(delta.kind, "text" in delta ? delta.text : "")
      switch (delta.kind) {
        case "content": {
          replyBuf.append(delta.text)
          yield emitEvent(
            chunkFromText({
              requestId,
              model,
              text: delta.text,
              field: "content",
              created,
            }),
            { content: delta.text },
          )
          break
        }
        case "reasoning_text": {
          if (captureFirstSweReasoning) reasoningBuf.append(delta.text)
          yield emitEvent(
            chunkFromText({
              requestId,
              model,
              text: delta.text,
              field: "reasoning_text",
              created,
            }),
            { reasoningText: delta.text },
          )
          break
        }
        case "reasoning_signature": {
          if (captureFirstSweReasoning) signatureBuf.append(delta.text)
          yield emitEvent(
            chunkFromText({
              requestId,
              model,
              text: delta.text,
              field: "reasoning_opaque",
              created,
            }),
            { reasoningOpaque: delta.text },
          )
          break
        }
        case "tool_call_init": {
          lastToolCallId = delta.callId
          // Windsurf repeats call metadata with cumulative argument snapshots.
          if (toolIdToIndex.has(delta.callId)) break
          currentToolCallIndex++
          toolIdToIndex.set(delta.callId, currentToolCallIndex)
          yield emitEvent(
            chunkFromToolCallInit({
              requestId,
              model,
              toolIndex: currentToolCallIndex,
              callId: delta.callId,
              toolName: delta.toolName,
              created,
            }),
            {
              toolCalls: [
                {
                  index: currentToolCallIndex,
                  id: delta.callId,
                  function: { name: delta.toolName, arguments: "" },
                },
              ],
            },
          )
          break
        }
        case "tool_call_args": {
          if (currentToolCallIndex < 0 || !lastToolCallId) break
          const routeKey = delta.callId ?? lastToolCallId
          const toolIndex = toolIdToIndex.get(routeKey)
          if (toolIndex === undefined) break
          lastToolCallId = routeKey
          const previous = toolArguments.get(toolIndex) ?? ""
          const args =
            delta.args.startsWith(previous) ?
              delta.args.slice(previous.length)
            : delta.args
          if (!args) break
          toolArguments.set(toolIndex, previous + args)
          yield emitEvent(
            chunkFromToolCallArgs({
              requestId,
              model,
              toolIndex,
              args,
              created,
            }),
            {
              toolCalls: [{ index: toolIndex, function: { arguments: args } }],
            },
          )
          break
        }
        default: {
          break
        }
      }
    }

    if (applyWindsurfStopReason(parsed, frame, stopState)) sawStopReason = true
    if (parsed.usage) {
      if (debugLogging) {
        logger.debug("usage frame incoming", {
          req: requestId,
          model,
          provider: "windsurf",
          usage: parsed.usage,
        })
      }
      if (usage) {
        usage = mergeWindsurfUsageFrames(usage, parsed.usage, rawFrame)
        if (debugLogging) {
          logger.debug("usage frame merged", {
            req: requestId,
            model,
            provider: "windsurf",
            usage,
          })
        }
      } else {
        usage = parsed.usage
      }
    }
  }

  finishReason = resolveWindsurfFinishReason({
    sawStopReason,
    stopReasonFinish: stopState.finish,
    sawToolCallFinish: stopState.toolCallsDone,
    toolCount: toolIdToIndex.size,
    decodedDeltaCount,
    sawEndStream,
    upstreamFrameCount,
    upstreamFrameBytes,
    requestId,
    model,
  })

  thinkingSignatures.accept("end")
  updateMemoryTrace(memoryTraceId, "windsurf_stream_decoded", {
    upstreamFrameCount,
    upstreamFrameBytes,
    decodedDeltaCount,
    sawEndStream,
  })
  if (!sawEndStream) {
    // Observability first (CPA parity throws here). Upstream should always
    // terminate with an EOS trailer; log when it does not so premature-EOF
    // truncations become visible before enforcing a hard failure.
    logger.warn("[windsurf] stream ended without EOS trailer", {
      req: requestId,
      model,
      upstreamFrameCount,
      upstreamFrameBytes,
      decodedDeltaCount,
    })
  }
  if (debugLogging) logFinalUsage(requestId, model, usage, rawUsage, cacheDebug)
  if (previous) usage = sumSweUsage(previous.usage, usage)
  else if (sweTurn) {
    planSweContinuation(sweTurn, {
      requestId,
      created,
      text: replyBuf.value(),
      reasoningText: reasoningBuf.valueOrUndefined(),
      reasoningSignature: signatureBuf.valueOrUndefined(),
      usage,
      finishReason,
      stopPatternOnly: sawStopPattern && !sawOtherStopReason,
      sawEndStream,
      onSkip:
        debugLogging ?
          (reason) =>
            logger.debug("[windsurf] swe continuation skipped", {
              req: requestId,
              model,
              reason,
            })
        : undefined,
    })
    if (sweTurn.next) return
  }
  if (cacheDebug && sawEndStream)
    thinkingSignatures.rememberReply(
      cacheDebug.cascadeId,
      cacheDebug.requestModel ?? model,
      [...toolIdToIndex.keys()],
      replyBuf.value(),
    )
  const doneData = doneChunk({ requestId, model, finishReason, usage, created })
  yield emitEvent(doneData, {
    finishReason,
    ...(usage && { usage: toOpenAIChunkUsage(usage) }),
  })
  yield { data: "[DONE]" }
}

class BoundedText {
  private text = ""
  private overflow = false

  append(chunk: string): void {
    if (this.overflow) return
    if (this.text.length + chunk.length <= 1024 * 1024) this.text += chunk
    else this.overflow = true
  }

  value(): string {
    return this.overflow ? "" : this.text
  }

  valueOrUndefined(): string | undefined {
    return this.overflow || !this.text ? undefined : this.text
  }
}

function maybeRewriteWindsurfContextError(opts: {
  error: WindsurfUpstreamError
  connection: ProviderConnection
  publicModel: string
  requestModel: string
  estimatedTokens: number
}): WindsurfUpstreamError {
  const { error, connection, publicModel, requestModel, estimatedTokens } = opts
  const mapping = connection.models?.find(
    (entry) =>
      entry.publicId === publicModel || entry.upstreamId === requestModel,
  )
  const window = Number(
    mapping?.metadata?.contextWindow
      ?? state.models?.data.find((entry) => entry.id === publicModel)
        ?.capabilities.limits?.max_context_window_tokens
      ?? 0,
  )
  if (window > 0 && estimatedTokens >= window / 2) {
    return new WindsurfUpstreamError(
      {
        kind: "invalid_request",
        code: "invalid_argument",
        message: `input is too long for the model's context: about ${estimatedTokens} tokens or more, for ${requestModel}'s window of ${window}; compact the conversation. ${error.message}`,
      },
      error.rawFrame,
    )
  }
  return error
}

function sweFallbackDoneEvent(
  previous: NonNullable<SweTurn["previous"]>,
  model: string,
  collect: boolean,
): WindsurfStreamEvent {
  const usage = previous.usage
  const data = doneChunk({
    requestId: previous.requestId,
    model,
    finishReason: "stop",
    usage,
    created: previous.created,
  })
  if (!collect) return { data }
  return {
    data,
    collected: {
      finishReason: "stop",
      ...(usage && { usage: toOpenAIChunkUsage(usage) }),
    },
  }
}

type WindsurfUsage = NonNullable<ChatStreamFrame["usage"]>

function logFinalUsage(
  req: string,
  model: string,
  usage?: WindsurfUsage,
  rawUsage?: WindsurfRawUsageSignals,
  cacheDebug?: WindsurfCacheDebugContext,
) {
  logger.debug("usage final", { req, model, provider: "windsurf", usage })
  if (!cacheDebug) return
  logger.debug("[windsurf] cache summary", {
    req,
    model,
    ...cacheDebug,
    rawUsage,
    parsedUsage: usage,
    cacheHitPct:
      usage && usage.prompt_tokens > 0 ?
        Math.round(
          ((usage.cache_read_tokens ?? 0) / usage.prompt_tokens) * 1000,
        ) / 10
      : null,
  })
}

/**
 * Merge usage values according to protobuf field presence. A field[28] frame
 * may carry input/cache metrics but omit output_tokens; its parsed zero is a
 * placeholder, not an instruction to erase completion usage from an earlier
 * frame. Explicit zero values remain authoritative when the protobuf field was
 * actually present.
 */
export function mergeWindsurfUsageFrames(
  previous: WindsurfUsage,
  incoming: WindsurfUsage,
  rawFrame: WindsurfRawUsageSignals | undefined,
): WindsurfUsage {
  const hasPrompt =
    rawFrame === undefined ?
      incoming.prompt_tokens !== 0
    : rawFrame.field7?.f2 !== undefined
      || rawFrame.field28?.inputTokens !== undefined
      || rawFrame.field28?.cachedInputTokens !== undefined
  const hasCompletion =
    rawFrame === undefined ?
      incoming.completion_tokens !== 0
    : rawFrame.field7?.f3 !== undefined
      || rawFrame.field28?.outputTokens !== undefined
  const promptTokens =
    hasPrompt ? incoming.prompt_tokens : previous.prompt_tokens
  const completionTokens =
    hasCompletion ? incoming.completion_tokens : previous.completion_tokens
  const cacheWriteTokens = Math.max(
    previous.cache_write_tokens ?? 0,
    incoming.cache_write_tokens ?? 0,
  )

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    cached_tokens: Math.max(incoming.cached_tokens, previous.cached_tokens),
    cache_read_tokens: Math.max(
      incoming.cache_read_tokens ?? 0,
      previous.cache_read_tokens ?? 0,
    ),
    ...((
      previous.cache_write_tokens !== undefined
      || incoming.cache_write_tokens !== undefined
    ) ?
      { cache_write_tokens: cacheWriteTokens }
    : {}),
  }
}

// ── Entry point ────────────────────────────────────────────────────────────────

function assertNoRemoteImageUrls(payload: ChatCompletionsPayload): void {
  if (
    payload.messages.some(
      (message) =>
        Array.isArray(message.content)
        && message.content.some(
          (part) =>
            part.type === "image_url"
            && !part.image_url.url.startsWith("data:"),
        ),
    )
  ) {
    throw new LocalPayloadUnsupportedError(
      "Devin does not support URL images; send base64 image blocks instead.",
    )
  }
}

export async function createWindsurfChatCompletionsOnce(
  {
    connection,
    credential,
    messagesPayload,
  }: {
    connection: ProviderConnection
    credential: ApiCredential
    messagesPayload?: AnthropicMessagesPayload
  },
  payload: ChatCompletionsPayload,
  signal?: AbortSignal,
  ctx?: RequestExecutionContext,
): Promise<AsyncIterable<CopilotStreamEvent> | ChatCompletionResponse> {
  // Messages may fall back to this Chat endpoint after native preflight fails.
  assertNoRemoteImageUrls(payload)
  if (
    payload.response_format?.type === "json_object"
    || payload.response_format?.type === "json_schema"
  ) {
    return createWindsurfStructuredOutput(
      payload,
      async (nativePayload) =>
        (await createWindsurfChatCompletionsOnce(
          {
            connection,
            credential,
            messagesPayload:
              messagesPayload ?
                {
                  ...messagesPayload,
                  tools: nativePayload.tools?.map((tool) => ({
                    name: tool.function.name,
                    description: tool.function.description,
                    input_schema: tool.function.parameters ?? {},
                  })),
                  tool_choice:
                    (
                      nativePayload.tool_choice
                      && typeof nativePayload.tool_choice === "object"
                    ) ?
                      {
                        type: "tool",
                        name: nativePayload.tool_choice.function.name,
                      }
                    : { type: "auto" },
                }
              : undefined,
          },
          nativePayload,
          signal,
          ctx,
        )) as ChatCompletionResponse,
    )
  }
  const settings = resolveWindsurfRuntimeSettings(connection, credential)
  if (!settings) {
    throw new Error(
      `Windsurf settings missing for connection "${connection.name}"`,
    )
  }

  const apiKey = settings.apiKey
  if (!apiKey) {
    throw new Error(
      `Windsurf API key missing for connection "${connection.name}"`,
    )
  }

  // Pre-check connection cooldown: skip the rate-limiter gate + request
  // build if WindSurf already returned a 3h cooldown. This avoids
  // wasting client wait time and prevents unnecessary messages from
  // counting toward the quota while the cooldown is still active.
  const cooldownSeconds = getRemainingCooldownSeconds(connection.id)
  if (cooldownSeconds > 0) {
    throw new WindsurfUpstreamError(
      {
        kind: "rate_limited",
        retryAfterMs: cooldownSeconds * 1000,
        message: `Account cooldown active. Try again in ${cooldownSeconds}s.`,
      },
      new Uint8Array(),
    )
  }

  const model = canonicalNativeModelId(payload.model)
  const requestModel = resolveWindsurfRequestModel(
    connection,
    payload.model,
    payload.reasoning_effort,
  )
  // Route-target logs the head default upstream; overwrite with the SKU
  // actually selected by reasoning_effort so usage stats attribute correctly.
  if (ctx?.c) {
    patchRequestLog(ctx.c, { modelUpstream: requestModel })
  }
  const releaseAccountRequest = beginWindsurfAccountRequest({
    accountId: connection.id,
    accountLabel: connection.name,
    model,
    streaming: Boolean(payload.stream),
    memoryTraceId: ctx?.memoryTraceId,
  })
  const firstFrameTimeoutMs = getWindsurfFirstFrameTimeoutMs()
  const firstFrameRetries = getWindsurfFirstFrameRetries()
  let streamOwnsRelease = false
  // Per-session turn ordinal (field 15.2) is consumed once per logical turn:
  // same-turn retries reuse the first attempt's index instead of advancing
  // the counter with an identical payload.
  let attemptTurnIndex: number | undefined
  let unsigned = false
  let encoded = { signedThinking: false, estimatedTokens: 0 }
  const requestId = currentLogContext()?.req ?? randomUUID()

  try {
    for (let attemptNumber = 1; ; attemptNumber++) {
      let attempt: WindsurfAttempt | undefined
      const diagnosticContext = {
        requestId,
        accountId: connection.id,
        model: requestModel,
        streaming: Boolean(payload.stream),
      }
      let diagnostics = new WindsurfAttemptDiagnostics({
        ...diagnosticContext,
        attempt: attemptNumber,
      })
      const abort = new AbortController()
      const attemptSignal =
        signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
      try {
        const waitStartedAt = Date.now()
        // Start auth/fetch lazily inside the first next(), so the deadline also
        // covers requests that never receive HTTP headers.
        const source: AsyncIterable<CopilotStreamEvent> = {
          async *[Symbol.asyncIterator]() {
            let outcome = "cancelled"
            try {
              let sweTurn: SweTurn | undefined =
                isSweContinuationEnabled() && /^swe-\d/i.test(requestModel) ?
                  { payload, messagesPayload }
                : undefined
              for (;;) {
                let emittedContinuationEvent = false
                try {
                  attempt = await createWindsurfAttempt({
                    connection,
                    payload: sweTurn?.payload ?? payload,
                    messagesPayload:
                      sweTurn?.messagesPayload ?? messagesPayload,
                    sweTurn,
                    unsigned,
                    onEncoded: (metrics) => {
                      encoded = metrics
                      attemptTurnIndex ??= metrics.turnIndex
                    },
                    signal: attemptSignal,
                    ctx,
                    settings: { apiKey, baseUrl: settings.baseUrl },
                    model,
                    requestModel,
                    diagnostics,
                    turnIndex: sweTurn?.previous ? undefined : attemptTurnIndex,
                    fetcher: fetchWithRetry,
                    streamFactory: streamToOpenAI,
                  })
                  attemptTurnIndex ??= attempt.turnIndex
                  for await (const event of attempt.stream) {
                    if (sweTurn?.previous) emittedContinuationEvent = true
                    // SSE consumers may close the iterator as soon as DONE arrives.
                    if (event.data === "[DONE]") outcome = "completed"
                    yield event
                  }
                } catch (error) {
                  if (
                    sweTurn?.previous
                    && !emittedContinuationEvent
                    && !signal?.aborted
                  ) {
                    attempt?.dispose()
                    diagnostics.log(
                      "warn",
                      "SWE continuation failed before output; finishing first turn",
                      {
                        error:
                          error instanceof Error ?
                            error.message
                          : String(error),
                      },
                    )
                    yield sweFallbackDoneEvent(
                      sweTurn.previous,
                      model,
                      !payload.stream || ctx?.collectChatStreamTwin === true,
                    )
                    yield { data: "[DONE]" }
                    outcome = "completed"
                    break
                  }
                  throw error
                }
                if (!sweTurn?.next) break
                attempt.dispose()
                attemptSignal.throwIfAborted()
                diagnostics.log("info", "resuming unfinished SWE tool turn")
                diagnostics.log("info", "request finished", {
                  outcome: "continued",
                })
                diagnostics = new WindsurfAttemptDiagnostics({
                  ...diagnosticContext,
                  attempt: attemptNumber,
                  continuation: 1,
                })
                sweTurn = sweTurn.next
              }
              outcome = "completed"
            } catch (error) {
              outcome =
                abort.signal.aborted ? "timeout"
                : attemptSignal.aborted ? "cancelled"
                : "error"
              throw error
            } finally {
              diagnostics.log("info", "request finished", { outcome })
            }
          },
        }
        const primed = await primeWindsurfStream(source, {
          timeoutMs: firstFrameTimeoutMs,
          idleTimeoutMs: getWindsurfStreamIdleTimeoutMs(),
          lastActivityAt: () => diagnostics.lastUpstreamReadAt(),
          progressTimeoutMs: getWindsurfStreamProgressTimeoutMs(),
          onTimeout: (error) => {
            diagnostics.log("warn", "deadline exceeded", {
              deadline:
                error instanceof WindsurfFirstFrameTimeoutError ?
                  "before_first_output"
                : "stream_idle",
              timeoutMs: error.timeoutMs,
            })
            abort.abort(error)
          },
        })
        updateMemoryTrace(ctx?.memoryTraceId, "windsurf_first_output_ready", {
          firstFrameWaitMs: Date.now() - waitStartedAt,
          firstFrameTimeoutMs,
          firstFrameAttempt: attemptNumber,
        })

        if (payload.stream) {
          streamOwnsRelease = true
          return withWindsurfStreamCleanup(
            primed,
            () => {
              attempt?.dispose()
              releaseAccountRequest()
            },
            (error) => {
              if (attempt) invalidateWindsurfAttemptAuthOnError(error, attempt)
            },
          )
        }

        try {
          return await collectChatCompletion(primed, model, ctx?.memoryTraceId)
        } finally {
          attempt?.dispose()
        }
      } catch (error) {
        attempt?.dispose()
        if (attempt) invalidateWindsurfAttemptAuthOnError(error, attempt)
        if (
          error instanceof WindsurfUpstreamError
          && error.code === "invalid_argument"
          && !signal?.aborted
        ) {
          if (!unsigned && encoded.signedThinking) {
            unsigned = true
            logger.warn(
              "[windsurf] rejected thinking signature; retrying once without historical reasoning",
              { accountId: connection.id, model: requestModel },
            )
            continue
          }
          throw maybeRewriteWindsurfContextError({
            error,
            connection,
            publicModel: payload.model,
            requestModel,
            estimatedTokens: encoded.estimatedTokens,
          })
        }
        if (
          error instanceof WindsurfFirstFrameTimeoutError
          && attemptNumber <= firstFrameRetries
        ) {
          logger.warn("[windsurf] first frame timeout; retrying account", {
            accountId: connection.id,
            accountLabel: connection.name,
            model,
            timeoutMs: error.timeoutMs,
            retry: attemptNumber,
            maxRetries: firstFrameRetries,
          })
          updateMemoryTrace(ctx?.memoryTraceId, "windsurf_first_output_retry", {
            firstFrameTimeoutMs: error.timeoutMs,
            firstFrameAttempt: attemptNumber,
            firstFrameRetries,
          })
          continue
        }
        throw error
      }
    }
  } finally {
    if (!streamOwnsRelease) releaseAccountRequest()
  }
}
