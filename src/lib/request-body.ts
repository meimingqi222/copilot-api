import type { Context } from "hono"

import { HTTPError } from "~/lib/error"
import {
  recordRequestBodyBytes,
  measurePerformanceStage,
} from "~/lib/request-performance"
import { patchRequestLog, publishTraceSnapshot } from "~/lib/request-log"

const DEFAULT_JSON_BODY_BYTES = 32 * 1024 * 1024
const DEFAULT_MEDIA_JSON_BODY_BYTES = 64 * 1024 * 1024
const DEFAULT_FORM_BODY_BYTES = 1024 * 1024

function readLimit(name: string, fallback: number): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export const MAX_JSON_BODY_BYTES = readLimit(
  "MAX_JSON_BODY_BYTES",
  DEFAULT_JSON_BODY_BYTES,
)
export const MAX_MEDIA_JSON_BODY_BYTES = readLimit(
  "MAX_MEDIA_JSON_BODY_BYTES",
  DEFAULT_MEDIA_JSON_BODY_BYTES,
)
const MAX_FORM_BODY_BYTES = readLimit(
  "MAX_FORM_BODY_BYTES",
  DEFAULT_FORM_BODY_BYTES,
)

function bodyTooLarge(maxBytes: number): HTTPError {
  return new HTTPError(
    `Request body exceeds the ${maxBytes}-byte limit`,
    new Response(null, { status: 413 }),
  )
}

/** Read and parse JSON without allowing a chunked body to grow without bound. */
export async function readJsonBody<T>(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
  c?: Context,
): Promise<T> {
  assertDeclaredBodySize(request.headers, maxBytes)
  const bytes = await readJsonBytes(request, maxBytes, c)
  recordRequestBodyBytes(c, bytes.byteLength)
  const decodeStarted = performance.now()
  try {
    return await measurePerformanceStage(
      c,
      "jsonDecodeMs",
      () => JSON.parse(new TextDecoder().decode(bytes)) as T,
    )
  } finally {
    if (c)
      patchRequestLog(c, { jsonDecodeMs: performance.now() - decodeStarted })
  }
}

async function readJsonBytes(
  request: Request,
  maxBytes: number,
  c?: Context,
): Promise<Uint8Array> {
  if (!c) return readBodyBytes(request.body, maxBytes)
  const started = performance.now()
  const length = request.headers.get("content-length")
  const expected = length && /^\d+$/.test(length) ? Number(length) : undefined
  let received = 0
  let published = -1
  // Sample even when the next read stalls. Fast uploads emit no extra events.
  const timer = setInterval(() => {
    if (received === published) return
    published = received
    patchRequestLog(c, {
      bodyReceivedBytes: received,
      bodyExpectedBytes: expected,
    })
    publishTraceSnapshot(c, "update")
  }, 1000)
  try {
    const bytes = await measurePerformanceStage(c, "bodyReadMs", () =>
      readBodyBytes(request.body, maxBytes, (total) => {
        received = total
      }),
    )
    patchRequestLog(c, {
      requestBodyBytes: bytes.byteLength,
      bodyReceivedBytes: undefined,
      bodyReadMs: performance.now() - started,
    })
    if (published >= 0) publishTraceSnapshot(c, "update")
    return bytes
  } catch (error) {
    patchRequestLog(c, {
      bodyReceivedBytes: received,
      bodyExpectedBytes: expected,
      bodyReadMs: performance.now() - started,
    })
    throw error
  } finally {
    clearInterval(timer)
  }
}

export async function readTextBody(
  request: Request,
  maxBytes = MAX_FORM_BODY_BYTES,
): Promise<string> {
  assertDeclaredBodySize(request.headers, maxBytes)
  const bytes = await readBodyBytes(request.body, maxBytes)
  return new TextDecoder().decode(bytes)
}

/**
 * Read a raw binary body under a byte cap. Used for uploaded files such as the
 * LobsterAI client SQLite database, which must not be buffered without bound.
 */
export async function readBinaryBody(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Uint8Array> {
  assertDeclaredBodySize(request.headers, maxBytes)
  return readBodyBytes(request.body, maxBytes)
}

export async function readResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  assertDeclaredBodySize(response.headers, maxBytes)
  return readBodyBytes(response.body, maxBytes)
}

function assertDeclaredBodySize(headers: Headers, maxBytes: number): void {
  const contentLength = headers.get("content-length")
  if (!contentLength) return
  const declared = Number(contentLength)
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw bodyTooLarge(maxBytes)
  }
}

async function readBodyBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onProgress?: (total: number) => void,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0)
  const reader = (body as unknown as ReadableStream<Uint8Array>).getReader()
  let bytes: Uint8Array = new Uint8Array(0)
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const nextLength = totalBytes + value.byteLength
      onProgress?.(nextLength)
      if (nextLength > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw bodyTooLarge(maxBytes)
      }
      if (totalBytes === 0) {
        // Most bodies arrive in one chunk. Keep it without allocating or
        // copying; subsequent chunks switch to a bounded growable buffer.
        bytes = value
      } else {
        if (nextLength > bytes.length) {
          const capacity = Math.min(
            maxBytes,
            Math.max(nextLength, bytes.length * 2),
          )
          const next = new Uint8Array(capacity)
          next.set(bytes.subarray(0, totalBytes))
          bytes = next
        }
        bytes.set(value, totalBytes)
      }
      totalBytes = nextLength
    }
  } finally {
    reader.releaseLock()
  }
  return bytes.subarray(0, totalBytes)
}
