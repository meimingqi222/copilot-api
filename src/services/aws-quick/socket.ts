// Amazon Quick chat WebSocket, ported from magpie-aws-quick lib/quickws.mjs
// (MIT, see MAGPIE-AWS-QUICK-LICENSE in this directory).
//
//   URL: wss://<ws_host>/streaming/quickwork-chat-bidirectional-stream
//        ?surfaceType&token=<id_token>&outpostId&workingSessionId&channel
//   up:  UTF-8 JSON {"eventType":"rawInputEvent","payload":{"payload":base64(inner)}}
//   down: AWS event-stream frames; body {"payload":base64(inner JSON)}
//
// One socket serves one turn; a thread spans many turns and sockets.
import { randomUUID } from "node:crypto"

import { ProxyAgent, WebSocket } from "undici"

import { HTTPError } from "~/lib/error"
import { QUICK_APP_VERSION } from "~/services/aws-quick/oauth"

const SURFACE = "QUICK_WORK_DESKTOP_WINDOWS"
const CONNECT_TIMEOUT_MS = 30_000
const HANDSHAKE_WAIT_MS = 8_000
const PING_MS = 25_000
/** A turn with no generation progress this long is abandoned. */
const IDLE_TIMEOUT_MS = 300_000
// After stop_generation Quick keeps flushing the stopped turn's terminal
// events for a few hundred ms; a user_message sent inside that window is
// lost server-side. The next turn on the thread waits for the first stale
// terminal (or this cap), then still ignores terminals for STALE_TAIL_MS
// until real generation shows up.
const STOP_SETTLE_MS = 3_000
const STALE_TAIL_MS = 1_500
const TERMINAL_EVENTS = new Set([
  "text_complete",
  "message_complete",
  "turn_aborted",
  "stream_ended",
])
const TURN_ACTIVITY = new Set([
  "message_start",
  "text_delta",
  "thinking_delta",
  "tool_start",
  "tool_arguments",
])
/** threadId → settle promise of a stopped turn, then when it settled. */
const settling = new Map<string, Promise<void>>()
const settledAt = new Map<string, number>()

export interface QuickEvent {
  type: string
  payload: Record<string, unknown>
  thread_id?: string
}

export class QuickError extends HTTPError {
  constructor(
    status: number,
    message: string,
    headers?: Record<string, string>,
  ) {
    const body = JSON.stringify({
      error: { message, type: "upstream_error", code: status },
    })
    super(message, new Response(null, { status, headers }), body)
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : {}
}

interface EsMessage {
  headers: Record<string, string | number | boolean>
  payload: Uint8Array
}

/** Decode whole AWS event-stream messages; returns the bytes consumed. */
export function decodeEventStream(buffer: Uint8Array): {
  messages: Array<EsMessage>
  consumed: number
} {
  const decoder = new TextDecoder()
  const messages: Array<EsMessage> = []
  let pos = 0
  while (pos + 16 <= buffer.length) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + pos)
    const total = view.getUint32(0)
    if (total < 16 || total > 16 * 1024 * 1024) {
      pos += 1
      continue
    }
    if (pos + total > buffer.length) break
    const headerEnd = pos + 12 + view.getUint32(4)
    const headers: EsMessage["headers"] = {}
    let j = pos + 12
    while (j < headerEnd) {
      const nameLength = buffer[j++]
      const name = decoder.decode(buffer.subarray(j, j + nameLength))
      j += nameLength
      const type = buffer[j++]
      if (type === 0 || type === 1) headers[name] = type === 0
      else if (type === 2) j += 1
      else if (type === 3) j += 2
      else if (type === 4) j += 4
      else if (type === 5 || type === 8) j += 8
      else if (type === 6 || type === 7) {
        const length = (buffer[j] << 8) | buffer[j + 1]
        j += 2
        if (type === 7)
          headers[name] = decoder.decode(buffer.subarray(j, j + length))
        j += length
      } else if (type === 9) j += 16
      else break
    }
    messages.push({
      headers,
      payload: buffer.slice(headerEnd, pos + total - 4),
    })
    pos += total
  }
  return { messages, consumed: pos }
}

/** Inner Quick event of one event-stream message, or an error event. */
export function quickEventOf(message: EsMessage): QuickEvent | undefined {
  const kind = message.headers[":message-type"]
  if (kind === "error" || kind === "exception") {
    const code =
      message.headers[":error-code"] ?? message.headers[":exception-type"]
    return {
      type: "error",
      payload: { code: String(code ?? "error"), message: String(code ?? "") },
    }
  }
  if (message.headers[":event-type"] !== "rawOutputEvent") return undefined
  try {
    const outer = record(JSON.parse(new TextDecoder().decode(message.payload)))
    if (typeof outer.payload !== "string") return undefined
    const inner = record(
      JSON.parse(Buffer.from(outer.payload, "base64").toString("utf8")),
    )
    if (typeof inner.type !== "string") return undefined
    return {
      type: inner.type,
      payload: record(inner.payload),
      ...(typeof inner.thread_id === "string" && {
        thread_id: inner.thread_id,
      }),
    }
  } catch {
    return undefined
  }
}

