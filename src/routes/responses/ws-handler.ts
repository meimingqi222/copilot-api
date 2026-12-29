import type { Context } from "hono"

import { randomUUID } from "node:crypto"

import type { RequestAdmission } from "~/lib/request-admission"
import type {
  ResponsesPayload,
  ResponsesReasoningEffort,
  ResponsesResponse,
} from "~/services/protocols/responses/types"

import {
  HTTPError,
  LocalResponsesHistoryError,
  UpstreamTransportError,
} from "~/lib/error"
import { logStore } from "~/lib/log-store"
import { logger } from "~/lib/logger"
import {
  beginMemoryTrace,
  endMemoryTrace,
  updateMemoryTrace,
} from "~/lib/memory-diagnostics"
import { connectionProvider } from "~/lib/provider-connections"
import { prepareRequestAdmission } from "~/lib/request-admission"
import { patchRequestLog } from "~/lib/request-log"
import { applyGroupOverrides } from "~/lib/routing-groups/apply"
import { MAX_JSON_BODY_BYTES } from "~/lib/request-body"
import { ClientAbortError } from "~/lib/request-lifecycle"
import {
  bindRequestLogContext,
  createDetachedRequestLog,
  finalizeRequestLogContext,
  finalizeUpstreamModelAuditForContext,
  getRequestLogContext,
  markStreamTerminal,
  markTraceFirstOutput,
  observeUpstreamResponseModelForContext,
  recordTraceError,
  restoreRequestLogContext,
} from "~/lib/request-log"
import { appendRequestLogSync } from "~/lib/request-log-persist"
import { resolveTranscriptScopeId } from "~/lib/request-scope"
import { publishTrace } from "~/lib/trace-bus"
import {
  markPerformanceDispatch,
  markPerformanceText,
  addPerformanceTiming,
  markPerformanceWrite,
} from "~/lib/request-performance"
import { targetKey } from "~/lib/route-target"
import { runWithPerformanceContext } from "~/lib/upstream-performance"
import {
  parseThinkingModel,
  thinkingConfigToResponsesEffort,
} from "~/lib/thinking"
import { clampEffortForModel } from "~/lib/reasoning-effort"
import { getClientIp, isAbortError } from "~/lib/utils"
import { clearResponsesTranscriptsByExecutionId } from "~/services/codex/ws-transcript-cache"
import { createResponses } from "~/services/copilot/create-responses"
import { inferInitiatorFromResponsesPayload } from "~/lib/initiator-header"
import { clearStatelessTranscriptsByExecutionId } from "~/services/protocols/openai-responses-transcript"
import { extractMessageContentFromResponsesPayload } from "~/services/protocols/responses/types"
import {
  tryAcquireCredentialLease,
  waitForAdmissionLease,
} from "~/services/dispatch/concurrency"
import { recordUpstreamFailure } from "~/services/dispatch/failover"
import { hasCompactionTrigger } from "~/services/responses/compact"
import { closeUpstreamWebsocketSessionsByExecutionId } from "~/services/responses/upstream-ws"
import { classifyWsFailure } from "~/services/responses/ws-failure"

import { isNonStreaming, recordResponsesUsage } from "./handler"
import { applyUsageIdentity, identityFromAdmission } from "~/lib/usage"
import { getResponsesStatusOutcome, hasResponsesOutput } from "./logging"
import {
  getResponsesTerminalOutcome,
  getResponsesWsErrorSnippet,
  recordResponsesWsAttemptIfMissing,
} from "./ws-attempt-log"
import { handleResponseError, sendError, sendJson } from "./ws-error"
import { pumpWithLeadingBuffer, type WebSocketSendTarget } from "./ws-pump"
import {
  beginStreamDiagnostics,
  observeDownstreamEvent,
} from "~/lib/stream-diagnostics"
import {
  resolveSaturatedCredential,
  selectNextResponsesAdmission,
} from "./ws-rotation"

interface ResponsesWebSocketMessage {
  type?: unknown
  response?: unknown
  [key: string]: unknown
}

interface QueuedResponsesTurn {
  ws: WebSocketSendTarget
  payload: ResponsesPayload
  memoryTraceId: string
  reasoningEffort: ResponsesReasoningEffort | undefined
}

