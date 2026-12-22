import type { Context } from "hono"

import type { RequestAdmission } from "~/lib/request-admission"

import { HTTPError } from "~/lib/error"
import {
  extractUpstreamErrorMessage,
  resolveRetryableCode,
} from "~/lib/error-builder"
import { logger } from "~/lib/logger"
import { endMemoryTrace, updateMemoryTrace } from "~/lib/memory-diagnostics"
import { getKnownRouteErrorDetails } from "~/lib/request-lifecycle"
import {
  beginStreamLog,
  finishRequestLog,
  markStreamTerminal,
  markTraceFirstOutput,
  patchRequestLog,
  recordTraceError,
} from "~/lib/request-log"
import { handleSseStream, writeSseEvent, type SSEStream } from "~/lib/sse"
import { state } from "~/lib/state"
import { computeStreamingTiming } from "~/lib/timing"
import { markPerformanceDispatch } from "~/lib/request-performance"
import { applyUsageIdentity, recordUsage } from "~/lib/usage"
import { isChatCompletionResponse } from "~/lib/utils"
import {
  type ChatCompletionChunk,
  type ChatCompletionResponse,
  type ChatCompletionsPayload,
} from "~/services/protocols/chat/types"
import { dispatchChatCompletions } from "~/services/dispatch/chat-completions"
import type { ChatDispatchResult } from "~/services/dispatch/chat-completions"

import { handleNonStreamingResponse } from "./non-streaming"
import { normalizeChunk } from "./normalize"
import { recordStreamingUsage, type UsageInfo } from "./usage"

type CopilotStream = AsyncIterable<{ data?: string }>
type CachedModel = NonNullable<typeof state.models>["data"][number]

interface HandleChatStreamingResponseOptions {
  c: Context
  response: CopilotStream
  estimatedInputTokens: number
  memoryTraceId: string
  streamStartTs?: number
}

interface ChatSsePumpOptions {
  c: Context
  source: ChatCompletionResponse | CopilotStream
  accountId: string | undefined
  model: string | undefined
  estimatedInputTokens: number
  memoryTraceId: string
  streamStart: number
  signal: AbortSignal | undefined
  /** Provider trace emitted once the SSE callback is open. */
  onOpen?: (streaming: boolean) => void
  /**
   * Terminal error handling owned by the entry point that has an error-frame
   * contract. Return `true` when the error is fully handled (the shared
   * bookkeeping still runs), `false` to rethrow it after handling.
   */
  onStreamError?: (stream: SSEStream, error: unknown) => Promise<boolean>
}

/**
 * Shared SSE pump for chat completions. Both entry points use it: a client
 * requested stream, and a non-stream request whose upstream answered with a
 * stream. It owns frame forwarding, the `[DONE]` terminator, usage accounting
 * and abort bookkeeping; entry points only supply the divergent provider trace
 * and terminal error-frame handling.
 */
