/**
 * Gemini App calls over HTTP/2 gRPC (`RobinService/ProcessQuery` for a turn,
 * `GetUsageInfo` for quota, `GetUserStatus` for the subscription tier).
 *
 * Bun's fetch cannot speak gRPC, so this uses `node:http2`. A connection
 * proxy is honoured with an HTTP CONNECT tunnel, since the fetch `proxy`
 * option does not reach this client. One connection per turn: turns are long
 * and the handshake is ~150 ms of a multi-second reply.
 */

import http from "node:http"
import http2 from "node:http2"
import https from "node:https"
import { isIP, type Socket } from "node:net"
import tls from "node:tls"
import { promisify } from "node:util"
import { gzip } from "node:zlib"

import { HTTPError } from "~/lib/error"

import {
  buildGeminiAppStatusRequest,
  decodeGeminiAppFrame,
  decodeGeminiAppTier,
  decodeGeminiAppUsage,
  GeminiAppProtocolError,
  GrpcFrameReader,
  MAX_MESSAGE_BYTES,
  MAX_NATIVE_TOOL_STATUS_REPORTS,
  type GeminiAppFrame,
  type GeminiAppUsageRow,
} from "~/services/gemini-app/wire"

const HOST = "robinfrontend-pa.googleapis.com"
const SERVICE = "/assistant.mobile.robin.RobinService"
const USER_AGENT = /^[\x21-\x7e](?:[\x20-\x7e]{0,254}[\x21-\x7e])?$/

/**
 * The User-Agent for every call to Google. A project name would single this
 * traffic out (gemini-app2api #37), so the default is Node's own `node`, as
 * upstream sends; a printable `GEMINI_USER_AGENT` replaces it.
 */
export function geminiAppUserAgent(): string {
  const value = process.env.GEMINI_USER_AGENT?.trim()
  return value && USER_AGENT.test(value) ? value : "node"
}

function upstreamError(
  status: number,
  message: string,
  code?: string,
): HTTPError {
  const body = JSON.stringify({
    error: { message, type: "upstream_error", ...(code ? { code } : {}) },
  })
  return new HTTPError(message, new Response(body, { status }), body)
}