// A client that pipelines more than this many `response.create` frames without
// waiting is almost certainly stuck in a retry loop; the frame gets a terminal
// error instead of growing the queue (and its parsed payloads) without bound.
const MAX_QUEUED_TURNS = 16

export function createResponsesWebSocketSession(c: Context) {
  let active = false
  let closed = false
  let turnSequence = 0
  let activeController: AbortController | undefined
  let activeTurn: ReturnType<typeof createDetachedRequestLog> | undefined
  const queue: Array<QueuedResponsesTurn> = []
  // Keep only the last acknowledgement outside the evictable history.
  // It can prove a local loss, never authorize replay of a different id.
  const receipt: SocketReceipt = {}
  const executionSessionId = randomUUID()
  const handshakeRequestId = getRequestLogContext(c)?.requestId ?? randomUUID()
  const transcriptScopeId = resolveTranscriptScopeId(c)
  logger.info(
    `responses websocket: client session opened id=${executionSessionId}`,
  )

  const endActiveRequest = () => {
    active = false
    activeController = undefined
  }

  const discardQueuedTurns = () => {
    for (const queued of queue.splice(0)) {
      endMemoryTrace(queued.memoryTraceId, "client_closed")
    }
  }

  const drainQueue = () => {
    if (active || closed) return
    const next = queue.shift()
    if (next) startTurn(next)
  }

  // The default lane is FIFO: one turn runs at a time, and a `response.create`
  // that arrives while a turn is streaming waits its turn instead of failing.
  // A turn only finishes (and the next one starts) after the previous turn's
  // terminal frame, log settlement and context restore all ran, so a client
  // that reacts to the terminal frame never races the handler's cleanup.
  const startTurn = (queued: QueuedResponsesTurn) => {
    const { ws, payload, memoryTraceId, reasoningEffort } = queued
    active = true
    const controller = new AbortController()
    activeController = controller
    const turnCtx = createDetachedRequestLog({
      parentRequestId: handshakeRequestId,
      method: "WS",
      path: c.req.path,
      endpoint: "responses",
      apiKind: "responses",
      clientIp: getClientIp(c),
      userAgent: c.req.header("user-agent") || undefined,
      userId: c.get("userId"),
      username: c.get("username"),
      modelRequested: payload.model,
      model: payload.model,
      streaming: true,
      outcome: "incomplete",
      reasoningEffort,
    })
    activeTurn = turnCtx
    const previousCtx = bindRequestLogContext(c, turnCtx)
    const diagnostics = beginStreamDiagnostics(c, payload)

    const finishTurn = (status: number) => {
      if (turnCtx.finished) return
      turnCtx.finished = true
      void diagnostics?.finish(
        status === 499 ? "cancelled"
        : status >= 400 ? "failed"
        : "completed",
      )
      // 上游模型审计必须在 finalize 之前结算，否则 WS turn 的日志同样会
      // 缺 modelResponse/modelMismatch。WS 路径自己 finish，不走
      // log-middleware，所以这里必须显式调用。
      // 传 turnCtx 而不是依赖 c 的当前绑定：onClose/onError 可能在 turn
      // 之间的时机触发，用显式 context 才能保证结算的总是这个 turn。
      const modelVerdict = finalizeUpstreamModelAuditForContext(turnCtx)
      const finalized = finalizeRequestLogContext(turnCtx, status, {
        method: "WS",
        path: c.req.path,
      })
      if (modelVerdict === "mismatch" && status < 400) {
        finalized.level = "warn"
        logger.warn(
          `[upstream-model-audit] response model mismatch: sent "${finalized.modelUpstream ?? finalized.model ?? "-"}" but upstream reported "${finalized.modelResponse}"`,
          {
            requestId: finalized.requestId,
            endpoint: finalized.endpoint,
            connectionId: finalized.connectionId,
            modelResponse: finalized.modelResponse,
          },
        )
      }
      logStore.push(finalized)
      appendRequestLogSync(finalized)
      publishTrace({ ...finalized, requestId: turnCtx.requestId }, "final")
    }
    turnCtx.finish = () => finishTurn(turnCtx.entry.statusCode ?? 500)

    void processResponseCreate({
      receipt,
      c,
      ws,
      payload,
      signal: controller.signal,
      executionSessionId,
      transcriptScopeId,
      memoryTraceId,
    })
      .then((outcome) => {
        endMemoryTrace(memoryTraceId, outcome)
        if (outcome === "completed") finishTurn(200)
        else if (outcome === "aborted") finishTurn(499)
        else finishTurn(turnCtx.entry.upstreamStatus ?? 500)
      })
      .catch((error: unknown) => {
        recordTraceError(c, error)
        endMemoryTrace(memoryTraceId, "error")
        finishTurn(error instanceof HTTPError ? error.response.status : 500)
      })
      .finally(() => {
        restoreRequestLogContext(c, turnCtx, previousCtx)
        if (activeTurn === turnCtx) activeTurn = undefined
        endActiveRequest()
        drainQueue()
      })
  }

  return {
    onMessage(
      event: MessageEvent<string | ArrayBuffer>,
      ws: WebSocketSendTarget,
    ) {
      if (typeof event.data !== "string") {
        void sendError(ws, "Invalid request. Expected text JSON message.")
        return
      }

      const inputBytes = Buffer.byteLength(event.data)
      const memoryTraceId = `${executionSessionId}:${++turnSequence}`
      beginMemoryTrace({
        traceId: memoryTraceId,
        kind: "responses_websocket",
        stage: "downstream_frame_received",
        details: { inputBytes },
      })

      if (inputBytes > MAX_JSON_BODY_BYTES) {
        void sendError(
          ws,
          `Request exceeds the ${MAX_JSON_BODY_BYTES}-byte WebSocket message limit.`,
          "request_too_large",
        )
        endMemoryTrace(memoryTraceId, "rejected_too_large")
        return
      }

      let message: ResponsesWebSocketMessage
      try {
        message = JSON.parse(event.data) as ResponsesWebSocketMessage
      } catch {
        void sendError(ws, "Invalid request. Expected valid JSON payload.")
        endMemoryTrace(memoryTraceId, "rejected_invalid_json")
        return
      }

      updateMemoryTrace(memoryTraceId, "payload_parsed", {
        requestType:
          typeof message.type === "string" ? message.type : "unknown",
      })

      if (message.type !== "response.create") {
        void sendError(ws, 'Invalid request type. Expected "response.create".')
        endMemoryTrace(memoryTraceId, "rejected_invalid_type")
        return
      }

      const payload = parseResponsePayload(message)
      if (!payload) {
        void sendError(ws, "Invalid request. Missing response payload object.")
        endMemoryTrace(memoryTraceId, "rejected_invalid_payload")
        return
      }

      // 解析模型名后缀中的思考等级（如 gpt-5(high)），也读取 payload 里的 reasoning.effort
      const wsParsedThinking = parseThinkingModel(payload.model)
      const wsSuffixEffort =
        wsParsedThinking.config ?
          thinkingConfigToResponsesEffort(wsParsedThinking.config)
        : undefined
      // 客户端自带的档位按模型公布的清单钳制（未公布则原样转发）。WS 路径
      // 不注入后缀档位，保持既有语义。
      const wsClampedEffort = clampEffortForModel(
        wsParsedThinking.model || payload.model,
        payload.reasoning?.effort,
      ) as ResponsesReasoningEffort | undefined
      if (
        payload.reasoning
        && wsClampedEffort !== undefined
        && wsClampedEffort !== payload.reasoning.effort
      ) {
        payload.reasoning = {
          ...payload.reasoning,
          effort: wsClampedEffort,
        }
      }
      const wsReasoningEffort = payload.reasoning?.effort ?? wsSuffixEffort

      updateMemoryTrace(memoryTraceId, "payload_ready", {
        model: payload.model,
        inputItems: Array.isArray(payload.input) ? payload.input.length : 1,
      })

      if (active || queue.length > 0) {
        if (queue.length >= MAX_QUEUED_TURNS) {
          void sendError(
            ws,
            "Connection is busy processing another response.create request.",
            "busy",
          )
          endMemoryTrace(memoryTraceId, "rejected_busy")
          return
        }
        updateMemoryTrace(memoryTraceId, "queued", {
          queuedBehind: queue.length + 1,
        })
        queue.push({
          ws,
          payload,
          memoryTraceId,
          reasoningEffort: wsReasoningEffort,
        })
        return
      }

      startTurn({
        ws,
        payload,
        memoryTraceId,
        reasoningEffort: wsReasoningEffort,
      })
    },

    onClose(event?: CloseEvent) {
      logger.info(
        `responses websocket: client session closed id=${executionSessionId} `
          + `code=${event?.code ?? 0} reason=${event?.reason || "(none)"}`,
      )
      closed = true
      discardQueuedTurns()
      activeController?.abort()
      if (activeTurn) recordTraceError(c, new ClientAbortError())
      cancelActiveTurn(activeTurn)
      endActiveRequest()
      const closedSessions = closeUpstreamWebsocketSessionsByExecutionId(
        executionSessionId,
        "client_disconnect",
      )
      clearResponsesTranscriptsByExecutionId(executionSessionId)
      clearStatelessTranscriptsByExecutionId(executionSessionId)
      if (closedSessions > 0) {
        logger.info(
          `responses websocket: closed ${closedSessions} upstream session(s) for id=${executionSessionId}`,
        )
      }
    },

    onError(event?: Event) {
      logger.warn(
        `responses websocket: client session error id=${executionSessionId} `
          + `event=${event?.type ?? "unknown"}`,
      )
      closed = true
      discardQueuedTurns()
      activeController?.abort()
      if (activeTurn) recordTraceError(c, new ClientAbortError())
      cancelActiveTurn(activeTurn)
      endActiveRequest()
      closeUpstreamWebsocketSessionsByExecutionId(
        executionSessionId,
        "client_error",
      )
      clearResponsesTranscriptsByExecutionId(executionSessionId)
      clearStatelessTranscriptsByExecutionId(executionSessionId)
    },
  }
}

