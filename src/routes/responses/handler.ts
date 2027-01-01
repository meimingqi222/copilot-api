import type { Context } from "hono"

import { streamSSE } from "hono/streaming"
import { attachPerformanceStream } from "~/lib/sse"
import { markPerformanceDispatch } from "~/lib/request-performance"

import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesReasoningEffort,
  ResponsesResponse,
} from "~/services/protocols/responses/types"

import { HTTPError } from "~/lib/error"
import { extractErrorMessage, resolveRetryableCode } from "~/lib/error-builder"
import { publicUsageResponse } from "~/lib/public-usage"
import { clampEffortForModel } from "~/lib/reasoning-effort"
import { prepareRequestAdmission } from "~/lib/request-admission"
import { readJsonBody } from "~/lib/request-body"
import { getKnownRouteErrorDetails } from "~/lib/request-lifecycle"
import {
  beginStreamLog,
  finishRequestLog,
  markStreamTerminal,
  markTraceFirstOutput,
  patchRequestLog,
  recordTraceError,
} from "~/lib/request-log"
import { resolveTranscriptScopeId } from "~/lib/request-scope"
import {
  createSsePingInterval,
  forwardSseEvent,
  writeSseComment,
  writeSseEvent,
} from "~/lib/sse"
import {
  parseThinkingModel,
  thinkingConfigToResponsesEffort,
} from "~/lib/thinking"
import { identityFromAdmission } from "~/lib/usage"
import {
  applyUsageIdentity,
  type UsageIdentity,
  recordUsage,
} from "~/lib/usage"
import { isAbortError } from "~/lib/utils"
import { inferInitiatorFromResponsesPayload } from "~/lib/initiator-header"
import { extractMessageContentFromResponsesPayload } from "~/services/protocols/responses/types"
import { dispatchResponses } from "~/services/dispatch/responses"
import { hasCompactionTrigger } from "~/services/responses/compact"

import {
  getResponsesStatusOutcome,
  hasResponsesOutput,
  isResponsesOutputEvent,
  buildStreamFailurePatch,
} from "./logging"

type ResponsesExecutionResult =
  | {
      accountId: string
      response: AsyncIterable<CopilotStreamEventLike>
      identity?: UsageIdentity
    }
  | { accountId: string; response: ResponsesResponse; identity?: UsageIdentity }

