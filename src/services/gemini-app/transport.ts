/**
 * Gemini App calls over HTTP/2 gRPC (`RobinService/ProcessQuery` for a turn,
 * `GetUsageInfo` for quota).
 *
 * Bun's fetch cannot speak gRPC, so this uses `node:http2`. A connection
 * proxy is honoured with an HTTP CONNECT tunnel, since the fetch `proxy`
 * option does not reach this client. One connection per turn: turns are long
 * and the handshake is ~150 ms of a multi-second reply.
 */

import http from "node:http"
import http2 from "node:http2"
import https from "node:https"
import type net from "node:net"
import tls from "node:tls"

import { HTTPError } from "~/lib/error"

import {
  decodeGeminiAppFrame,
  decodeGeminiAppUsage,
  GrpcFrameReader,
  type GeminiAppFrame,
  type GeminiAppUsageRow,
} from "./wire"

const HOST = "robinfrontend-pa.googleapis.com"
const SERVICE = "/assistant.mobile.robin.RobinService"
export const GEMINI_APP_USER_AGENT = "gemini-app2api/1.0"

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
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const request = (proxy.protocol === "https:" ? https : http).request({
      host: proxy.hostname.replace(/^\[|\]$/g, ""),
      port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${HOST}:443`,
      headers,
      signal,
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
      { socket, servername: HOST, ALPNProtocols: ["h2"] },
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

type Item = { message: Buffer } | { end: true } | { error: unknown }

interface CallInput {
  token: string
  body: Buffer
  proxyUrl?: string
  signal?: AbortSignal
  timeoutMs?: number
}

/** One unary or server-streaming call; yields each gRPC message. */
async function* openGeminiAppCall(
  method: string,
  input: CallInput,
): AsyncGenerator<Buffer> {
  const { signal } = input
  signal?.throwIfAborted()
  const socket =
    input.proxyUrl ? await tunnel(input.proxyUrl, signal) : undefined
  const client = http2.connect(
    `https://${HOST}`,
    socket ? { createConnection: () => socket } : {},
  )
  const queue: Array<Item> = []
  let wake: (() => void) | undefined
  let finished = false
  const push = (item: Item) => {
    if (finished) return
    if (!("message" in item)) finished = true
    queue.push(item)
    wake?.()
    wake = undefined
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
  const settle = () =>
    push(
      httpStatus === 200 && (grpcStatus ?? 0) === 0 ?
        { end: true }
      : { error: statusError(httpStatus, grpcStatus, grpcMessage) },
    )

  const reader = new GrpcFrameReader()
  client.on("error", (error) =>
    push({
      error: upstreamError(
        502,
        `Gemini App connection failed: ${error.message}`,
      ),
    }),
  )
  const request = client.request({
    ":method": "POST",
    ":path": `${SERVICE}/${method}`,
    authorization: `Bearer ${input.token}`,
    "content-type": "application/grpc",
    "grpc-timeout": `${input.timeoutMs ?? 600_000}m`,
    te: "trailers",
    "user-agent": GEMINI_APP_USER_AGENT,
  })
  const timer = setTimeout(
    () => push({ error: upstreamError(504, "Gemini App reply timed out") }),
    input.timeoutMs ?? 600_000,
  )
  const onAbort = () => push({ error: signal?.reason ?? new Error("aborted") })
  signal?.addEventListener("abort", onAbort, { once: true })
  request.on("response", readStatus)
  request.on("trailers", readStatus)
  request.on("data", (chunk: Buffer) => {
    try {
      for (const message of reader.push(chunk)) push({ message })
    } catch (error) {
      push({ error: upstreamError(502, (error as Error).message) })
    }
  })
  request.on("end", settle)
  request.on("close", settle)
  request.on("error", (error) =>
    push({
      error: upstreamError(502, `Gemini App stream failed: ${error.message}`),
    }),
  )
  request.end(input.body)

  try {
    for (;;) {
      const item = queue.shift()
      if (!item) {
        await new Promise<void>((resolve) => (wake = resolve))
        continue
      }
      if ("message" in item) yield item.message
      else if ("error" in item) throw item.error
      else return
    }
  } finally {
    finished = true
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
    if (!request.closed) request.close(http2.constants.NGHTTP2_CANCEL)
    client.close()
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
  for await (const message of openGeminiAppCall("ProcessQuery", input)) {
    let frame: GeminiAppFrame | undefined
    try {
      frame = decodeGeminiAppFrame(message)
    } catch (error) {
      throw unreadable(error)
    }
    if (frame) yield frame
  }
}

/** The account's usage windows; the request is an empty message. */
export async function fetchGeminiAppUsage(
  input: Omit<CallInput, "body">,
): Promise<Array<GeminiAppUsageRow>> {
  const rows: Array<GeminiAppUsageRow> = []
  const body = Buffer.alloc(5) // one empty gRPC message
  for await (const message of openGeminiAppCall("GetUsageInfo", {
    timeoutMs: 15_000,
    ...input,
    body,
  })) {
    try {
      rows.push(...decodeGeminiAppUsage(message))
    } catch (error) {
      throw unreadable(error)
    }
  }
  return rows
}