function runChatSsePump(options: ChatSsePumpOptions) {
  const {
    c,
    source,
    accountId,
    model,
    estimatedInputTokens,
    memoryTraceId,
    streamStart,
    signal,
  } = options

  let lastUsage: UsageInfo | undefined
  let usageRecorded = false
  let firstChunkTs: number | undefined
  let downstreamCommitted = false
  let lastFinishReason: string | undefined
  /**
   * The upstream sent its `[DONE]` terminator.
   *
   * A stream that ends without it was cut short. Some upstreams close the
   * connection instead of answering with it, so a missing terminator alone
   * does not mean a truncated turn — a finish reason does.
   */
  let sawUpstreamDone = false
  let outputObserved = false

  beginStreamLog(c)
  return handleSseStream(
    c,
    async (stream) => {
      let outcome = "completed"
      try {
        updateMemoryTrace(memoryTraceId, "chat_sse_open")

        // A non-stream request can still receive a response object when the
        // adapter aggregates upstream. Emit it as the single event of this SSE
        // response instead of iterating a non-iterable.
        if (isChatCompletionResponse(source)) {
          options.onOpen?.(false)
          lastFinishReason = source.choices[0]?.finish_reason ?? undefined
          outputObserved = Boolean(source.choices[0]?.message)
          handleNonStreamingResponse(
            c,
            source,
            estimatedInputTokens,
            Date.now() - streamStart,
          )
          await writeSseEvent(stream, JSON.stringify(source))
          usageRecorded = true
          updateMemoryTrace(memoryTraceId, "chat_downstream_committed", {
            responseMode: "non_streaming",
          })
          // 单发 JSON 也是这条 SSE 响应的唯一事件，终止帧照旧。
          try {
            await writeSseEvent(stream, "[DONE]")
          } catch {
            // 客户端已经断开：终止帧没有落点。
          }
          return
        }

        options.onOpen?.(true)
        for await (const rawEvent of source) {
          if (rawEvent.data === "[DONE]") {
            sawUpstreamDone = true
            break
          }
          if (!rawEvent.data) {
            continue
          }

          const chunk = JSON.parse(rawEvent.data) as ChatCompletionChunk
          const isOutput = hasChatChunkOutput(chunk)
          outputObserved ||= isOutput
          if (isOutput && !firstChunkTs) {
            firstChunkTs = Date.now()
            updateMemoryTrace(memoryTraceId, "chat_first_chunk")
            markTraceFirstOutput(c, firstChunkTs - streamStart)
          }
          if (logger.level >= 4) {
            logger.debug("Streaming raw event:", JSON.stringify(rawEvent))
          }
          if (
            chunk.usage
            && (!lastUsage
              || lastUsage.usage_status === "pending"
              || chunk.usage.usage_status !== "pending")
          ) {
            lastUsage = chunk.usage
          }
          // `choices` is typed as required but some upstreams omit it on
          // usage-only / filter chunks — same reason `normalizeChunk` guards it.

          const chunkFinishReason = chunk.choices?.find(
            (c) => c.finish_reason,
          )?.finish_reason
          if (chunkFinishReason) {
            lastFinishReason = chunkFinishReason
          }
          const normalized = normalizeChunk(chunk)
          await writeSseEvent(
            stream,
            normalized === chunk ? rawEvent.data : JSON.stringify(normalized),
            undefined,
            chunk,
          )
          if (!downstreamCommitted) {
            downstreamCommitted = true
            updateMemoryTrace(memoryTraceId, "chat_downstream_committed", {
              responseMode: "streaming",
            })
          }
        }
        // An upstream that ends without a finish reason and without its
        // `[DONE]` cut the turn short (it closed the connection mid-answer).
        // Sending `[DONE]` anyway tells the client the answer is complete, and
        // the client keeps a truncated answer as if it were whole. So the
        // turn ends as an error frame instead: the client sees that the
        // answer is incomplete and can retry.
        const truncated =
          !lastFinishReason && !sawUpstreamDone && outputObserved
        if (truncated) {
          const errorMessage =
            "Upstream stream ended before the answer was complete"
          await writeSseEvent(
            stream,
            JSON.stringify({
              error: {
                message: errorMessage,
                type: "upstream_error",
                code: "upstream_stream_incomplete",
                status: 502,
              },
            }),
            // Emitted under `event: error` so strict SSE parsers (ZCode scans
            // for it) see it as the failure it is.
            "error",
          )
          outcome = "incomplete"
        } else if (!signal?.aborted) {
          // OpenAI SSE 契约的显式终止帧：上游的 [DONE] 在上面被消费成 break，
          // 不会原样出现在我们的流里。不带它时严格 SDK（等终止帧才能释放
          // EventSource）只能干挂 EOF。
          try {
            await writeSseEvent(stream, "[DONE]")
          } catch {
            // 客户端已经断开：终止帧没有落点，上游数据完整无后续。
          }
        }
      } catch (error) {
        outcome = signalOutcome(signal)
        recordTraceError(c, error)
        if (
          options.onStreamError
          && (await options.onStreamError(stream, error))
        ) {
          return
        }
        throw error
      } finally {
        // ACP can end iteration normally on cancellation, without AbortError.
        // A received finish reason still wins over a subsequent disconnect.
        const aborted = signal?.aborted && !lastFinishReason
        if (aborted) outcome = "aborted"
        markStreamTerminal(
          c,
          aborted ? "client_abort"
          : lastFinishReason ? "finish_reason"
          : "missing",
          aborted ? "cancelled"
          : lastFinishReason ? "success"
          : "incomplete",
          outputObserved,
        )
        if (!usageRecorded) {
          usageRecorded = recordStreamingUsage({
            c,
            accountId,
            model,
            lastUsage,
            // Keep reported/native billing, but do not charge an estimate
            // for a cancelled request whose upstream usage is unavailable.
            estimatedInputTokens: aborted ? 0 : estimatedInputTokens,
            timing: computeStreamingTiming(
              streamStart,
              firstChunkTs,
              lastUsage?.completion_tokens ?? 0,
            ),
            finishReason: lastFinishReason ?? (aborted ? "aborted" : undefined),
          })
        }
        endMemoryTrace(memoryTraceId, outcome)
      }
    },
    {
      onAbort: () => {
        markStreamTerminal(c, "client_abort", "cancelled", outputObserved)
        // `run`'s `finally` has already executed by the time an abort reaches
        // this handler — the exception passes through it on the way out — so
        // this is the second attempt at the same request. Without the guard an
        // upstream that reports usage on every chunk gets billed twice for any
        // stream the client disconnects from.
        if (usageRecorded) return
        usageRecorded = recordStreamingUsage({
          c,
          accountId,
          model,
          lastUsage,
          estimatedInputTokens: 0,
          timing: computeStreamingTiming(
            streamStart,
            firstChunkTs,
            lastUsage?.completion_tokens ?? 0,
          ),
          finishReason: lastFinishReason ?? "aborted",
        })
      },
      onFinally: () => finishRequestLog(c),
    },
  )
}