function cancelActiveTurn(
  turn: ReturnType<typeof createDetachedRequestLog> | undefined,
): void {
  if (!turn || turn.finished) return
  Object.assign(turn.entry, {
    outcome: "cancelled",
    protocolTerminal: "client.closed",
    statusCode: 499,
  })
  turn.finish?.()
}

function parseResponsePayload(
  message: ResponsesWebSocketMessage,
): ResponsesPayload | null {
  const rawPayload =
    typeof message.response === "object" && message.response ?
      message.response
    : message

  if (typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return null
  }

  const payloadCandidate = { ...(rawPayload as Record<string, unknown>) }
  delete payloadCandidate.type
  // The socket is always event-streamed, so clients omit `stream`. Endpoint
  // and translated adapters choose SSE by this field; without it they answer
  // with one whole response at the end. Upstream WS bodies drop it again.
  payloadCandidate.stream ??= true

  if (
    typeof payloadCandidate.model !== "string"
    || !payloadCandidate.model
    || !Object.hasOwn(payloadCandidate, "input")
  ) {
    return null
  }

  return payloadCandidate as unknown as ResponsesPayload
}

interface SocketReceipt {
  lastId?: string
}

interface ProcessResponseCreateOptions {
  receipt: SocketReceipt
  c: Context
  ws: WebSocketSendTarget
  payload: ResponsesPayload
  signal: AbortSignal
  executionSessionId: string
  transcriptScopeId: string
  memoryTraceId: string
}