async function tunnel(
  proxyUrl: string,
  signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  const proxy = new URL(proxyUrl)
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw upstreamError(
      502,
      `Gemini App cannot use a ${proxy.protocol} proxy; use an HTTP proxy`,
    )
  }
  const headers: Record<string, string> = { host: `${HOST}:443` }
  if (proxy.username || proxy.password) {
    const user = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    headers["proxy-authorization"] =
      `Basic ${Buffer.from(user).toString("base64")}`
  }
  const socket = await new Promise<Socket>((resolve, reject) => {
    const host = proxy.hostname.replace(/^\[|\]$/g, "")
    const request = (proxy.protocol === "https:" ? https : http).request({
      host,
      port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${HOST}:443`,
      headers,
      signal,
      // TLS to an https:// proxy is checked against the proxy, not the Host
      // header naming Google (gemini-app2api #36); an IP literal sends no SNI.
      ...(proxy.protocol === "https:" && {
        agent: false,
        servername: isIP(host) ? "" : host,
      }),
    })
    request.once("connect", (response, raw) => {
      if (response.statusCode === 200) resolve(raw)
      else {
        raw.destroy()
        reject(
          upstreamError(
            502,
            `Gemini App proxy CONNECT returned ${response.statusCode}`,
          ),
        )
      }
    })
    request.once("error", reject)
    request.end()
  })
  return new Promise((resolve, reject) => {
    const secure = tls.connect(
      { socket, servername: HOST, ALPNProtocols: ["h2"], signal },
      () => resolve(secure),
    )
    secure.once("error", reject)
  })
}

/** gRPC/HTTP failures as the HTTP statuses dispatch already understands. */
function statusError(
  httpStatus: number,
  grpcStatus: number | undefined,
  message: string,
) {
  const detail = message ? `: ${message}` : ""
  if (grpcStatus === 9 || /terms of service|tos_not_accepted/i.test(message)) {
    return upstreamError(
      502,
      `Gemini App requires accepting Google's Gemini Terms of Service for this account; accept them in the Gemini App (https://gemini.google.com) and retry${detail}`,
      "NATIVE_PRECONDITION_REQUIRED",
    )
  }
  if (httpStatus === 401 || grpcStatus === 16)
    return upstreamError(401, `Gemini App rejected the sign-in${detail}`)
  if (httpStatus === 403 || grpcStatus === 7)
    return upstreamError(403, `Gemini App denied access${detail}`)
  if (httpStatus === 429 || grpcStatus === 8)
    return upstreamError(429, `Gemini App rate limit${detail}`)
  return upstreamError(
    502,
    `Gemini App failed (HTTP ${httpStatus}, gRPC ${grpcStatus ?? "-"})${detail}`,
  )
}

// Cumulative snapshots repeat prior output. Bound the unread backlog separately
// from the lifetime traffic, including unrecognised messages and partial frames.
const MAX_FRAMES = 4096
const MAX_QUEUED_BYTES = 8 * 1024 * 1024
const MAX_WIRE_BYTES = 256 * 1024 * 1024

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const CONNECT_TIMEOUT_ENV = "GEMINI_CONNECT_TIMEOUT_MS"
const DEFAULT_PING_INTERVAL_MS = 15_000
const MIN_PING_INTERVAL_MS = 1_000
const MAX_PING_INTERVAL_MS = 300_000
const PING_TIMEOUT_MS = 30_000
const PING_INTERVAL_ENV = "GATEWAY_HTTP2_PING_INTERVAL_MS"
const REQUEST_GZIP_ENV = "GEMINI_REQUEST_GZIP"
const GZIP_MIN_FRAME_BYTES = 1024
const gzipAsync = promisify(gzip)
// Continuation turns can take seconds after model completion to persist the
// turn and emit the next handle/trailers; give them a longer post-complete grace.
const CONTINUATION_POST_COMPLETE_GRACE_MS = 15_000

/** Opt-in outbound gRPC frame gzip (`GEMINI_REQUEST_GZIP=1`, default off). */
export function resolveGeminiAppRequestGzip(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[REQUEST_GZIP_ENV]
  if (typeof raw !== "string") return false
  const normalized = raw.trim().toLowerCase()
  return normalized === "1" || normalized === "true"
}

/**
 * Re-frame an outgoing turn body, compressing frames >= 1 KiB at gzip level 1
 * when they shrink, and flagging each compressed gRPC message.
 */
export async function encodeGeminiAppRequestFrames(
  body: Buffer,
  enabled: boolean,
): Promise<{ body: Buffer; compressed: boolean }> {
  if (!enabled) return { body, compressed: false }
  const frames: Array<Buffer> = []
  let offset = 0
  let anyCompressed = false
  while (offset + 5 <= body.length) {
    const flag = body[offset]
    const length = body.readUInt32BE(offset + 1)
    const end = offset + 5 + length
    if (flag !== 0 || end > body.length)
      throw new Error("Gemini App: invalid request frame")
    let payload = body.subarray(offset + 5, end)
    let outFlag = 0
    if (payload.length >= GZIP_MIN_FRAME_BYTES) {
      const compressed = await gzipAsync(payload, { level: 1 })
      if (
        compressed.length < payload.length
        && compressed.length <= MAX_MESSAGE_BYTES
      ) {
        payload = compressed
        outFlag = 1
        anyCompressed = true
      }
    }
    const header = Buffer.alloc(5)
    header[0] = outFlag
    header.writeUInt32BE(payload.length, 1)
    frames.push(header, payload)
    offset = end
  }
  if (offset !== body.length)
    throw new Error("Gemini App: invalid request frames")
  return { body: Buffer.concat(frames), compressed: anyCompressed }
}

function resolveGeminiAppConnectTimeoutMs(
  value?: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid Gemini App connect timeout")
    }
    return value
  }
  const raw = env[CONNECT_TIMEOUT_ENV]
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_CONNECT_TIMEOUT_MS
  }
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw.trim())) {
    throw new Error(`Invalid ${CONNECT_TIMEOUT_ENV}`)
  }
  const parsed = Number(raw.trim())
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid ${CONNECT_TIMEOUT_ENV}`)
  }
  return parsed
}

/** Operator override for keepalive PING cadence; `0` disables it. */
function resolveGeminiAppPingIntervalMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env[PING_INTERVAL_ENV]
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_PING_INTERVAL_MS
  }
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw.trim())) {
    throw new Error(`Invalid ${PING_INTERVAL_ENV}`)
  }
  const value = Number(raw.trim())
  if (
    !Number.isSafeInteger(value)
    || value > MAX_PING_INTERVAL_MS
    || (value > 0 && value < MIN_PING_INTERVAL_MS)
  ) {
    throw new Error(`Invalid ${PING_INTERVAL_ENV}`)
  }
  return value
}

const idleMs = {
  initial: 60_000,
  generation: 180_000,
  text: 15_000,
  tool: 6_000,
  completion: 2_000,
}
type Phase = keyof typeof idleMs

interface KeepalivePing {
  noteInbound(): void
  stop(): void
}

/**
 * Idle-gated HTTP/2 keepalive: inbound DATA already proves liveness, so PING
 * only during silent prefill/thinking gaps. Self-rescheduling timeout, not a
 * fixed-phase interval, so the first PING is never delayed by a full extra tick.
 */
function startKeepalivePing(
  client: http2.ClientHttp2Session,
  pingIntervalMs: number,
  isFinished: () => boolean,
  onTimeout: (message: string) => void,
): KeepalivePing {
  let pingTimer: ReturnType<typeof setTimeout> | undefined
  let pingAckTimer: ReturnType<typeof setTimeout> | undefined
  let pingInFlight = false
  let stopped = false
  let lastInboundAt = Date.now()
  const stop = () => {
    stopped = true
    if (pingTimer) {
      clearTimeout(pingTimer)
      pingTimer = undefined
    }
    if (pingAckTimer) {
      clearTimeout(pingAckTimer)
      pingAckTimer = undefined
    }
    pingInFlight = false
  }
  if (pingIntervalMs <= 0 || typeof client.ping !== "function") {
    return {
      noteInbound() {
        lastInboundAt = Date.now()
      },
      stop,
    }
  }
  const armPing = (delayMs: number) => {
    pingTimer = setTimeout(() => {
      pingTimer = undefined
      if (stopped || isFinished()) return
      if (
        client.closed
        || client.destroyed
        || client.connecting
        || pingInFlight
      ) {
        armPing(pingIntervalMs)
        return
      }
      const idle = Date.now() - lastInboundAt
      if (idle < pingIntervalMs) {
        armPing(Math.max(1, pingIntervalMs - idle))
        return
      }
      armPing(pingIntervalMs)
      pingInFlight = true
      let sent = false
      try {
        sent = client.ping((err: (Error & { code?: string }) | null) => {
          if (pingAckTimer) {
            clearTimeout(pingAckTimer)
            pingAckTimer = undefined
          }
          pingInFlight = false
          if (stopped || isFinished()) return
          if (err) {
            if (err.code === "ERR_HTTP2_PING_CANCEL") return
            onTimeout(`Gemini App connection keepalive failed: ${err.message}`)
            return
          }
          lastInboundAt = Date.now()
        })
      } catch {
        pingInFlight = false
        return
      }
      if (sent === false) {
        pingInFlight = false
        return
      }
      if (pingInFlight) {
        pingAckTimer = setTimeout(() => {
          pingAckTimer = undefined
          if (stopped || isFinished() || !pingInFlight) return
          onTimeout("Gemini App connection keepalive timed out")
        }, PING_TIMEOUT_MS)
        pingAckTimer.unref?.()
      }
    }, delayMs)
    pingTimer.unref?.()
  }
  armPing(pingIntervalMs)
  return {
    noteInbound() {
      lastInboundAt = Date.now()
    },
    stop,
  }
}

interface CallInput {
  token: string
  body: Buffer
  proxyUrl?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** Continuation turns wait longer after completion for the next handle. */
  continuation?: boolean
  connectTimeoutMs?: number
}

/** Decode on arrival so downstream backpressure cannot delay progress clocks. */
async function* openGeminiAppCall<T>(
  method: string,
  input: CallInput,
  decode: (message: Buffer, arm: (phase: Phase) => void) => T | undefined,
): AsyncGenerator<T> {
  input.signal?.throwIfAborted()
  const controller = new AbortController()
  const { signal } = controller
  const timeoutMs = input.timeoutMs ?? 600_000
  const connectTimeoutMs = resolveGeminiAppConnectTimeoutMs(
    input.connectTimeoutMs,
  )
  const pingIntervalMs = resolveGeminiAppPingIntervalMs()
  const completionGraceMs =
    input.continuation ? CONTINUATION_POST_COMPLETE_GRACE_MS : idleMs.completion
  const timeout = (phase: string) =>
    controller.abort(upstreamError(504, `Gemini App ${phase} timed out`))
  const total = setTimeout(() => timeout("total"), timeoutMs)
  let idle: ReturnType<typeof setTimeout> | undefined
  const arm = (phase: Phase) => {
    clearTimeout(idle)
    const delay = phase === "completion" ? completionGraceMs : idleMs[phase]
    idle = setTimeout(() => timeout(phase), delay)
  }
  if (method === "ProcessQuery") arm("initial")
  const queue: Array<{ value: T; size: number } | undefined> = []
  let head = 0
  let queued = 0
  let received = 0
  let frames = 0
  let pending = 0
  let socket: tls.TLSSocket | undefined
  let client: http2.ClientHttp2Session | undefined
  let request: http2.ClientHttp2Stream | undefined
  let wake: (() => void) | undefined
  let finished = false
  let failure: unknown
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let keepalive: KeepalivePing | undefined
  let goawayCode: number | undefined
  let goawayReason = ""
  const clearConnectTimer = () => {
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = undefined
    }
  }
  const cancel = () => controller.abort(input.signal?.reason)
  const onAbort = () => finish(signal.reason)
  function finish(error?: unknown) {
    if (finished) return
    finished = true
    failure = error
    if (error !== undefined) queue.length = 0
    clearTimeout(total)
    clearTimeout(idle)
    clearConnectTimer()
    keepalive?.stop()
    input.signal?.removeEventListener("abort", cancel)
    signal.removeEventListener("abort", onAbort)
    wake?.()
    if (request && !request.closed && !request.readableEnded)
      request.close(http2.constants.NGHTTP2_CANCEL)
    if (client) client.close()
    else socket?.destroy()
  }

  let httpStatus = 0
  let grpcStatus: number | undefined
  let grpcMessage = ""
  const readStatus = (headers: http2.IncomingHttpHeaders) => {
    clearConnectTimer()
    if (headers[":status"] !== undefined)
      httpStatus = Number(headers[":status"])
    if (headers["grpc-status"] !== undefined)
      grpcStatus = Number(headers["grpc-status"])
    const message = headers["grpc-message"]
    if (typeof message === "string" && message) {
      try {
        grpcMessage = decodeURIComponent(message)
      } catch {
        grpcMessage = message
      }
    }
  }
  const reader = new GrpcFrameReader()
  const settle = (ended: boolean) => {
    if (finished) return
    if (httpStatus !== 200 || (grpcStatus ?? 0) !== 0) {
      finish(statusError(httpStatus, grpcStatus, grpcMessage))
    } else if (!ended || reader.pending || request?.rstCode) {
      const details: Array<string> = []
      if (goawayCode !== undefined)
        details.push(
          `goaway=${goawayCode}${goawayReason ? ` ${goawayReason}` : ""}`,
        )
      if (request?.rstCode) details.push(`rst=${request.rstCode}`)
      finish(
        upstreamError(
          502,
          `Gemini App gRPC stream was truncated${details.length ? ` (${details.join(", ")})` : ""}`,
        ),
      )
    } else finish()
  }
  const data = (chunk: Buffer) => {
    if (finished) return
    keepalive?.noteInbound()
    received += chunk.length
    if (received > MAX_WIRE_BYTES)
      return finish(upstreamError(502, "Gemini App wire byte limit exceeded"))
    pending += chunk.length
    if (queued + pending > MAX_QUEUED_BYTES)
      return finish(upstreamError(502, "Gemini App queue limit exceeded"))
    try {
      for (const message of reader.push(chunk)) {
        if (++frames > MAX_FRAMES)
          return finish(
            upstreamError(502, "Gemini App frame count limit exceeded"),
          )
        const size = message.length + 5
        pending -= size
        if (frames === 1 && method === "ProcessQuery") arm("generation")
        const value = decode(message, arm)
        if (value === undefined) continue
        queued += size
        queue.push({ value, size })
      }
      if (head < queue.length) wake?.()
    } catch (error) {
      finish(unreadable(error))
    }
  }
  input.signal?.addEventListener("abort", cancel, { once: true })
  try {
    const encoded =
      resolveGeminiAppRequestGzip() ?
        await encodeGeminiAppRequestFrames(input.body, true)
      : { body: input.body, compressed: false }
    signal.throwIfAborted()
    const effectiveConnectTimeoutMs = Math.min(connectTimeoutMs, timeoutMs)
    if (
      effectiveConnectTimeoutMs > 0
      && effectiveConnectTimeoutMs < timeoutMs
    ) {
      connectTimer = setTimeout(() => {
        connectTimer = undefined
        finish(upstreamError(504, "Gemini App connection timed out"))
      }, effectiveConnectTimeoutMs)
      connectTimer.unref?.()
    }
    if (input.proxyUrl) socket = await tunnel(input.proxyUrl, signal)
    signal.throwIfAborted()
    signal.addEventListener("abort", onAbort, { once: true })
    const secure = socket
    client = http2.connect(
      `https://${HOST}`,
      secure ? { createConnection: () => secure } : {},
    )
    if (client.connecting === false) clearConnectTimer()
    client.once?.("remoteSettings", clearConnectTimer)
    client.once?.("connect", clearConnectTimer)
    try {
      client.socket?.setKeepAlive?.(true, 15_000)
    } catch {}
    client.on("error", (error) =>
      finish(
        upstreamError(502, `Gemini App connection failed: ${error.message}`),
      ),
    )
    client.on(
      "goaway",
      (code: number, _lastStreamID: number, opaqueData?: Buffer) => {
        if (finished) return
        if (Number.isInteger(code) && code >= 0 && code <= 0xffffffff)
          goawayCode = code
        if (
          Buffer.isBuffer(opaqueData)
          && opaqueData.length > 0
          && opaqueData.length <= 64
        ) {
          const reason = opaqueData.toString("utf8")
          if (reason === "too_many_pings") goawayReason = reason
        }
      },
    )
    if (pingIntervalMs > 0 && typeof client.ping === "function") {
      keepalive = startKeepalivePing(
        client,
        pingIntervalMs,
        () => finished,
        (message) => finish(upstreamError(502, message)),
      )
    }
    request = client.request({
      ":method": "POST",
      ":path": `${SERVICE}/${method}`,
      authorization: `Bearer ${input.token}`,
      "content-type": "application/grpc",
      ...(encoded.compressed ? { "grpc-encoding": "gzip" } : {}),
      "grpc-timeout": `${timeoutMs}m`,
      te: "trailers",
      "user-agent": geminiAppUserAgent(),
    })
    request.on("response", readStatus)
    request.on("trailers", readStatus)
    request.on("data", data)
    request.on("end", () => settle(true))
    request.on("close", () => settle(false))
    request.on("error", (error) =>
      finish(upstreamError(502, `Gemini App stream failed: ${error.message}`)),
    )
    request.end(encoded.body)

    for (;;) {
      input.signal?.throwIfAborted()
      if (failure !== undefined) throw failure
      const item = queue[head]
      if (item) {
        queue[head++] = undefined
        queued -= item.size
        if (head === queue.length) {
          head = 0
          queue.length = 0
        }
        yield item.value
      } else {
        if (finished) return
        await new Promise<void>((resolve) => (wake = resolve))
        wake = undefined
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    finish()
  }
}