export async function handleResponses(c: Context) {
  const signal = c.req.raw.signal
  const payload = await readJsonBody<ResponsesPayload>(c.req.raw, undefined, c)
  const parsedThinkingModel = parseThinkingModel(payload.model)
  const suffixEffort =
    parsedThinkingModel.config ?
      thinkingConfigToResponsesEffort(parsedThinkingModel.config)
    : undefined
  const effectiveModel =
    parsedThinkingModel.config ? parsedThinkingModel.model : payload.model
  // 后缀档位优先，其次客户端自带的 reasoning.effort。两者都钳制到模型
  // 公布的档位（未公布则原样转发）。
  const reasoningEffort = clampEffortForModel(
    effectiveModel,
    parsedThinkingModel.config ? suffixEffort : payload.reasoning?.effort,
  ) as ResponsesReasoningEffort | undefined
  let effectivePayload: ResponsesPayload = payload
  if (
    parsedThinkingModel.config
    || reasoningEffort !== payload.reasoning?.effort
  ) {
    effectivePayload = {
      ...payload,
      model: effectiveModel,
    }
    effectivePayload.reasoning =
      reasoningEffort ?
        {
          effort: reasoningEffort,
          summary: payload.reasoning?.summary,
        }
      : parsedThinkingModel.config ? undefined
      : payload.reasoning
  }
  const messageContent =
    extractMessageContentFromResponsesPayload(effectivePayload)
  // V2 内联形态的远端压缩：input 里夹带 `compaction_trigger` 条目时，
  // trigger 必须原样透传给上游——新模型（如 gpt-5.6 系列）只认内联，
  // 调 legacy /responses/compact 会直接 404；上游不支持内联的旧模型
  // 由执行层回退到 legacy 端口。stream 保持客户端原样（V2 内联是流式的）。
  const isCompactRequest = hasCompactionTrigger(effectivePayload.input)
  const forwardedHeaders = collectForwardedSessionHeaders(c)

  const admission = await prepareRequestAdmission(c, {
    routeKind: "reasoning",
    model: effectivePayload.model,
    endpoint: "responses",
    maxTokens:
      typeof effectivePayload.max_output_tokens === "number" ?
        effectivePayload.max_output_tokens
      : undefined,
    stream: effectivePayload.stream === true ? true : undefined,
    inferredInitiator: inferInitiatorFromResponsesPayload(effectivePayload),
    messageContent,
    sessionHeaders: forwardedHeaders,
    sessionPayload: effectivePayload,
    compact: isCompactRequest || undefined,
    reasoningEffort: effectivePayload.reasoning?.effort ?? suffixEffort,
  })

  // Dispatch all admissions through the unified failover path so the usage
  // identity always describes the target that actually completed the request.
  // transcriptScopeId is the same per-principal scope the Responses WebSocket
  // handler computes (~/lib/request-scope) — plain HTTP callers need it too so
  // a chained Codex turn that lands on a fresh upstream socket can recover via
  // the transcript cache instead of only ever hitting the 409 fallback.
  const executeRequest = (): Promise<ResponsesExecutionResult> =>
    dispatchResponses(effectivePayload, admission, signal, c, {
      initiator: admission.initiator,
      forwardedHeaders,
      transcriptScopeId: resolveTranscriptScopeId(c),
      // compact 强制 HTTP：legacy 端口只有 HTTP 形态；内联形态也走 HTTP SSE，
      // 避开上游 WS 对 trigger 条目的未知行为。
      ...(isCompactRequest ? { compact: true, forceUpstreamHttp: true } : {}),
    }) as Promise<ResponsesExecutionResult>

  if (payload.stream) {
    // Phase 1: dispatch BEFORE the downstream SSE response exists (same
    // rationale as chat handleStreamingCompletion). Pre-first-chunk failures
    // return a real HTTP status + Retry-After headers via the route error
    // path instead of `200 + error event` (which never carries Retry-After
    // to header-reading clients).
    let accountId: string | undefined
    let result: ResponsesExecutionResult
    const dispatchStart = Date.now()
    markPerformanceDispatch(c)
    try {
      result = await executeRequest()
    } catch (error) {
      recordTraceError(c, error)
      throw error
    }
    accountId = result.accountId
    applyUsageIdentity(c, result.identity ?? identityFromAdmission(admission))
    c.set("model", payload.model)

    beginStreamLog(c)
    return streamSSE(c, async (stream) => {
      attachPerformanceStream(stream, c)
      await writeSseComment(stream)
      const pingInterval = createSsePingInterval(stream)
      let completedResponse: ResponsesResponse | undefined
      let reportedUsage: ResponsesResponse["usage"]
      // 非流式回包早返分支已记过一行，finally 必须跳过，否则同一请求记两行。
      let usageRecorded = false
      let firstChunkTs: number | undefined
      let outputObserved = false
      let sawTerminal = false
      // TTFT starts before the upstream dispatch (see chat
      // handleStreamingCompletion): the SSE callback opens only after
      // dispatch resolved, so a clock captured here would be near-zero.
      const streamStartTs = dispatchStart
      const markOutputObserved = () => {
        outputObserved = true
        if (firstChunkTs === undefined) {
          firstChunkTs = Date.now()
          markTraceFirstOutput(c, firstChunkTs - streamStartTs)
        }
      }

      try {
        patchRequestLog(c, { streaming: true })

        if (isNonStreaming(result.response)) {
          const elapsed = Date.now() - streamStartTs
          const usage = result.response.usage
          const completionTokens = usage?.output_tokens ?? 0
          const tps = elapsed > 0 ? completionTokens / (elapsed / 1000) : 0
          completedResponse = result.response
          recordResponsesUsage({
            c,
            accountId,
            response: completedResponse,
            tps,
            streaming: false,
          })
          usageRecorded = true
          sawTerminal = true
          await writeSseEvent(stream, JSON.stringify(result.response))
          markStreamTerminal(
            c,
            `response.${result.response.status ?? "completed"}`,
            getResponsesStatusOutcome(result.response.status),
            hasResponsesOutput(result.response),
          )
          return
        }

        for await (const event of result.response) {
          if (signal.aborted) break
          if (event.data === "[DONE]") {
            break
          }
          if (!event.data) {
            continue
          }

          const parsed = JSON.parse(event.data) as Record<string, unknown>
          if (parsed.response && typeof parsed.response === "object") {
            const snapshot = parsed.response as ResponsesResponse
            if (snapshot.usage) reportedUsage = snapshot.usage
          }
          if (isResponsesOutputEvent(parsed)) {
            markOutputObserved()
          }
          if (
            parsed.type === "response.completed"
            && parsed.response
            && typeof parsed.response === "object"
          ) {
            completedResponse = parsed.response as ResponsesResponse
            sawTerminal = true
            if (hasResponsesOutput(completedResponse)) markOutputObserved()
            markStreamTerminal(
              c,
              "response.completed",
              getResponsesStatusOutcome(completedResponse.status),
              outputObserved,
            )
          } else if (
            typeof parsed.type === "string"
            && (parsed.type === "response.failed"
              || parsed.type === "response.incomplete"
              || parsed.type === "error")
          ) {
            sawTerminal = true
            const terminal = parsed.type as string
            const terminalResponse = readTerminalResponse(parsed, terminal)
            completedResponse = terminalResponse ?? completedResponse
            if (terminalResponse && hasResponsesOutput(terminalResponse))
              markOutputObserved()
            markStreamTerminal(
              c,
              terminal,
              terminal === "response.incomplete" ? "incomplete" : "failed",
              outputObserved,
            )
            recordStreamFailureDetail(c, parsed, terminal)
          }

          await forwardSseEvent(stream, event)
        }

        if (!sawTerminal && !signal.aborted) {
          markStreamTerminal(c, "missing", "incomplete", outputObserved)
          await writeResponsesErrorEvent(
            stream,
            new Error("Upstream stream ended without response.completed"),
          )
        }
      } catch (error) {
        if (isAbortError(error) && signal.aborted) {
          return
        }

        recordTraceError(c, error)
        markStreamTerminal(c, "error", "failed", outputObserved)
        await writeResponsesErrorEvent(stream, error)
      } finally {
        clearInterval(pingInterval)
        const cancelled = signal.aborted && !sawTerminal
        if (cancelled) {
          markStreamTerminal(c, "client_abort", "cancelled", outputObserved)
        }
        if (accountId && !usageRecorded) {
          const elapsed = Date.now() - streamStartTs
          const usage = completedResponse?.usage ?? reportedUsage
          const completionTokens = usage?.output_tokens ?? 0
          const tps = elapsed > 0 ? completionTokens / (elapsed / 1000) : 0
          const ttftMs = firstChunkTs ? firstChunkTs - streamStartTs : undefined
          recordResponsesUsage({
            c,
            accountId,
            response: {
              ...(completedResponse ?? {
                id: "",
                model: payload.model,
                output: [],
              }),
              usage,
            },
            tps,
            streaming: true,
            ttftMs,
            ...(cancelled ? { finishReason: "aborted" } : {}),
          })
        } else if (cancelled) {
          patchRequestLog(c, { finishReason: "aborted" })
        }
        finishRequestLog(c)
      }
    })
  }

  const nonStreamStart = Date.now()
  markPerformanceDispatch(c)
  const result = await executeRequest()
  applyUsageIdentity(c, result.identity ?? identityFromAdmission(admission))
  c.set("model", payload.model)
  patchRequestLog(c, { streaming: false })
  if (!isNonStreaming(result.response)) {
    throw new Error("Expected non-streaming response for non-stream request")
  }

  const elapsed = Date.now() - nonStreamStart
  const completionTokens = result.response.usage?.output_tokens ?? 0
  const tps = elapsed > 0 ? completionTokens / (elapsed / 1000) : 0
  recordResponsesUsage({
    c,
    accountId: result.accountId,
    response: result.response,
    tps,
    streaming: false,
  })
  patchRequestLog(c, {
    outcome: getResponsesStatusOutcome(result.response.status),
    outputObserved: hasResponsesOutput(result.response),
    protocolTerminal: `response.${result.response.status ?? "completed"}`,
  })
  return c.json(publicUsageResponse(result.response))
}

