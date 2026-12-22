import { events } from "fetch-event-stream"
import {
  observeUpstreamResponse,
  performanceFetch,
} from "~/lib/upstream-performance"

import { HTTPError } from "~/lib/error"
import { observeDiagnosticWire } from "~/lib/stream-diagnostics"
import {
  getConnectionProxyUrl,
  type ApiCredential,
  type ProviderConnection,
} from "~/lib/provider-connections"
import { readResponseBytes } from "~/lib/request-body"
import { withProxyUrl } from "~/services/oauth/fetch"

/**
 * Standard OpenAI / Anthropic-compatible resource paths that live under `/v1`.
 * Relative discovery endpoints outside this set are joined as-is.
 */
const VERSIONED_API_PATHS = new Set([
  "/messages",
  "/chat/completions",
  "/embeddings",
  "/models",
  "/responses",
])

/** True when the URL path already ends with an API version segment (`/v1`, `/v1beta`, …). */
const API_VERSION_SUFFIX = /\/v\d+(?:[a-z][\w.]*)?$/i

/**
 * Join an upstream base URL with a relative API path.
 *
 * Many providers document a "root" like `https://ark.../api/coding` while the
 * real endpoints live at `.../api/coding/v1/messages`. Users often paste the
 * root without `/v1`. When the path is a known v1 resource and the base has no
 * version suffix, `/v1` is inserted automatically:
 *
 *   joinUrl("https://host/api/coding", "/messages")
 *     → "https://host/api/coding/v1/messages"
 *   joinUrl("https://host/api/coding/v1", "/messages")
 *     → "https://host/api/coding/v1/messages"
 *   joinUrl("https://host/custom", "/list-models")
 *     → "https://host/custom/list-models"   (unchanged — not a standard path)
 */
export function joinUrl(baseUrl: string, path: string): string {
  const trimmedBase = baseUrl.trim().replace(/\/+$/, "")
  let trimmedPath = path.trim()
  if (!trimmedPath.startsWith("/")) {
    trimmedPath = `/${trimmedPath}`
  }

  // Absolute override (rare for discovery endpoints).
  if (/^https?:\/\//i.test(trimmedPath)) {
    return trimmedPath
  }

  const pathOnly = trimmedPath.split("?")[0] ?? trimmedPath
  const shouldInjectV1 =
    VERSIONED_API_PATHS.has(pathOnly)
    && !API_VERSION_SUFFIX.test(trimmedBase)
    && !/^\/v\d+(?:\/|$)/i.test(trimmedPath)

  if (shouldInjectV1) {
    trimmedPath = `/v1${trimmedPath}`
  }

  return `${trimmedBase}${trimmedPath}`
}

/** Set a header, removing any existing header whose name matches
 * case-insensitively. The final record keeps the casing of `name`.
 */
export function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      Reflect.deleteProperty(headers, key)
    }
  }
  headers[name] = value
}

/** Remove all headers whose names match `name` case-insensitively. */
export function removeHeader(
  headers: Record<string, string>,
  name: string,
): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      Reflect.deleteProperty(headers, key)
    }
  }
}