export function handleStreamingResponse(
  options: HandleChatStreamingResponseOptions,
) {
  const { c, response, estimatedInputTokens, memoryTraceId, streamStartTs } =
    options
  logger.debug("Streaming response")
  const model = c.get("model")
  const accountId = c.get("accountId")

  // Guard: if the upstream returned a non-iterable object (e.g. an error
  // body without a `choices` field that failed isChatCompletionResponse),
  // surface it as an explicit error instead of crashing with
  // "undefined is not a function" on `for await`.
  const respAny = response as unknown as
    | AsyncIterable<unknown>
    | { [Symbol.asyncIterator]?: unknown }
    | null
    | undefined
  if (
    respAny === null
    || typeof respAny === "undefined"
    || typeof respAny[Symbol.asyncIterator] !== "function"
  ) {
    const body =
      typeof response === "object" ? JSON.stringify(response) : String(response)
    logger.error(
      `Upstream returned a non-iterable response in non-stream path: ${body.slice(0, 500)}`,
    )
    // The request consumed an upstream call and produced no stream, so it still
    // needs a usage row — otherwise this failure mode is invisible in the logs,
    // which is the symptom the guard exists to make diagnosable.
    if (model && accountId) {
      recordUsage({
        c,
        accountId,
        model,
        promptTokens: estimatedInputTokens,
        completionTokens: 0,
        totalTokens: estimatedInputTokens,
        tps: 0,
        streaming: false,
        finishReason: "upstream_error",
      })
    }
    endMemoryTrace(memoryTraceId, "error")
    // The upstream body stays in the log only. It is an arbitrary third-party
    // payload — echoing it downstream forwards whatever the upstream chose to
    // put in it (internal endpoints, credential fragments in error text) to a
    // client that cannot act on it anyway.
    return c.json(
      {
        error: {
          message:
            "Upstream returned an unexpected response format (no choices and not a stream). See server logs for details.",
          type: "upstream_response_error",
        },
      },
      502,
    )
  }

  return runChatSsePump({
    c,
    source: response,
    accountId,
    model,
    estimatedInputTokens,
    memoryTraceId,
    streamStart: streamStartTs ?? Date.now(),
    signal: c.req.raw.signal,
  })
}

interface StreamingCompletionOptions {
  payload: ChatCompletionsPayload
  admission: RequestAdmission
  signal: AbortSignal | undefined
  selectedModel: CachedModel | undefined
  estimatedInputTokens: number
  memoryTraceId: string
}