export function isNonStreaming(
  response: AsyncIterable<CopilotStreamEventLike> | ResponsesResponse,
): response is ResponsesResponse {
  return Object.hasOwn(response, "id") && Object.hasOwn(response, "model")
}

/**
 * 流内失败（开流 200 后上游毙掉 turn）此前没有任何落盘位置：
 * 后台只能看到终端类型 + 零输出。把事件里的错误原文记下来，
 * 下次直接看详情就能定位（配额/上下文/脏历史）。
 * `response.incomplete` 通常是截断而非错误，不记，避免噪音。
 */
function recordStreamFailureDetail(
  c: Context,
  parsed: Record<string, unknown>,
  terminal: string,
): void {
  if (terminal !== "response.failed" && terminal !== "error") return
  const patch = buildStreamFailurePatch(parsed)
  if (!patch) return
  patchRequestLog(c, patch)
}

/**
 * Forward session_id, thread_id, and provider-specific headers from the
 * incoming request so that upstream providers can reuse cached prompt
 * prefixes across turns within the same session. Without a stable
 * session_id, the backend treats every request as a new session and
 * prompt cache hit rate drops to near zero.
 *
 * Shared by the `/responses` and `/responses/compact` handlers so both
 * carry identical session-affinity material (compact bodies also carry
 * `prompt_cache_key`, keeping compression on the session's account).
 */