function unreadable(error: unknown): HTTPError {
  if (error instanceof HTTPError) return error
  if (error instanceof GeminiAppProtocolError) {
    const message = `Gemini App: ${error.message}`
    const body = JSON.stringify({
      error: {
        message,
        type: "upstream_error",
        code: error.code,
        ...(error.reason ? { reason: error.reason } : {}),
      },
    })
    return new HTTPError(
      message,
      new Response(body, { status: error.status }),
      body,
    )
  }
  return upstreamError(
    502,
    `Gemini App sent an unreadable reply: ${(error as Error).message}`,
  )
}

export async function* openGeminiAppTurn(
  input: CallInput,
): AsyncGenerator<GeminiAppFrame> {
  let length = 0
  let completed = false
  let toolStatusRemaining = MAX_NATIVE_TOOL_STATUS_REPORTS
  yield* openGeminiAppCall("ProcessQuery", input, (message, arm) => {
    const frame = decodeGeminiAppFrame(message, { toolStatusRemaining })
    if (frame?.toolStatusCount) toolStatusRemaining -= frame.toolStatusCount
    if (!frame) return frame
    const text = frame.text ?? ""
    // Completion belongs to the current snapshot, not the whole stream.
    if (text.length <= length && (completed || !frame.completed)) return frame
    length = Math.max(length, text.length)
    completed = frame.completed
    if (completed) {
      // Still require clean EOF: a timeout cannot stand in for late trailers.
      arm("completion")
    } else {
      // Only shorten the wait after a closed tool fence, not mid-arguments.
      const closedTool =
        text.trimEnd().endsWith("\n```")
        && /^ {0,3}```[ \t]*tool_call[ \t]*\r?$/m.test(text)
      arm(closedTool ? "tool" : "text")
    }
    return frame
  })
}

/** The account's usage windows; the request is an empty message. */
export async function fetchGeminiAppUsage(
  input: Omit<CallInput, "body">,
): Promise<Array<GeminiAppUsageRow>> {
  const rows: Array<GeminiAppUsageRow> = []
  const body = Buffer.alloc(5) // one empty gRPC message
  for await (const batch of openGeminiAppCall(
    "GetUsageInfo",
    {
      timeoutMs: 15_000,
      ...input,
      body,
    },
    decodeGeminiAppUsage,
  )) {
    rows.push(...batch)
  }
  return rows
}

/** The account's subscription tier ("free", "plus", "pro", …), if Google names one. */
export async function fetchGeminiAppTier(
  input: Omit<CallInput, "body">,
): Promise<string | undefined> {
  let tier: string | undefined
  for await (const reply of openGeminiAppCall(
    "GetUserStatus",
    { timeoutMs: 10_000, ...input, body: buildGeminiAppStatusRequest() },
    (message) => ({ tier: decodeGeminiAppTier(message) }),
  )) {
    tier = reply.tier
  }
  return tier
}