async function processResponseCreate(
  options: ProcessResponseCreateOptions,
): Promise<"aborted" | "completed" | "error"> {
  const {
    c,
    ws,
    payload,
    signal,
    executionSessionId,
    transcriptScopeId,
    memoryTraceId,
  } = options

  const sessionHeaders = extractResponsesSessionHeaders(c)
  // V2 内联远端压缩：input 尾巴夹带 `compaction_trigger` 时与 HTTP handler
  // 同构——admission 预过滤到 compact-capable 协议，且执行期走 HTTP 已测通
  // 的路径（压缩 input 本来就是全量历史 + 自包含，WS 增量优势吃不到）。
  const isCompactRequest = hasCompactionTrigger(payload.input)
  let admission: RequestAdmission
  try {
    admission = await prepareResponsesAdmission(
      c,
      payload,
      sessionHeaders,
      isCompactRequest,
    )
  } catch (error) {
    recordTraceError(c, error)
    updateMemoryTrace(memoryTraceId, "admission_error")
    await handleResponseError(ws, error, signal)
    return signal.aborted ? "aborted" : "error"
  }
  updateMemoryTrace(memoryTraceId, "admission_ready", {
    provider: connectionProvider(admission.connection),
    accountId: admission.connection.id,
  })

  // Commit-aware, account-rotating loop. Each attempt buffers leading control
  // frames and only "commits" when the first real frame reaches the client;
  // before that a credential-scoped failure silently fails over to the next
  // route target (any protocol), and a connection-scoped failure gets one
  // same-account HTTP recovery.
  let current = admission
  let httpRecoveryTried = false
  const tried = new Set<string>()
  const turnStarted = Date.now()
  markPerformanceDispatch(c)
  // 压缩 turn 复用 HTTP 已测通的路径：首轮即强制上游 HTTP，不经过 WS 尝试。
  // 压缩 input 本来就是全量历史 + 自包含，WS 的增量 input 优势吃不到，
  // 且能避开上游 WS 的 transcript/链式语义坑。
  if (isCompactRequest) httpRecoveryTried = true

  const saturated = new Map<string, RequestAdmission>()
  while (true) {
    // Per-credential in-flight gate. The WS path bypasses
    // `executeWithFailover`, so this is the only cross-session bound: session
    // affinity deliberately pins many Codex sessions to one credential, and
    // nothing else stops N sessions from flooding it at once. A turn holds the
    // lease for its whole lifetime (including the streamed pump), and an idle
    // session holds nothing.
    let lease = tryAcquireCredentialLease(current.target)
    if (!lease) {
      saturated.set(targetKey(current.target), current)
      const saturation = resolveSaturatedCredential(current, {
        modelId: payload.model,
        tried,
        memoryTraceId,
        compact: isCompactRequest || undefined,
      })
      if (saturation.next) {
        current = saturation.next
        httpRecoveryTried = false
        continue
      }
      try {
        const granted = await waitForAdmissionLease(
          [...saturated.values()],
          signal,
        )
        lease = granted.lease
        httpRecoveryTried =
          isCompactRequest
          || (targetKey(current.target) === targetKey(granted.admission.target)
            && httpRecoveryTried)
        current = granted.admission
      } catch (error) {
        recordTraceError(c, error)
        await handleResponseError(ws, error, signal)
        return signal.aborted ? "aborted" : "error"
      }
    }

    for (const key of saturated.keys()) tried.delete(key)
    saturated.clear()
    let outcome: Awaited<ReturnType<typeof runResponsesAttempt>>
    // Release the slot the moment the turn is aborted (client close/error), not
    // only when `runResponsesAttempt` settles: an upstream that ignores the
    // abort signal would otherwise pin the slot until it finally resolves.
    // `release()` is idempotent, so the `finally` below is still safe.
    const releaseOnAbort = () => lease.release()
    if (signal.aborted) releaseOnAbort()
    else signal.addEventListener("abort", releaseOnAbort, { once: true })
    try {
      if (current.group) {
        current.groupOverrides = applyGroupOverrides(payload, current.group, {
          endpoint: "responses",
          baseline: current.groupOverrideBaseline,
        })
        patchRequestLog(c, {
          routingGroupSelectedMember: current.group.member,
          reasoningEffort: current.groupOverrides.effort,
        })
      }
      outcome = await runWithPerformanceContext(c, () =>
        runResponsesAttempt({
          receipt: options.receipt,
          c,
          ws,
          payload,
          signal,
          executionSessionId,
          transcriptScopeId,
          sessionHeaders,
          current,
          tried,
          httpRecoveryTried,
          memoryTraceId,
          turnStarted,
          compact: isCompactRequest || undefined,
        }),
      )
    } finally {
      signal.removeEventListener("abort", releaseOnAbort)
      // A WS turn is fully pumped inside `runResponsesAttempt`, so the lease
      // is released here for every path — success, error, and the client
      // disconnect that aborts the turn mid-flight.
      lease.release()
    }
    if (outcome.type === "retry-http") {
      updateMemoryTrace(memoryTraceId, "provider_http_recovery")
      httpRecoveryTried = true
      continue
    }
    if (outcome.type === "rotate") {
      updateMemoryTrace(memoryTraceId, "provider_account_rotation", {
        provider: connectionProvider(outcome.next.connection),
        accountId: outcome.next.connection.id,
      })
      current = outcome.next
      httpRecoveryTried = false
      continue
    }
    // "done" | "stop": the attempt already forwarded the response or surfaced
    // the error / stopped silently on abort.
    if (outcome.type === "done") return "completed"
    return signal.aborted ? "aborted" : "error"
  }
}

