/**
 * StepCode 桌面端的模型请求通道（对照 @step-harness/web 1.0.2 的实现）。
 *
 * 同一个 Step Plan `chat/completions` 端点，桌面端比裸 API key 多两件事：
 *
 * - 身份头：`x-step-client: stepcode-desktop`、`x-step-client-version`、
 *   `x-session-id`。活动赠额按「使用平台 Step Code 桌面端」发放，服务端靠
 *   这组头把请求归到桌面端计费域；不带这组头的裸调用即使赠额充足也回
 *   402 `insufficient_credit`。
 * - 排队准入：每个逻辑请求带 `x-stepcode-queue-id`（同一 UUID）。上游回
 *   429 且 `x-stepcode-queue-state: waiting` 时请求已在服务端排队，客户端
 *   轮询 `GET {api-origin}/stepcode/v1/queue` 直到 `state: "ready"` 再原样
 *   重发；`closed`（queue_full / user_limit / max_wait_exceeded）或超过
 *   20 分钟等待上限就放弃。队列只对 StepFun 自家 API 域名生效。
 */

import { randomUUID } from "node:crypto"

import type { ProviderConnection } from "~/lib/provider-connections"

import { getConnectionProxyUrl } from "~/lib/provider-connections"
import { performanceFetch as defaultFetch } from "~/lib/upstream-performance"
import { getHeader, setHeader } from "~/services/protocols/shared"
import { withProxyUrl } from "~/services/oauth/fetch"

import { STEPFUN_CLIENT_VERSION } from "~/services/oauth/stepfun"

/** StepCode 桌面端在模型请求上的产品自述（STEP_CLIENT）。 */
const STEPFUN_DESKTOP_CLIENT = "stepcode-desktop"

/** 排队准入只发生在 StepFun 自家推理域名上（对照 QUEUE_HOST_KEYS）。 */
const STEPFUN_QUEUE_HOSTS = new Set(["api.stepfun.com", "api.stepfun.ai"])
const QUEUE_PATH = "/stepcode/v1/queue"

const QUEUE_ID_HEADER = "x-stepcode-queue-id"
const QUEUE_STATE_HEADER = "x-stepcode-queue-state"
const QUEUE_REASON_HEADER = "x-stepcode-queue-reason"
const RETRY_AFTER_MS_HEADER = "retry-after-ms"
/** 轮询时只带非 body 头；`accept` 由控制头自己固定为 application/json。 */
const BODY_HEADERS = new Set([
  "content-length",
  "content-type",
  "content-encoding",
  "transfer-encoding",
  "accept",
])

const DEFAULT_POLL_INTERVAL_MS = 5_000
const POLL_TIMEOUT_MS = 10_000
const FIRST_POLL_BACKOFF_MS = 1_000
const MAX_POLL_BACKOFF_MS = 8_000
const POLL_FAILURE_BUDGET_MS = 30_000
const MAX_WAIT_MS = 20 * 60 * 1000
const CANCEL_TIMEOUT_MS = 1_000
const QUEUE_ENDED_STATUS = 410

const QUEUE_CLOSED_REASONS = new Set([
  "queue_full",
  "user_limit",
  "max_wait_exceeded",
])

/**
 * 桌面端身份头，按单次 chat 调用生成（`x-session-id` 每请求一个）。
 * 连接上显式配置过的同名头优先，用户可以用它覆盖客户端自述。
 */
export function stepfunModelHeaders(
  connection: ProviderConnection,
): Record<string, string> {
  const headers: Record<string, string> = { ...connection.headers }
  const set = (name: string, value: string) => {
    if (getHeader(headers, name) === undefined) setHeader(headers, name, value)
  }
  set("x-step-client", STEPFUN_DESKTOP_CLIENT)
  set("x-step-client-version", STEPFUN_CLIENT_VERSION)
  set("x-session-id", randomUUID())
  return headers
}

type SendFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

function queueState(response: Response): string | undefined {
  return response.status === 429 ?
      response.headers.get(QUEUE_STATE_HEADER)?.trim().toLowerCase()
    : undefined
}

function closedReason(value: string | null | undefined): string | undefined {
  const reason = value?.trim().toLowerCase()
  return reason !== undefined && QUEUE_CLOSED_REASONS.has(reason) ?
      reason
    : undefined
}

const CLOSED_REASON_TEXT: Record<string, string> = {
  queue_full: "The request queue is full. Try again later.",
  user_limit:
    "You have too many requests waiting in line. Wait for them to finish and try again.",
  max_wait_exceeded: "The request waited in line too long. Try again later.",
}

/** 队列终态折叠成上游响应，交给统一的上游失败处理。 */
function queueEnded(reason?: string, message?: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        message:
          message
          ?? CLOSED_REASON_TEXT[reason ?? ""]
          ?? "The request queue was closed.",
        type: "queue_closed",
        code: "queue_closed",
        ...(reason ? { reason } : {}),
      },
    }),
    {
      status: QUEUE_ENDED_STATUS,
      headers: {
        "content-type": "application/json",
        "x-should-retry": "false",
      },
    },
  )
}

function nonNegativeInteger(value: unknown): number | undefined {
  const parsed =
    typeof value === "string" && value.trim() !== "" ? Number(value) : value
  return (
      typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0
    ) ?
      parsed
    : undefined
}

function pollIntervalMs(value: unknown): number {
  return nonNegativeInteger(value) ?? DEFAULT_POLL_INTERVAL_MS
}

interface QueueStatus {
  state?: string
  position?: number
  retryAfterMs?: number
  reason?: string
}