function frame(inner: unknown): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      eventType: "rawInputEvent",
      payload: {
        payload: Buffer.from(JSON.stringify(inner), "utf8").toString("base64"),
      },
    }),
  )
}

function isUsageLimit(payload: Record<string, unknown>): boolean {
  return [
    "error_type",
    "errorType",
    "failure_type",
    "failureType",
    "code",
    "reason",
    "error",
    "type",
  ].some((key) => payload[key] === "usage_limit")
}

/** Transport noise that must not reset the idle watchdog. */
function isProgress(event: QuickEvent): boolean {
  if (
    [
      "keepalive",
      "runs_updated",
      "task_list_update",
      "title_generated",
      "session_summary_updated",
      "session_sync",
    ].includes(event.type)
  )
    return false
  return !(
    event.type === "status"
    && /pong|ok/i.test(String(event.payload.status ?? ""))
  )
}

interface QuickTurnOptions {
  wsHost: string
  token: string
  actorArn: string
  outpostId: string
  threadId: string
  message: Record<string, unknown>
  proxyUrl?: string
  signal?: AbortSignal
}

/**
 * Run one user_message turn and yield the thread's events until the turn
 * ends: message_complete without continuation_expected, stream_ended or
 * turn_aborted. Error frames throw; usage_limit throws a 429.
 */