/** Look up a header value case-insensitively. */
export function getHeader(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

export function buildBaseHeaders(
  connection: ProviderConnection,
  credential: ApiCredential,
): Record<string, string> {
  const headers: Record<string, string> = {}

  setHeader(headers, "Content-Type", "application/json")
  setHeader(headers, "Accept", "application/json")

  for (const [name, value] of Object.entries(connection.headers ?? {})) {
    setHeader(headers, name, value)
  }

  if (credential.value) {
    if (credential.authMode === "bearer") {
      setHeader(headers, "Authorization", `Bearer ${credential.value}`)
    } else {
      const headerName = credential.headerName ?? "Authorization"
      setHeader(headers, headerName, credential.value)
    }
  }
  return headers
}

/**
 * 把连接上配置的代理接到本次 fetch 的 `proxy` 选项上。
 *
 * 运行时是 Bun，只有两个代理开关真的生效：
 *   - 进程级 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量（Bun 自带）；
 *   - 显式 `init.proxy`（Bun 原生 fetch 选项）。
 * `~/lib/proxy` 的 undici 全局 dispatcher 在 Bun 下是空操作，所以连接级
 * 代理必须逐请求透传，不能依赖环境变量。
 *
 * 没有配置代理时原样返回 `init`（不写 `proxy: undefined`：Bun 对显式的
 * `undefined` 会退回环境变量，行为与省略一致，但保持对象干净便于断言）。
 */
export function connectionFetchInit(
  connection: ProviderConnection,
  init: RequestInit,
): RequestInit & { proxy?: string } {
  return withProxyUrl(init, getConnectionProxyUrl(connection))
}

/**
 * 注入用的连接级 `fetch` 实现：给需要**自己发请求**的旁路使用（目前是
 * CodeBuddy 的图片内联取回），保证旁路与 adapter 自身的上游请求走同一条
 * 出站路径 —— 漏传时不会报错，只会静默绕过代理直连。
 *
 * `connectionFetchInit` 只包 `init`；这里给出整个实现，便于以
 * `options.fetch` 的形式注入。`preconnect` 是 Bun fetch 类型上的必需属性，
 * 转发给全局 fetch。
 */
export function connectionFetch(
  connection: ProviderConnection,
): typeof globalThis.fetch {
  const impl = ((
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> =>
    performanceFetch(
      input,
      connectionFetchInit(connection, init ?? {}),
    )) as typeof globalThis.fetch
  impl.preconnect = (url, options) => globalThis.fetch.preconnect(url, options)
  return impl
}

interface UpstreamFailureOptions {
  /**
   * 跳过账号级惩罚标记（冷却/鉴权/配额状态写入与持久化），仅抛错。
   * 调用方已做更细粒度落库时使用（如 CodeBuddy 6004 只冷却模型）。
   */
  skipAccountPenalty?: boolean
  /**
   * 显式重试间隔（毫秒）。跳过账号级惩罚时 credential.cooldownUntil 未设置，
   * 客户端拿不到 Retry-After；调用方可用上游明示的重置时间补齐。
   */
  retryAfterMs?: number
}

/**
 * 把上游失败转成带状态码的 HTTPError。
 *
 * 只做分类与 Retry-After 补齐，**不**改写 credential 状态：错误浮出后由
 * `dispatch/cooldown.ts` 的 `markCooldown` 统一结算。历史上这里也写过一次，
 * 但适配器拿到的是 `{ ...credential }` 浅拷贝，惩罚落在临时对象上永远不落库；
 * 同时 dispatch 又结算一次，同一失败有两条记账路径。
 *
 * 例外：`skipAccountPenalty` 的调用方（CodeBuddy 6004 只冷却模型）依旧自己
 * 落库，因为它的语义比账号级结算更细。
 */
export async function handleUpstreamFailure(
  response: Response,
  credential: ApiCredential,
  contextMessage: string,
  _adapterName: string,
  opts?: UpstreamFailureOptions,
): Promise<never> {
  const body = await readResponseBytes(
    response.clone() as unknown as Response,
    1024 * 1024,
  )
    .then((bytes) => new TextDecoder().decode(bytes))
    .catch(() => "")

  const responseWithRetryAfter = buildResponseWithRetryAfter(
    response,
    body,
    credential,
    opts?.retryAfterMs,
  )
  throw new HTTPError(contextMessage, responseWithRetryAfter, body)
}

function buildResponseWithRetryAfter(
  response: Response,
  body: string,
  credential: ApiCredential,
  explicitRetryAfterMs?: number,
): Response {
  const headers = new Headers(response.headers)
  // Dispatch records the credential cooldown only after this error surfaces, so
  // the adapter has to derive the backoff hint from what the upstream itself
  // said: its Retry-After, then any cooldown already on the credential.
  const cooldownUntil = credential.cooldownUntil
  const remainingMs =
    cooldownUntil && cooldownUntil > Date.now() ? cooldownUntil - Date.now()
    : explicitRetryAfterMs && explicitRetryAfterMs > 0 ? explicitRetryAfterMs
    : parseRetryAfterMsFromResponse(response)
  if (remainingMs) {
    const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
    headers.set("Retry-After", String(remainingSeconds))
    headers.set("retry-after-ms", String(remainingMs))
    headers.set("x-ratelimit-reset", String(remainingSeconds))
  }
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** Upstream-declared backoff (Retry-After seconds or HTTP date), in ms. */
function parseRetryAfterMsFromResponse(response: Response): number | undefined {
  const raw = response.headers.get("retry-after")
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const date = Date.parse(raw)
  if (Number.isNaN(date)) return undefined
  const remaining = date - Date.now()
  return remaining > 0 ? remaining : undefined
}

// ─── Streaming error detection helpers ─────────────────────────────────────

interface SimpleSseEvent {
  event?: string
  data?: string
}

interface JsonErrorPayload {
  message?: string
  code?: number | string
  status_code?: number | string
  status?: number | string
  type?: string
  resets_at?: number
  resets_in_seconds?: number
}

interface JsonStreamEvent {
  error?: JsonErrorPayload
  type?: string
  response?: { error?: JsonErrorPayload }
}

/**
 * SSE 首包超时（毫秒）。上游偶发会把连接挂起很久才回包（实测 LobsterAI
 * deepseek 曾挂 203s 才回 500），此前 `safeSseStream` 无限等首个事件，
 * failover 迟迟不触发。超时后抛 504（归类为 server_error，会正常 failover
 * 到下一个 target；account-managed 不冷却 connection，普通 credential 按
 * COOLDOWN_5XX_MS 冷却 30s）。
 *
 * 可用 `UPSTREAM_SSE_FIRST_BYTE_TIMEOUT_MS` 覆盖，设为 0 关闭。
 * 注意只约束首包：流一旦开始，后续消费由各路由的流式收尾负责，不影响
 * 正常的大输出/长推理（它们的 TTFT 之后不再受此限）。
 */
const DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS = 120_000

export function resolveSseFirstByteTimeoutMs(): number {
  const raw = process.env["UPSTREAM_SSE_FIRST_BYTE_TIMEOUT_MS"]
  if (raw === undefined) return DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS
  }
  return parsed
}

interface SafeSseStreamOptions<T> {
  /** 覆盖首包超时（毫秒），测试用；不传则走环境变量/默认值。 */
  firstByteTimeoutMs?: number
  /** Keep dispatch in charge until the stream can be safely handed off. */
  ready?: (event: T) => boolean
}

/**
 * Peek at the first SSE event from a streaming response to detect errors
 * that would otherwise bypass failover (HTTP 200 with error in SSE body).
 * If an error is detected, throws an HTTPError. Otherwise returns a new
 * async iterable that includes the first event and continues the stream.
 *
 * 首个事件带超时：超时未到包同样抛 HTTPError（504），调用方 failover。
 */
export async function safeSseStream<T>(
  response: Response,
  isError: (event: T) => HTTPError | null,
  opts?: SafeSseStreamOptions<T>,
): Promise<AsyncIterable<T>> {
  const cancelController = new AbortController()
  const raw = events(
    response,
    cancelController.signal,
  ) as unknown as AsyncIterable<T>
  const iterator = raw[Symbol.asyncIterator]()
  const prefix: Array<IteratorYieldResult<T>> = []
  const ready = opts?.ready
  const first = await nextWithFirstByteTimeout(
    iterator,
    opts?.firstByteTimeoutMs,
    cancelController,
    ready
      && (async () => {
        // Bound the buffered control frames as well as the wait. A provider
        // can keep sending metadata forever without producing an answer.
        while (prefix.length < 32) {
          const next = await iterator.next()
          if (next.done) break
          observeDiagnosticWire(next.value)
          const error = isError(next.value)
          if (error) throw error
          if (ready(next.value)) return next
          prefix.push(next)
        }
        throw new HTTPError(
          "Upstream stream returned no usable output",
          new Response(null, { status: 502 }),
        )
      }),
  )
  if (first.done) return raw
  if (!ready) observeDiagnosticWire(first.value)
  observeUpstreamResponse(response)

  let closed = false
  let reading = false
  const closeUpstream = async (): Promise<void> => {
    if (closed) return
    closed = true
    cancelController.abort()
    // fetch-event-stream only calls `reader.cancel()` at the top of its loop
    // when `signal.aborted` is true. Stepping once from a suspended `yield`
    // hits that check and cascades cancellation to `response.body`.
    if (!reading) {
      try {
        await iterator.next()
      } catch {
        // Preserve caller errors while releasing the upstream response body.
      }
    }
    try {
      await iterator.return?.()
    } catch {
      // Ignore teardown errors.
    }
  }

  const error = ready ? null : isError(first.value)
  if (error) {
    await closeUpstream()
    throw error
  }

  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      let prefixIndex = 0
      let yieldedFirst = false
      return {
        async next(): Promise<IteratorResult<T>> {
          if (prefixIndex < prefix.length) return prefix[prefixIndex++]
          if (!yieldedFirst) {
            yieldedFirst = true
            return first
          }
          reading = true
          try {
            const next = await iterator.next()
            if (!next.done) observeDiagnosticWire(next.value)
            return next
          } finally {
            reading = false
          }
        },
        async return(): Promise<IteratorResult<T>> {
          await closeUpstream()
          return { done: true, value: undefined }
        },
        async throw(err?: unknown): Promise<IteratorResult<T>> {
          await closeUpstream()
          throw err
        },
      }
    },
  }
}