interface RunResponsesAttemptParams {
  receipt: SocketReceipt
  c: Context
  ws: WebSocketSendTarget
  payload: ResponsesPayload
  signal: AbortSignal
  executionSessionId: string
  transcriptScopeId: string
  sessionHeaders: Record<string, string | undefined>
  current: RequestAdmission
  tried: Set<string>
  httpRecoveryTried: boolean
  memoryTraceId: string
  turnStarted: number
  compact?: boolean
}

/**
 * A single create + pump attempt. Returns a directive for the rotation loop:
 *   - `done`       — response forwarded (or fully surfaced); stop.
 *   - `stop`       — abort / committed error / non-retryable error; stop.
 *   - `retry-http` — lazy connection failure; retry same account over HTTP.
 *   - `rotate`     — credential failure; continue on the returned admission.
 * Usage is recorded here (only for the account that actually completed).
 */
async function runResponsesAttempt(
  params: RunResponsesAttemptParams,
): Promise<
  | { type: "done" }
  | { type: "stop" }
  | { type: "retry-http" }
  | { type: "rotate"; next: RequestAdmission }
> {
  const {
    c,
    ws,
    payload,
    signal,
    executionSessionId,
    transcriptScopeId,
    sessionHeaders,
    current,
    tried,
    httpRecoveryTried,
    memoryTraceId,
    turnStarted,
    compact,
  } = params

  const state = { committed: false }
  const attemptStarted = Date.now()
  const attemptsBefore = getRequestLogContext(c)?.entry.attempts?.length ?? 0
  // Wire translation inside createResponses can move the call onto a
  // fallback endpoint; the attempt row must name the wire that ran, not
  // the one admission selected.
  let executedTarget = current.target

  try {
    updateMemoryTrace(memoryTraceId, "provider_request_start", {
      provider: connectionProvider(current.connection),
      accountId: current.connection.id,
      httpRecovery: httpRecoveryTried,
      endpoint: current.target.endpoint,
      isTranslated: Boolean(current.target.isTranslated),
    })
    const result = await createResponses(payload, {
      signal,
      initiatorOverride: current.initiator,
      connection: current.connection,
      credential: current.credential,
      target: current.target,
      onTargetResolved: (target) => {
        executedTarget = target
      },
      forwardedHeaders: sessionHeaders,
      c,
      downstreamWebsocket: true,
      // Same-account HTTP recovery for a lazy connection failure: skip WS.
      forceUpstreamHttp: httpRecoveryTried,
      // V2 内联压缩：adapter 侧走 compact 分支（跳 WS/跳 replay/不记
      // transcript/不链 previous_response_id），上游一律 HTTP。
      compact,
      executionSessionId,
      transcriptScopeId,
      memoryTraceId,
    })
    updateMemoryTrace(memoryTraceId, "provider_response_open", {
      provider: connectionProvider(current.connection),
      accountId: result.accountId,
      streaming: !isNonStreaming(result.response),
    })
    // Same usage identity as the HTTP route: without connectionId and
    // credentialId the usage row cannot be attributed to its connection.
    applyUsageIdentity(c, identityFromAdmission(current))
    c.set("model", payload.model)
    const turn = getRequestLogContext(c)
    if (turn) turn.entry.accountId = result.accountId

    let completedResponse: ResponsesResponse | undefined
    // Performance metrics for the usage_stats row (TTFT/TPS). The SSE handler
    // computes these; the WS handler must too, or the performance view
    // (WHERE ttft_ms IS NOT NULL OR tps IS NOT NULL) filters WS turns out.
    let usageTps: number | undefined
    let usageTtftMs: number | undefined
    let usageStreaming = false
    if (isNonStreaming(result.response)) {
      completedResponse = result.response
      const elapsed = Date.now() - turnStarted
      const completionTokens = completedResponse.usage?.output_tokens ?? 0
      usageTps = elapsed > 0 ? completionTokens / (elapsed / 1000) : 0
      usageStreaming = false
      const terminal = `response.${result.response.status ?? "completed"}`
      // An adapter may still answer with a whole response; send it as the
      // terminal event the socket protocol requires.
      if (
        !(await sendJson(
          ws,
          { type: terminal, response: result.response },
          signal,
        ))
      ) {
        throw new ClientAbortError()
      }
      state.committed = true
      updateMemoryTrace(memoryTraceId, "downstream_committed", {
        responseMode: "non_streaming",
      })
      markStreamTerminal(
        c,
        terminal,
        getResponsesStatusOutcome(result.response.status),
        hasResponsesOutput(result.response),
      )
    } else {
      const pumped = await pumpWithLeadingBuffer(ws, result.response, {
        onFrame: (frame) => markPerformanceText(c, frame),
        onSent: (data) => observeDownstreamEvent(c, data),
        onWrite: (ms) => {
          addPerformanceTiming(c, "downstreamWriteMs", ms)
          markPerformanceWrite(c)
        },
        onFirstOutput: (timestamp) =>
          markTraceFirstOutput(c, timestamp - turnStarted),
        onCommit: (details) => {
          state.committed = true
          updateMemoryTrace(memoryTraceId, "downstream_committed", {
            responseMode: "streaming",
            commitReason: details.reason,
            bufferedEvents: details.bufferedEvents,
            bufferedBytes: details.bufferedBytes,
          })
          const turn = getRequestLogContext(c)
          if (turn) {
            turn.entry.wsCommitReason = details.reason
            turn.entry.wsBufferedEvents = details.bufferedEvents
            turn.entry.wsBufferedBytes = details.bufferedBytes
          }
        },
      })
      completedResponse = pumped.completedResponse
      usageStreaming = true
      const elapsed = Date.now() - turnStarted
      const completionTokens = completedResponse?.usage?.output_tokens ?? 0
      usageTps = elapsed > 0 ? completionTokens / (elapsed / 1000) : 0
      usageTtftMs =
        pumped.firstContentAt ? pumped.firstContentAt - turnStarted : undefined
      markStreamTerminal(
        c,
        pumped.terminal,
        getResponsesTerminalOutcome(pumped.terminal),
        pumped.outputObserved,
      )
    }

    if (state.committed && completedResponse) {
      if (completedResponse.status !== "failed")
        params.receipt.lastId =
          typeof completedResponse.id === "string" ?
            completedResponse.id.trim()
          : undefined
      // 上游终态响应自报的模型：这是 WS 路径唯一的观测点（不存在逐事件
      // 观测——pumpWithLeadingBuffer 只回传终态）。用显式 turn context，
      // 避免依赖 c 此刻的绑定状态。
      observeUpstreamResponseModelForContext(
        getRequestLogContext(c),
        completedResponse,
      )
      recordResponsesUsage({
        c,
        accountId: result.accountId,
        response: completedResponse,
        tps: usageTps,
        streaming: usageStreaming,
        ttftMs: usageTtftMs,
      })
    }
    recordResponsesWsAttemptIfMissing(c, current, {
      attemptsBefore,
      startedAt: attemptStarted,
      result: {
        status: 200,
      },
      executedTarget,
    })
    return { type: "done" }
  } catch (cause) {
    // If a confirmed baseline disappeared during tool execution, a client
    // with canonical history can retry the turn in full on a fresh socket.
    let error = cause
    if (cause instanceof LocalResponsesHistoryError) {
      const acknowledged = Boolean(
        params.receipt.lastId
          && params.receipt.lastId === payload.previous_response_id?.trim(),
      )
      if (acknowledged) error = new LocalResponsesHistoryError("lost")
      logger.warn("[responses-ws] local history missing", {
        requestId: getRequestLogContext(c)?.requestId,
        acknowledged,
        translated: Boolean(executedTarget.isTranslated),
      })
    }
    const failure = classifyWsFailure(error)
    let failureStatus: number | undefined
    if (error instanceof HTTPError) {
      failureStatus = error.response.status
    } else if (failure.kind === "transport") {
      failureStatus = 503
    } else if (failure.scope === "local_saturation") {
      failureStatus = 429
    }
    recordResponsesWsAttemptIfMissing(c, current, {
      attemptsBefore,
      startedAt: attemptStarted,
      result: {
        status: failureStatus,
        errorCode: failure.kind,
        errorSnippet: getResponsesWsErrorSnippet(error),
        retryAfterMs: failure.retryAfterMs,
      },
      executedTarget,
    })
    updateMemoryTrace(memoryTraceId, "provider_attempt_failed", {
      failureScope: failure.scope,
      failureKind: failure.kind,
      committed: state.committed,
    })

    if (
      failure.scope === "abort"
      || error instanceof ClientAbortError
      || (isAbortError(error) && signal.aborted)
    ) {
      recordTraceError(c, new ClientAbortError())
      return { type: "stop" }
    }

    if (state.committed) {
      const surfacedError =
        failure.kind === "transport" ?
          new UpstreamTransportError(getResponsesWsErrorSnippet(error), {
            cause: error,
          })
        : error
      recordTraceError(c, surfacedError)
      await handleResponseError(ws, surfacedError, signal)
      return { type: "stop" }
    }

    if (failure.scope === "connection" && !httpRecoveryTried) {
      return { type: "retry-http" }
    }

    if (
      failure.scope !== "credential"
      && failure.scope !== "local_saturation"
    ) {
      recordTraceError(c, error)
      await handleResponseError(ws, error, signal)
      return { type: "stop" }
    }

    // Credential failure → mark the current target BEFORE selecting the next
    // (mirrors executeWithFailover ordering) so it isn't re-picked and the last
    // candidate's failure is still recorded when next is null. A local
    // saturation rejection is deliberately NOT recorded: the credential is
    // healthy, it is just busy, so cooling it would punish its other clients.
    tried.add(targetKey(current.target))
    if (failure.scope === "credential") {
      await recordUpstreamFailure(current, failure)
    }
    const next = selectNextResponsesAdmission(
      current,
      payload.model,
      tried,
      compact,
    )
    if (!next) {
      recordTraceError(c, error)
      await handleResponseError(ws, error, signal)
      return { type: "stop" }
    }
    return { type: "rotate", next }
  }
}