export async function* runQuickTurn(
  options: QuickTurnOptions,
): AsyncGenerator<QuickEvent> {
  const base =
    /^wss?:\/\//.test(options.wsHost) ?
      options.wsHost.replace(/\/+$/, "")
    : `wss://${options.wsHost}`
  const url = new URL(`${base}/streaming/quickwork-chat-bidirectional-stream`)
  url.search = new URLSearchParams({
    surfaceType: SURFACE,
    token: options.token,
    ...(options.outpostId && { outpostId: options.outpostId }),
    workingSessionId: randomUUID(),
    channel: "prod",
  }).toString()

  const queue: Array<QuickEvent> = []
  let onStopTerminal: (() => void) | undefined
  let failure: unknown
  let closed = false
  let wake: (() => void) | undefined
  const notify = () => {
    const next = wake
    wake = undefined
    next?.()
  }
  const fail = (error: unknown) => {
    failure ??= error
    notify()
  }

  const ws = new WebSocket(url.href, {
    ...(options.proxyUrl && { dispatcher: new ProxyAgent(options.proxyUrl) }),
  })
  ws.binaryType = "arraybuffer"
  let buffer = new Uint8Array(0)
  ws.onmessage = (event) => {
    const data =
      typeof event.data === "string" ?
        new TextEncoder().encode(event.data)
      : new Uint8Array(event.data as ArrayBuffer)
    const merged = new Uint8Array(buffer.length + data.length)
    merged.set(buffer)
    merged.set(data, buffer.length)
    const { messages, consumed } = decodeEventStream(merged)
    buffer = merged.slice(consumed)
    for (const message of messages) {
      const quickEvent = quickEventOf(message)
      if (!quickEvent) continue
      const tid =
        quickEvent.thread_id || String(quickEvent.payload.thread_id ?? "")
      if (tid && tid !== options.threadId) continue
      if (onStopTerminal && TERMINAL_EVENTS.has(quickEvent.type)) {
        onStopTerminal()
        continue
      }
      queue.push(quickEvent)
    }
    notify()
  }
  ws.onclose = (event) => {
    closed = true
    fail(new QuickError(502, `Amazon Quick socket closed (${event.code})`))
  }
  ws.onerror = () => fail(new QuickError(502, "Amazon Quick socket failed"))

  const abort = () => fail(options.signal?.reason ?? new Error("aborted"))
  options.signal?.addEventListener("abort", abort, { once: true })
  let ping: ReturnType<typeof setInterval> | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let finished = false
  const bumpIdle = () => {
    clearTimeout(idle)
    idle = setTimeout(
      () => fail(new QuickError(504, "Amazon Quick made no progress")),
      IDLE_TIMEOUT_MS,
    )
  }

  const next = async (deadlineMs?: number): Promise<QuickEvent | undefined> => {
    for (;;) {
      if (queue.length) return queue.shift()
      if (failure) throw failure
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = await new Promise<boolean>((resolve) => {
        wake = () => resolve(false)
        if (deadlineMs !== undefined)
          timer = setTimeout(() => resolve(true), deadlineMs)
      })
      clearTimeout(timer)
      if (timedOut) return undefined
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new QuickError(504, "Amazon Quick connect timed out")),
        CONNECT_TIMEOUT_MS,
      )
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      const previousClose = ws.onclose
      ws.onclose = (event) => {
        clearTimeout(timer)
        // A refused handshake is how Quick rejects an expired token.
        reject(
          new QuickError(
            event.code === 1008 || event.code === 4001 ? 401 : 502,
            `Amazon Quick refused the connection (${event.code})`,
          ),
        )
        previousClose?.call(ws, event)
      }
      options.signal?.addEventListener(
        "abort",
        () => reject(options.signal?.reason),
        { once: true },
      )
    })
    if (failure) throw failure
    ws.send(
      frame({
        type: "session_connect",
        payload: {
          actor_id: options.actorArn,
          surfaceType: SURFACE,
          outpostId: options.outpostId,
          appVersion: QUICK_APP_VERSION,
        },
      }),
    )
    // user_message sent before the ack can be dropped silently.
    const deadline = Date.now() + HANDSHAKE_WAIT_MS
    for (;;) {
      const event = await next(Math.max(0, deadline - Date.now()))
      if (!event) break
      if (event.type === "error")
        throw new QuickError(
          isUsageLimit(event.payload) ? 429 : 502,
          String(
            event.payload.message || event.payload.code || "connect error",
          ),
        )
      if (event.type === "session_established" || event.type === "connected")
        break
    }
    ping = setInterval(() => {
      try {
        ws.send(frame({ type: "ping", payload: { timestamp: Date.now() } }))
      } catch {
        // the close handler reports it
      }
    }, PING_MS)
    // A stopped turn on this thread may still be flushing its tail.
    const settle = settling.get(options.threadId)
    if (settle) await settle
    if (options.signal?.aborted) throw options.signal.reason
    let guardTerminals =
      Boolean(settle)
      || Date.now() - (settledAt.get(options.threadId) ?? -Infinity)
        < STALE_TAIL_MS
    settledAt.delete(options.threadId)
    ws.send(
      frame({
        type: "user_message",
        payload: { thread_id: options.threadId, ...options.message },
      }),
    )
    bumpIdle()
    for (;;) {
      const event = await next()
      if (!event) continue
      if (guardTerminals) {
        if (TERMINAL_EVENTS.has(event.type)) continue
        if (TURN_ACTIVITY.has(event.type)) guardTerminals = false
      }
      if (isProgress(event)) bumpIdle()
      if (
        event.type === "error"
        || event.type === "guardrail_blocked"
        || event.type === "stream_truncated"
      ) {
        const p = event.payload
        throw new QuickError(
          isUsageLimit(p) ? 429 : 502,
          String(
            p.message || p.reason || p.error || `Amazon Quick ${event.type}`,
          ),
        )
      }
      yield event
      if (
        (event.type === "message_complete"
          && event.payload.continuation_expected !== true)
        || event.type === "stream_ended"
        || event.type === "turn_aborted"
      ) {
        finished = true
        return
      }
    }
  } finally {
    clearInterval(ping)
    clearTimeout(idle)
    options.signal?.removeEventListener("abort", abort)
    if (!closed && !finished)
      stopTurn(ws, options.threadId, (hook) => {
        onStopTerminal = hook
      })
    else if (!closed) ws.close(1000, "done")
  }
}

/**
 * Stop server-side generation when the caller walks away mid-turn (client
 * cancel, tool salvage, failure), and arm the settle window: the socket
 * stays open until the stopped turn's first terminal event or the cap.
 */
function stopTurn(
  ws: WebSocket,
  threadId: string,
  watchTerminal: (hook: () => void) => void,
): void {
  try {
    ws.send(
      frame({ type: "stop_generation", payload: { thread_id: threadId } }),
    )
  } catch {
    ws.close(1000, "done")
    return
  }
  if (settling.has(threadId)) {
    ws.close(1000, "done")
    return
  }
  let done: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    const timer = setTimeout(() => done(), STOP_SETTLE_MS)
    timer.unref?.()
    done = () => {
      clearTimeout(timer)
      if (settling.get(threadId) === promise) settling.delete(threadId)
      settledAt.set(threadId, Date.now())
      // Old stamps only matter for STALE_TAIL_MS.
      for (const [id, at] of settledAt)
        if (Date.now() - at > STALE_TAIL_MS) settledAt.delete(id)
      ws.close(1000, "done")
      resolve()
    }
  })
  settling.set(threadId, promise)
  watchTerminal(() => done())
  ws.addEventListener("close", () => done(), { once: true })
}