/**
 * 带首包超时的 `iterator.next()`。超时后尝试 `iterator.return()` 释放
 * 响应体（不断开到底层 fetch 的引用不断，连接由服务端关闭/GC 回收），
 * 然后抛 504 让 dispatch failover。
 */
async function nextWithFirstByteTimeout<T>(
  iterator: AsyncIterator<T>,
  overrideMs?: number,
  cancelController?: AbortController,
  read?: () => Promise<IteratorResult<T>>,
): Promise<IteratorResult<T>> {
  const timeoutMs = overrideMs ?? resolveSseFirstByteTimeoutMs()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!(timeoutMs > 0)) {
      if (read) return await read()
      return iterator.next()
    }
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new HTTPError(
            `Upstream timed out waiting for first response chunk (${timeoutMs}ms)`,
            new Response(null, { status: 504 }),
          ),
        )
      }, timeoutMs)
    })
    return await Promise.race([read ? read() : iterator.next(), timeout])
  } catch (error) {
    cancelController?.abort()
    // Release the body without blocking failover on it: `return()` on a
    // stalled SSE iterator may itself never settle (it waits behind the same
    // parked read), so fire-and-forget it. The dangling socket is reclaimed
    // when the upstream closes it or the response is GC'd.
    void (async () => {
      try {
        // A probe can reject while the parser is suspended at a frame.
        // Resume it once so it sees the abort and cancels its reader.
        if (read) await iterator.next()
        await iterator.return?.()
      } catch {
        // Preserve the timeout error while still releasing the response body.
      }
    })()
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function parseStatusCode(raw: number | string | undefined): number {
  if (typeof raw === "number") return raw
  if (typeof raw === "string") return Number.parseInt(raw, 10) || 500
  return 500
}

/**
 * Detect errors in OpenAI-compatible SSE streams.
 * Format: data={"error":{"message":"...","code":401}}
 */
export function detectOpenAIStreamError(e: SimpleSseEvent): HTTPError | null {
  if (!e.data) return null
  try {
    const parsed = JSON.parse(e.data) as JsonStreamEvent
    if (!parsed.error) return null
    const rawCode =
      parsed.error.code ?? parsed.error.status_code ?? parsed.error.status
    const code = parseStatusCode(rawCode)
    // 上游业务码可能超出合法 HTTP status 范围（如 CodeBuddy 6004 模型限流），
    // Response 构造器只接受 101 或 200-599，越界直接 RangeError（此前被外层
    // catch 吞掉返回 null，错误帧被当数据帧静默透传）。越界统一回落 500，
    // 业务语义由 body 里的 code 字段保留给上层判定。
    const status = code >= 200 && code <= 599 ? code : 500
    return new HTTPError(
      parsed.error.message ?? "upstream streaming error",
      new Response(null, { status }),
      e.data,
    )
  } catch {
    return null
  }
}

interface AnthropicStreamErrorOptions {
  /**
   * Use `error.type` as the message when the frame carries no
   * `error.message`. The `event: error` branch already does this; callers
   * whose wire sends bare `data` frames (Mimo's WebSocket bridge) opt in to
   * keep their historical log text.
   */
  typeAsMessageFallback?: boolean
}

/**
 * Detect errors in Anthropic-compatible SSE streams.
 * Format: event=error data={"type":"error","error":{...}}
 */
export function detectAnthropicStreamError(
  e: SimpleSseEvent,
  opts?: AnthropicStreamErrorOptions,
): HTTPError | null {
  if (e.event === "error") {
    let message = "upstream streaming error"
    if (e.data) {
      try {
        const parsed = JSON.parse(e.data) as JsonStreamEvent
        message = parsed.error?.message ?? parsed.error?.type ?? message
      } catch {
        /* ignore parse errors */
      }
    }
    return new HTTPError(
      message,
      new Response(null, { status: 500 }),
      e.data ?? "",
    )
  }
  if (e.data) {
    try {
      const parsed = JSON.parse(e.data) as JsonStreamEvent
      if (parsed.type === "error") {
        return new HTTPError(
          parsed.error?.message
            ?? (opts?.typeAsMessageFallback ? parsed.error?.type : undefined)
            ?? "upstream streaming error",
          new Response(null, { status: 500 }),
          e.data,
        )
      }
    } catch {
      /* ignore parse errors */
    }
  }
  return null
}

/**
 * Detect errors in Copilot Responses API SSE streams.
 * Format: data={"type":"response.failed","error":{...}}
 *         data={"type":"error","error":{...}}
 *
 * Codex usage_limit_reached errors (plan quota depleted) are promoted to
 * HTTP 429 so that downstream classifyUpstreamError/shouldFailover handle
 * them correctly — quota exhaustion must NOT trigger failover.
 * Mirrors CPA's codexTerminalStreamErr → newCodexStatusErr promotion.
 */
export function detectResponsesStreamError(
  e: SimpleSseEvent,
): HTTPError | null {
  if (!e.data) return null
  try {
    const parsed = JSON.parse(e.data) as JsonStreamEvent
    const type = typeof parsed.type === "string" ? parsed.type : ""
    // Some OpenAI-compatible relays put a bare {"error":{...}} frame on an
    // SSE stream without the Responses `type` wrapper. Treat it as an error
    // instead of forwarding an untyped event to a strict Responses client.
    const bareError = !type && parsed.error != null
    if (type !== "response.failed" && type !== "error" && !bareError) {
      return null
    }

    // Extract the error payload — response.failed uses response.error,
    // error uses top-level error.
    const errorPayload =
      type === "response.failed" ?
        (parsed.response?.error ?? parsed.error)
      : parsed.error

    // Promote usage_limit_reached to 429 so that downstream
    // classifyUpstreamError/shouldFailover handle them correctly — quota
    // exhaustion must NOT trigger failover to another account of the same
    // provider in the same request. The body keeps the refusal's own fields
    // (the wire rewrite in forwardError turns it into a retryable
    // rate-limit answer when it dates its reset).
    if (
      errorPayload
      && typeof errorPayload === "object"
      && errorPayload.type === "usage_limit_reached"
    ) {
      const headers = new Headers()
      if (typeof errorPayload.resets_in_seconds === "number") {
        headers.set("Retry-After", String(errorPayload.resets_in_seconds))
      }
      return new HTTPError(
        errorPayload.message ?? "usage limit reached",
        new Response(null, { status: 429, headers }),
        JSON.stringify({ error: errorPayload }),
      )
    }

    if (bareError) {
      const bare = detectOpenAIStreamError(e)
      if (bare) return bare
    }

    const message =
      errorPayload && typeof errorPayload === "object" ? errorPayload.message
      : typeof errorPayload === "string" ? errorPayload
      : undefined
    return new HTTPError(
      message ?? (type || "upstream streaming error"),
      new Response(null, { status: 500 }),
      e.data,
    )
  } catch {
    /* ignore parse errors */
  }
  return null
}
