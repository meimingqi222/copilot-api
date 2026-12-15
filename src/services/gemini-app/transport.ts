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

import { HTTPError } from "~/lib/error"

import {
  buildGeminiAppStatusRequest,
  decodeGeminiAppFrame,
  decodeGeminiAppTier,
  decodeGeminiAppUsage,
  GrpcFrameReader,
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

function upstreamError(status: number, message: string): HTTPError {
  const body = JSON.stringify({ error: { message, type: "upstream_error" } })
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

const idleMs = {
  initial: 60_000,
  generation: 180_000,
  text: 15_000,
  tool: 6_000,
  completion: 2_000,
}
type Phase = keyof typeof idleMs

interface CallInput {
  token: string
  body: Buffer
  proxyUrl?: string
  signal?: AbortSignal
  timeoutMs?: number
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
  const timeout = (phase: string) =>
    controller.abort(upstreamError(504, `Gemini App ${phase} timed out`))
  const total = setTimeout(() => timeout("total"), timeoutMs)
  let idle: ReturnType<typeof setTimeout> | undefined
  const arm = (phase: Phase) => {
    clearTimeout(idle)
    idle = setTimeout(() => timeout(phase), idleMs[phase])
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
  const cancel = () => controller.abort(input.signal?.reason)
  const onAbort = () => finish(signal.reason)
  function finish(error?: unknown) {
    if (finished) return
    finished = true
    failure = error
    if (error !== undefined) queue.length = 0
    clearTimeout(total)
    clearTimeout(idle)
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
      finish(upstreamError(502, "Gemini App gRPC stream was truncated"))
    } else finish()
  }
  const data = (chunk: Buffer) => {
    if (finished) return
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
    if (input.proxyUrl) socket = await tunnel(input.proxyUrl, signal)
    signal.throwIfAborted()
    signal.addEventListener("abort", onAbort, { once: true })
    const secure = socket
    client = http2.connect(
      `https://${HOST}`,
      secure ? { createConnection: () => secure } : {},
    )
    client.on("error", (error) =>
      finish(
        upstreamError(502, `Gemini App connection failed: ${error.message}`),
      ),
    )
    request = client.request({
      ":method": "POST",
      ":path": `${SERVICE}/${method}`,
      authorization: `Bearer ${input.token}`,
      "content-type": "application/grpc",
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
    request.end(input.body)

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
  yield* openGeminiAppCall("ProcessQuery", input, (message, arm) => {
    const frame = decodeGeminiAppFrame(message)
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