export function collectForwardedSessionHeaders(
  c: Context,
): Record<string, string | undefined> {
  return {
    session_id: c.req.header("session_id") ?? c.req.header("session-id"),
    thread_id: c.req.header("thread_id") ?? c.req.header("thread-id"),
    // WS-spelling thread fallback (remapped to `thread-id` upstream; the
    // official client only sends this on the WebSocket handshake).
    "x-client-request-id": c.req.header("x-client-request-id"),
    "x-codex-turn-metadata": c.req.header("x-codex-turn-metadata"),
    "x-codex-window-id": c.req.header("x-codex-window-id"),
    "x-codex-beta-features": c.req.header("x-codex-beta-features"),
    "x-codex-routing-hint": c.req.header("x-codex-routing-hint"),
    // Per-installation identity the official client always sends on HTTP.
    "x-codex-installation-id": c.req.header("x-codex-installation-id"),
    // Server-echoed turn state (forwarded on HTTP; stripped on the WS
    // handshake where the official client never sends it).
    "x-codex-turn-state": c.req.header("x-codex-turn-state"),
    // Timing metrics marker (WebSocket-only upstream).
    "x-responsesapi-include-timing-metrics": c.req.header(
      "x-responsesapi-include-timing-metrics",
    ),
    // Responses Lite marker — forwarded so the upstream/parallel_tool_calls
    // invariant is preserved end-to-end.
    "x-openai-internal-codex-responses-lite": c.req.header(
      "x-openai-internal-codex-responses-lite",
    ),
    version: c.req.header("version"),
    originator: c.req.header("originator"),
    // xAI conversation ID for prompt cache grouping
    "x-grok-conv-id": c.req.header("x-grok-conv-id"),
    // Claude Code session ID (when responses→messages translation occurs)
    "x-claude-code-session-id": c.req.header("x-claude-code-session-id"),
    prompt_cache_key: c.req.header("prompt_cache_key"),
  }
}

function readTerminalResponse(
  event: Record<string, unknown>,
  terminal: string,
): ResponsesResponse | undefined {
  if (
    (terminal === "response.incomplete" || terminal === "response.failed")
    && event.response
    && typeof event.response === "object"
  ) {
    return event.response as ResponsesResponse
  }
  return undefined
}

interface RecordResponsesUsageOpts {
  c: Context
  accountId: string
  response: ResponsesResponse
  tps?: number
  streaming?: boolean
  ttftMs?: number
  finishReason?: string
}

