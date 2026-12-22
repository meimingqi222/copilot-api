/**
 * Trae 请求与 SSE 的静默期限（ported from magpie 0.2.74）。
 *
 * - 请求在拿到响应头之前受 streamHead 约束；502/503/504 或首包前静默会重试，
 *   重试沿用同一请求体与会话，最多 3 次。
 * - SSE 在首个字节前等 streamHead，之后每个字节之间等 streamIdle；长时间
 *   没有新字节的流会抛 504，而不是让客户端无限挂起。
 * - 环境变量可分别用 TRAE_STREAM_HEAD_MS / TRAE_STREAM_IDLE_MS / TRAE_ASK_TRIES
 *   覆盖，0 表示关闭对应等待。
 */

import { HTTPError } from "~/lib/error"

const DEFAULT_STREAM_HEAD_MS = 300_000
const DEFAULT_STREAM_IDLE_MS = 120_000
const DEFAULT_ASK_TRIES = 3
const ASK_WAITS = [400, 1200]

function envInteger(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function traeStreamHeadMs(): number {
  return envInteger("TRAE_STREAM_HEAD_MS", DEFAULT_STREAM_HEAD_MS)
}

function traeStreamIdleMs(): number {
  return envInteger("TRAE_STREAM_IDLE_MS", DEFAULT_STREAM_IDLE_MS)
}

export function traeAskTries(): number {
  const raw = process.env.TRAE_ASK_TRIES?.trim()
  if (!raw) return DEFAULT_ASK_TRIES
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_ASK_TRIES
}

export function traeAskWait(attempt: number): number {
  if (process.env.TRAE_ASK_WAIT_MS?.trim())
    return envInteger("TRAE_ASK_WAIT_MS", 0)
  const base = ASK_WAITS[Math.min(attempt - 1, ASK_WAITS.length - 1)] ?? 0
  return base + Math.floor(Math.random() * 200)
}

export function traeGatewayFailed(status: number): boolean {
  return status === 502 || status === 503 || status === 504
}

export class TraeQuietError extends HTTPError {
  readonly phase: "head" | "idle"
  readonly ms: number

  constructor(phase: "head" | "idle", ms: number) {
    const message = `${phase === "head" ? "no answer started" : "the answer stopped"}: nothing from Trae for ${Math.round(ms / 1000)}s`
    const body = JSON.stringify({
      error: { message, type: "upstream_error", code: "trae_stream_timeout" },
    })
    super(
      message,
      new Response(body, {
        status: 504,
        headers: { "Content-Type": "application/json" },
      }),
      body,
    )
    this.name = "TraeQuietError"
    this.phase = phase
    this.ms = ms
  }
}

type TraeReadResult<T> = { done: boolean; value?: T }

interface TraeStreamReader<T> {
  read: () => Promise<TraeReadResult<T>>
  cancel: (reason?: unknown) => Promise<void>
  releaseLock: () => void
}

/** 等一次 body 读取，超过 ms 抛 TraeQuietError；0 表示不设期限。 */
function traeReadWithin<T>(
  reader: TraeStreamReader<T>,
  ms: number,
  phase: "head" | "idle",
): Promise<TraeReadResult<T>> {
  if (!ms) return reader.read()
  let timer: ReturnType<typeof setTimeout> | undefined
  const over = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TraeQuietError(phase, ms)), ms)
    timer.unref?.()
  })
  return Promise.race([reader.read(), over]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 把 ReadableStream 包成带首包/空闲静默期限的异步迭代器；超时或消费方提前
 * 退出时取消 reader，释放上游连接。
 */
export function traeTimedStream(
  stream: ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: async function* () {
      const reader = stream.getReader()
      const head = traeStreamHeadMs()
      const idle = traeStreamIdleMs()
      let started = false
      let released = false
      const release = async (reason?: unknown): Promise<void> => {
        if (released) return
        released = true
        try {
          await reader.cancel(reason)
        } catch {
          // The connection is already gone; nothing else to release.
        }
        try {
          reader.releaseLock()
        } catch {
          // Lock was already released by cancel.
        }
      }
      try {
        for (;;) {
          const { value, done } = await traeReadWithin<Uint8Array>(
            reader,
            started ? idle : head,
            started ? "idle" : "head",
          )
          if (done) {
            await release()
            return
          }
          started = true
          if (value) yield value
        }
      } catch (error) {
        await release(error)
        throw error
      } finally {
        await release()
      }
    },
  }
}

interface TraeDeadline {
  signal: AbortSignal | undefined
  reason: () => TraeQuietError | null
  done: () => void
  dispose: () => void
}

/**
 * 调用方 signal 加上一次 ms 后的超时中止。done 只清计时器、保留调用方取消
 * 链路；dispose 用于丢弃本次尝试，连同监听器一起摘掉。
 */
export function traeUntil(
  signal: AbortSignal | undefined,
  ms: number,
  phase: "head" | "idle",
): TraeDeadline {
  if (!ms) {
    return {
      signal,
      reason: () => null,
      done: () => {},
      dispose: () => {},
    }
  }
  const ctl = new AbortController()
  let reason: TraeQuietError | null = null
  const timer = setTimeout(() => {
    reason = new TraeQuietError(phase, ms)
    ctl.abort(reason)
  }, ms)
  timer.unref?.()
  const stop = () => ctl.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason)
    else signal.addEventListener("abort", stop, { once: true })
  }
  return {
    signal: ctl.signal,
    reason: () => reason,
    done() {
      clearTimeout(timer)
    },
    dispose() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
    },
  }
}

/** 可被取消的退避等待；计时器不阻止进程退出。 */
export function traePause(
  signal: AbortSignal | undefined,
  ms: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (timer) clearTimeout(timer)
      reject(signal?.reason ?? new Error("aborted"))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener("abort", stop, { once: true })
  })
}