function readQueueStatus(payload: unknown): QueueStatus | undefined {
  if (typeof payload !== "object" || payload === null) return undefined
  const record = payload as Record<string, unknown>
  const state =
    typeof record.state === "string" ? record.state.trim().toLowerCase() : ""
  if (state !== "waiting" && state !== "ready" && state !== "closed") {
    return undefined
  }
  return {
    state,
    position: nonNegativeInteger(record.position),
    retryAfterMs:
      nonNegativeInteger(record.retry_after_ms) ?? DEFAULT_POLL_INTERVAL_MS,
    reason: closedReason(
      typeof record.reason === "string" ? record.reason : undefined,
    ),
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * 包一层连接级 fetch：StepFun 自家域名上的请求带 `x-stepcode-queue-id`
 * 发出，429 + `waiting` 时按桌面端的 `/stepcode/v1/queue` 协议轮候、放行
 * 后重发；非 StepFun 域名直接透传。
 */
export function createStepfunModelSend(
  connection: ProviderConnection,
  options: { fetch?: SendFn } = {},
): SendFn {
  const base: SendFn =
    options.fetch
    ?? ((input, init) =>
      defaultFetch(
        input,
        withProxyUrl(init ?? {}, getConnectionProxyUrl(connection)),
      ))
  return async (input, init) => {
    const original = new Request(String(input), init)
    let queueBase: string | undefined
    let queuePathname = ""
    try {
      const url = new URL(original.url)
      if (STEPFUN_QUEUE_HOSTS.has(url.hostname)) {
        queueBase = `${url.origin}${QUEUE_PATH}`
        queuePathname = url.pathname
      }
    } catch {
      queueBase = undefined
    }
    if (
      !queueBase
      || queuePathname === QUEUE_PATH
      || queuePathname.startsWith(`${QUEUE_PATH}/`)
    ) {
      return base(original)
    }

    const queueId = randomUUID()
    const headers = new Headers(original.headers)
    headers.set(QUEUE_ID_HEADER, queueId)
    const body =
      original.body !== null ?
        new Uint8Array(await original.arrayBuffer())
      : undefined
    const send = (signal: AbortSignal | undefined) =>
      base(original.url, {
        method: original.method,
        headers,
        ...(body !== undefined ? { body: body.slice() } : {}),
        ...(signal ? { signal } : {}),
      })

    const controlHeaders = new Headers({ accept: "application/json" })
    for (const [name, value] of headers) {
      if (!BODY_HEADERS.has(name)) controlHeaders.set(name, value)
    }
    const leave = async (): Promise<void> => {
      try {
        const response = await base(`${queueBase}/cancel`, {
          method: "POST",
          headers: controlHeaders,
          signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
        })
        await response.body?.cancel().catch(() => {})
      } catch {
        // best-effort
      }
    }
    const settle = async (response: Response): Promise<Response> => {
      if (queueState(response) === "closed") {
        await response.body?.cancel().catch(() => {})
        return queueEnded(
          closedReason(response.headers.get(QUEUE_REASON_HEADER)),
        )
      }
      return response
    }

    const caller = init?.signal ?? undefined
    let response = await send(caller)
    if (queueState(response) !== "waiting") return settle(response)

    let delay = pollIntervalMs(response.headers.get(RETRY_AFTER_MS_HEADER))
    await response.body?.cancel().catch(() => {})

    const deadline = Date.now() + MAX_WAIT_MS
    let lastSuccess = Date.now()
    let failures = 0
    try {
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          await leave()
          return queueEnded("max_wait_exceeded")
        }
        await sleep(Math.min(delay, remaining), caller)

        let status: QueueStatus | undefined
        try {
          const polled = await base(queueBase, {
            method: "GET",
            headers: controlHeaders,
            signal:
              caller ?
                AbortSignal.any([caller, AbortSignal.timeout(POLL_TIMEOUT_MS)])
              : AbortSignal.timeout(POLL_TIMEOUT_MS),
          })
          if (polled.ok) {
            status = readQueueStatus(await polled.json().catch(() => undefined))
          } else {
            if (polled.status === 401 || polled.status === 403) return polled
            await polled.body?.cancel().catch(() => {})
            if (polled.status === 404) {
              status = { state: "closed", retryAfterMs: delay }
            } else if (polled.status !== 429 && polled.status < 500) {
              await leave()
              return queueEnded(
                undefined,
                `Queue status request failed with HTTP ${polled.status}`,
              )
            }
          }
        } catch (error) {
          if (caller?.aborted) throw error
        }
        if (caller?.aborted) {
          throw caller.reason ?? new DOMException("Aborted", "AbortError")
        }

        if (!status) {
          if (Date.now() - lastSuccess < POLL_FAILURE_BUDGET_MS) {
            delay = Math.min(
              FIRST_POLL_BACKOFF_MS * 2 ** failures,
              MAX_POLL_BACKOFF_MS,
            )
            failures += 1
            continue
          }
          // 状态接口持续不可用时按「已放行」乐观重发（与桌面端一致）。
          status = { state: "ready", retryAfterMs: delay }
        }

        lastSuccess = Date.now()
        failures = 0
        delay = status.retryAfterMs ?? DEFAULT_POLL_INTERVAL_MS
        if (status.state === "closed") return queueEnded(status.reason)
        if (status.state === "waiting") continue

        // state === "ready"
        response = await send(caller)
        if (queueState(response) !== "waiting") return settle(response)
        delay = pollIntervalMs(response.headers.get(RETRY_AFTER_MS_HEADER))
        await response.body?.cancel().catch(() => {})
      }
    } catch (error) {
      if (caller?.aborted) await leave()
      throw error
    }
  }
}