export function recordResponsesUsage(opts: RecordResponsesUsageOpts): void {
  const { c, accountId, response, tps, streaming, ttftMs, finishReason } = opts
  const usage = response.usage
  const model = c.get("model")
  if (!model) {
    return
  }

  // 上游省略 usage:记全零行(请求计数保留,费用为 0),否则这次请求完全不可见。
  // Responses 没有本地输入估算(输入结构与 chat 差异大),零行是当前最优兜底。
  if (!usage) {
    recordUsage({
      c,
      accountId,
      model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      tps,
      streaming,
      ttftMs,
      finishReason: finishReason ?? "usage_missing",
    })
    return
  }

  // Compatible translations may retain Anthropic cache creation details.
  const cacheReadTokens = usage.input_tokens_details?.cached_tokens ?? 0
  const cacheWriteTokens =
    usage.input_tokens_details?.cache_creation_input_tokens ?? 0
  const promptTokens = Math.max(
    (usage.input_tokens ?? 0) - cacheReadTokens - cacheWriteTokens,
    0,
  )
  recordUsage({
    c,
    accountId,
    model,
    promptTokens,
    completionTokens: usage.output_tokens ?? 0,
    totalTokens:
      usage.total_tokens
      ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens:
      usage.input_tokens_details?.cache_creation?.ephemeral_1h_input_tokens,
    tps,
    streaming,
    ttftMs,
    ...(finishReason !== undefined ? { finishReason } : {}),
  })
}

export function createResponsesErrorPayload(error: unknown): {
  type: "error"
  status: number
  error: {
    code?: string | number
    message: string
    param?: string
    retryable?: boolean
    type: string
  }
} {
  const knownError = getKnownRouteErrorDetails(error, "rate_limit_error")
  if (knownError) {
    return {
      type: "error",
      status: knownError.status,
      error: {
        message: knownError.message,
        type: knownError.type,
        // Numeric status-like code so OpenAI-compatible stream parsers
        // (opencode reads `error.code` as an HTTP status) classify the
        // failure correctly rather than a generic parse error.
        ...(knownError.status >= 400 && knownError.status <= 599 ?
          { code: knownError.status }
        : {}),
        ...(knownError.status >= 500 || knownError.status === 429 ?
          { retryable: true }
        : {}),
      },
    }
  }

  const structured = readStructuredResponsesError(error)
  const message = extractErrorMessage(error)
  const status = error instanceof HTTPError ? error.response.status : 500
  // Normalize a provider code (possibly `>=599` like CodeBuddy's `11134`)
  // into a status-like numeric code so retryability can be inferred.
  const code = error instanceof HTTPError ? resolveRetryableCode(error) : status
  // Keep an upstream's explicit `retryable: true` even when the status alone
  // would not imply retryability.
  const retryable =
    structured?.retryable === true || code >= 500 || code === 429

  return {
    type: "error",
    // Codex's Responses WebSocket client only maps a wrapped `type:error`
    // event into an HTTP/stream failure when the status is present at the top
    // level. Without it, the client may ignore the frame until idle timeout or
    // surface a non-retryable generic error instead of using its retry budget.
    status,
    error: {
      message: structured?.message ?? message,
      // Clients that ignore the top-level status (Maka before 2026-12-12)
      // classify by type/code; a bare "error" reads as a non-retryable
      // adapter failure even for a Cloudflare 520.
      type:
        structured?.type
        ?? (code >= 500 ? "server_error"
        : code === 429 ? "rate_limit_error"
        : "error"),
      ...(structured?.code ? { code: structured.code } : { code }),
      ...(retryable ? { retryable: true } : {}),
      ...(structured?.param ? { param: structured.param } : {}),
    },
  }
}

/** Preserve machine-readable OpenAI error fields on SSE/WS error events. */
function readStructuredResponsesError(error: unknown):
  | {
      code?: string
      message?: string
      param?: string
      retryable?: boolean
      type?: string
    }
  | undefined {
  if (!(error instanceof HTTPError) || !error.responseBody) return undefined
  try {
    const parsed = JSON.parse(error.responseBody) as { error?: unknown }
    if (!parsed.error || typeof parsed.error !== "object") return undefined
    const detail = parsed.error as Record<string, unknown>
    return {
      code: readNonEmptyString(detail.code),
      message: readNonEmptyString(detail.message),
      param: readNonEmptyString(detail.param),
      retryable: detail.retryable === true,
      type: readNonEmptyString(detail.type),
    }
  } catch {
    return undefined
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

async function writeResponsesErrorEvent(
  stream: Parameters<Parameters<typeof streamSSE>[1]>[0],
  error: unknown,
): Promise<void> {
  await writeSseEvent(
    stream,
    JSON.stringify(createResponsesErrorPayload(error)),
  )
}