export async function handleStreamingCompletion(
  c: Context,
  options: StreamingCompletionOptions,
) {
  const { payload, admission, signal, estimatedInputTokens, memoryTraceId } =
    options
  const model = payload.model
  let accountId: string | undefined

  // Phase 1: dispatch BEFORE the downstream SSE response exists. Any failure
  // here (e.g. an upstream 429 concurrency rejection before the first chunk)
  // still has a free choice of HTTP status, so it propagates to the route
  // error path with the real status + Retry-After headers. Previously dispatch
  // ran inside the SSE callback after `: connected` had already committed a
  // 200, downgrading every pre-first-chunk failure to `200 + event: error`
  // (no Retry-After ever reaches header-reading clients).
  updateMemoryTrace(memoryTraceId, "chat_dispatch_start")
  let result: ChatDispatchResult
  const dispatchStart = Date.now()
  markPerformanceDispatch(c)
  try {
    result = await dispatchChatCompletions(payload, admission, signal, c, {
      forwardedHeaders: extractChatForwardedHeaders(c),
      memoryTraceId,
    })
  } catch (error) {
    recordTraceError(c, error)
    endMemoryTrace(memoryTraceId, signalOutcome(signal))
    throw error
  }
  accountId = result.accountId
  applyUsageIdentity(c, result.identity)
  c.set("accountId", accountId)
  c.set("model", model)
  patchRequestLog(c, { streaming: true })

  // TTFT is measured from before the upstream dispatch, not from when the
  // downstream SSE callback opens. Dispatch runs before the SSE response
  // exists (Phase 1), so capturing the clock inside the callback would only
  // measure downstream-open → first chunk and report a near-zero latency.
  return runChatSsePump({
    c,
    source: result.response,
    accountId,
    model,
    estimatedInputTokens,
    memoryTraceId,
    streamStart: dispatchStart,
    signal,
    onOpen: (streaming) => {
      updateMemoryTrace(memoryTraceId, "chat_provider_response_open", {
        provider: result.identity.provider,
        streaming,
      })
    },
    onStreamError: async (stream, error) => {
      logger.error("Streaming error:", error)
      const knownError = getKnownRouteErrorDetails(error, "rate_limit_error")
      if (knownError?.status === 499) {
        return true
      }
      const errorMessage =
        knownError?.message ?? extractUpstreamErrorMessage(error)
      const errorType =
        knownError?.type
        ?? (error instanceof HTTPError && error.response.status === 429 ?
          "rate_limit_error"
        : "error")
      // A numeric, status-like code lets downstream one-shot clients (ZCode,
      // opencode, OpenAI SDKs) classify the failure. `>=500` (and 429)
      // signals a retryable upstream error; without it, providers that only
      // stream a 200 + inline error frame (CodeBuddy, etc.) surface as a
      // non-retryable parse error.
      const errorCode = resolveRetryableCode(error)
      await writeSseEvent(
        stream,
        JSON.stringify({
          error: {
            message: errorMessage,
            type: errorType,
            code: errorCode,
            status: errorCode,
          },
        }),
        // Emit under `event: error` so strict SSE parsers (ZCode scans
        // `event: error` frames; opencode decodes the JSON event) treat this
        // as a terminal error instead of an opaque data frame.
        "error",
      )
      return false
    },
  })
}

/**
 * Extracts session-related headers from the incoming request for forwarding
 * to upstream providers. Different providers use different session header
 * conventions:
 * - Antigravity/Gemini: `session_id`, `x-antigravity-session-id`
 * - Windsurf: `x-windsurf-session-id`, `session_id`
 * - xAI: `x-grok-conv-id`
 * - Claude (via chat→messages translation): `x-claude-code-session-id`
 * - Generic clients (ZCode sends `x-session-id` per conversation): `x-session-id`
 */
export function extractChatForwardedHeaders(
  c: Context,
): Record<string, string | undefined> {
  return {
    session_id: c.req.header("session_id") ?? c.req.header("session-id"),
    "x-session-id": c.req.header("x-session-id"),
    "x-antigravity-session-id": c.req.header("x-antigravity-session-id"),
    "x-windsurf-session-id": c.req.header("x-windsurf-session-id"),
    "x-grok-conv-id": c.req.header("x-grok-conv-id"),
    "x-claude-code-session-id": c.req.header("x-claude-code-session-id"),
    prompt_cache_key: c.req.header("prompt_cache_key"),
  }
}

function signalOutcome(signal: AbortSignal | undefined): string {
  return signal?.aborted ? "aborted" : "error"
}

export function hasChatChunkOutput(chunk: ChatCompletionChunk): boolean {
  if (!chunk.choices?.length) return false
  for (const choice of chunk.choices) {
    const delta = choice.delta as Record<string, unknown> | undefined
    if (!delta) continue
    if (
      hasNonEmptyChatValue(delta["content"])
      || hasNonEmptyChatValue(delta["reasoning"])
      || hasNonEmptyChatValue(delta["reasoning_content"])
      || hasNonEmptyChatValue(delta["reasoning_text"])
      || hasNonEmptyChatValue(delta["refusal"])
      || hasToolCallOutput(delta["tool_calls"])
      || hasFunctionCallOutput(delta["function_call"])
    ) {
      return true
    }
  }
  return false
}

function hasNonEmptyChatValue(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0
  if (!Array.isArray(value)) return false
  return value.some((part) => {
    if (!part || typeof part !== "object") return false
    const record = part as Record<string, unknown>
    return (
      hasNonEmptyChatValue(record.text) || hasNonEmptyChatValue(record.content)
    )
  })
}

function hasToolCallOutput(value: unknown): boolean {
  return (
    Array.isArray(value) && value.some((call) => hasFunctionCallOutput(call))
  )
}

function hasFunctionCallOutput(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const call = value as Record<string, unknown>
  const fn =
    call.function && typeof call.function === "object" ?
      (call.function as Record<string, unknown>)
    : call
  return (
    hasNonEmptyChatValue(call.id)
    || hasNonEmptyChatValue(fn.name)
    || hasNonEmptyChatValue(fn.arguments)
  )
}
