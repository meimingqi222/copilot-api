import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"

import {
  KIRO_STATUS_TEXT,
  KIRO_TOO_LONG,
  KIRO_USER_RATE,
  KIRO_USER_RATE_WAIT,
} from "./constants"

const ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  503: "overloaded_error",
  529: "overloaded_error",
}

export const kiroErrorType = (status: number): string =>
  ERROR_TYPES[status] ?? "api_error"

export function kiroErrorResponse(
  status: number,
  message: string,
  waitMs?: number,
): HTTPError {
  const body = JSON.stringify({
    type: "error",
    error: { type: kiroErrorType(status), message },
  })
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (waitMs && waitMs > 0) {
    headers["Retry-After"] = String(Math.ceil(waitMs / 1000))
  }
  return new HTTPError(message, new Response(body, { status, headers }), body)
}

export const kiroRequestId = (headers: Headers): string =>
  headers.get("x-amzn-requestid") || headers.get("x-request-id") || ""

const positive = (value: string | null | undefined): number | undefined => {
  if (value === null || value === undefined || value === "") return undefined
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/** The wait Kiro itself said, in milliseconds, if any. */
export function kiroSaidWait(
  headers: Headers,
  body: string,
): number | undefined {
  let wait =
    positive(headers.get("x-amzn-kiro-ratelimit-retry-after"))
    ?? positive(headers.get("x-amz-retry-after"))
  if (wait === undefined) {
    try {
      wait = positive(
        String(asRecord(JSON.parse(body))?.retryAfterMilliseconds ?? ""),
      )
    } catch {
      // not JSON
    }
  }
  const retryAfter = headers.get("retry-after")
  if (wait === undefined && retryAfter) {
    const secs = positive(retryAfter)
    if (secs !== undefined) wait = secs * 1000
    else {
      const date = Date.parse(retryAfter)
      if (Number.isFinite(date) && date > Date.now()) wait = date - Date.now()
    }
  }
  return wait
}

export function kiroWaitOf(headers: Headers, body: string): number | undefined {
  const said = kiroSaidWait(headers, body)
  if (said === undefined && String(body ?? "").includes(KIRO_USER_RATE)) {
    return KIRO_USER_RATE_WAIT
  }
  return said
}

export const kiroUsedUpSaid = (message: unknown): boolean =>
  /MONTHLY_REQUEST_COUNT|USAGE_LIMIT/.test(String(message ?? ""))

export const kiroTooLongSaid = (message: unknown): boolean =>
  /CONTENT_LENGTH_EXCEEDS_THRESHOLD|MODEL_CONTEXT_WINDOW_EXCEEDED|input is too long/i.test(
    String(message ?? ""),
  )

export const kiroUserRate = (message: string, id?: string): string =>
  `rate limited: Kiro is limiting how often this Kiro account sends requests (${message}). `
  + "Wait a minute before sending again. If it keeps coming back while the Kiro app works on the same account, "
  + "the limit is on the account, and Kiro support (app.kiro.dev) can look at it"
  + (id ? `, with request ID ${id}.` : ".")

export interface KiroFailure {
  status: number
  message: string
}

export function kiroFailure(
  status: number,
  body: string,
  id?: string,
): KiroFailure {
  let message = String(body ?? "").trim()
  try {
    const parsed = asRecord(JSON.parse(body))
    if (typeof parsed?.message === "string") {
      message =
        parsed.message
        + (typeof parsed.reason === "string" && parsed.reason ?
          ` (${parsed.reason})`
        : "")
    }
  } catch {
    // not JSON
  }
  message ||= KIRO_STATUS_TEXT[status] ?? ""
  if (kiroTooLongSaid(message)) {
    return { status: 400, message: KIRO_TOO_LONG + message }
  }
  if (message.includes("INSUFFICIENT_MODEL_CAPACITY")) {
    return { status: 503, message }
  }
  if (kiroUsedUpSaid(message)) {
    return { status: 429, message: "usage limit reached: " + message }
  }
  if (message.includes(KIRO_USER_RATE)) {
    return { status: 429, message: kiroUserRate(message, id) }
  }
  return { status, message }
}

const QUOTA_WORDS =
  /quota|insufficient|balance|credit|billing|exceeded|rate.?limit|usage.?limit|limit.?reached|hit your .*limit|limit.{0,24}resets|too many requests|overloaded|余额|额度|欠费|限流|频率|套餐|用量|上限/i

/** An error before any answer: a status so another account can take over. */
export function kiroFailedBefore(text: string): HTTPError {
  if (kiroTooLongSaid(text)) return kiroErrorResponse(400, KIRO_TOO_LONG + text)
  if (text.includes(KIRO_USER_RATE))
    return kiroErrorResponse(429, text, KIRO_USER_RATE_WAIT)
  return kiroErrorResponse(QUOTA_WORDS.test(text) ? 429 : 502, text)
}