function extractResponsesSessionHeaders(
  c: Context,
): Record<string, string | undefined> {
  return {
    session_id: c.req.header("session_id") ?? c.req.header("session-id"),
    thread_id: c.req.header("thread_id") ?? c.req.header("thread-id"),
    "x-codex-turn-metadata": c.req.header("x-codex-turn-metadata"),
    "x-codex-window-id": c.req.header("x-codex-window-id"),
    "x-codex-beta-features": c.req.header("x-codex-beta-features"),
    "x-codex-routing-hint": c.req.header("x-codex-routing-hint"),
    // Responses Lite marker — forwarded so the upstream/parallel_tool_calls
    // invariant is preserved end-to-end.
    "x-openai-internal-codex-responses-lite": c.req.header(
      "x-openai-internal-codex-responses-lite",
    ),
    version: c.req.header("version"),
    originator: c.req.header("originator"),
    "x-grok-conv-id": c.req.header("x-grok-conv-id"),
    "x-claude-code-session-id": c.req.header("x-claude-code-session-id"),
    prompt_cache_key: c.req.header("prompt_cache_key"),
  }
}

async function prepareResponsesAdmission(
  c: Context,
  payload: ResponsesPayload,
  sessionHeaders: Record<string, string | undefined>,
  compact?: boolean,
): Promise<RequestAdmission> {
  const messageContent = extractMessageContentFromResponsesPayload(payload)
  const admission = await prepareRequestAdmission(c, {
    routeKind: "reasoning",
    model: payload.model,
    endpoint: "responses",
    maxTokens:
      typeof payload.max_output_tokens === "number" ?
        payload.max_output_tokens
      : undefined,
    // WS responses are always event-streamed on the client socket.
    stream: true,
    inferredInitiator: inferInitiatorFromResponsesPayload(payload),
    messageContent,
    sessionHeaders,
    sessionPayload: payload,
    compact: compact || undefined,
  })
  return admission
}
