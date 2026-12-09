/**
 * Codex Cloud "app server backend" RPC, the protocol Codex Desktop uses for
 * cloud threads: JSON envelopes `{ method, request }` posted to one `/grpc`
 * endpoint. Unary calls answer JSON; `ThreadService/Attach` answers an
 * `application/x-ndjson` stream of notifications and server requests.
 *
 * Ported from Magpie's codex-aeon plugin (lib/aeon-client.mjs). The RPC layer
 * preserves upstream status semantics the plugin proved out live: gRPC codes
 * on HTTP 200 map back to HTTP statuses, and OpenAI-style error envelopes the
 * backend serializes *inside* notification messages are unwrapped so a 429,
 * a 401 or a context-window overflow reaches the client as itself instead of
 * a generic 500.
 */
import type { ProviderConnection } from "~/lib/provider-connections"

import { HTTPError } from "~/lib/error"
import { fetchWithConnectionProxy } from "~/lib/quota/upstream-proxy"

const AEON_GRPC_URL = "https://codex-cloud-backend.chatgpt.com/grpc"
const METHOD_PREFIX = "/oaiproto.codex_app_server_backend."
/** One Attach line cap, mirroring the plugin's 32 MiB NDJSON guard. */
const MAX_NDJSON_LINE_CHARS = 32 * 1024 * 1024

export interface AeonAuth {
  connection: ProviderConnection
  accessToken: string
  accountId?: string
}

/** An account id safe to send upstream: never an email, a label, or a blank. */
function sanitizeAeonAccountId(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : ""
  if (
    !value
    || value.includes("@")
    || /\s/.test(value)
    || value === "codex-local"
    || value === "codex-imported"
  )
    return ""
  return value
}

function decodeJwtClaims(token: string): Record<string, unknown> {
  const parts = token.split(".")
  if (parts.length < 2 || !parts[1]) return {}
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const parsed: unknown = JSON.parse(
      Buffer.from(base64, "base64").toString("utf8"),
    )
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ?
        (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

/**
 * Account/FedRAMP identity from the access token itself (the
 * `https://api.openai.com/auth` claim), falling back to the credential's
 * stored account id. Ported from the plugin's `extractTokenMeta`.
 */
function tokenMeta(auth: AeonAuth): { accountId: string; isFedramp: boolean } {
  const claims = decodeJwtClaims(auth.accessToken)
  const authClaim = asRecord(claims["https://api.openai.com/auth"]) ?? {}
  const accountId =
    sanitizeAeonAccountId(authClaim.chatgpt_account_id)
    || sanitizeAeonAccountId(claims.account_id)
    || sanitizeAeonAccountId(auth.accountId)
  return {
    accountId,
    isFedramp: authClaim.chatgpt_account_is_fedramp === true,
  }
}

function aeonHeaders(auth: AeonAuth, accept: string): Record<string, string> {
  const { accountId, isFedramp } = tokenMeta(auth)
  return {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${auth.accessToken}`,
    "X-OpenAI-Product-Sku": "codex",
    originator: "Codex Desktop",
    "User-Agent": "Codex Desktop/26.1201.41126 (Windows; x86_64)",
    ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
    ...(isFedramp ? { "X-OpenAI-Fedramp": "true" } : {}),
  }
}

interface EmbeddedAeonError {
  status?: number
  type?: string
  code?: string
  param?: string
  message?: string
}

function inferStatusFromErrorMeta(
  type: string | undefined,
  code: string | undefined,
): number | undefined {
  const t = type?.toLowerCase()
  const c = code?.toLowerCase()
  if (
    t === "invalid_request_error"
    || c === "invalid_json_schema"
    || c === "invalid_value"
    || c === "missing_required_parameter"
    || c === "invalid_function_parameters"
    || c === "context_length_exceeded"
  )
    return 400
  if (
    t === "authentication_error"
    || c === "invalid_api_key"
    || c === "token_revoked"
  )
    return 401
  if (t === "permission_error" || c === "permission_denied") return 403
  if (t === "not_found_error" || c === "not_found") return 404
  if (t === "rate_limit_error" || c === "rate_limit_exceeded") return 429
  if (t === "overloaded_error" || c === "server_overloaded") return 503
  return undefined
}

function tryParseEmbeddedJsonObject(
  raw: string,
): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const first = trimmed.indexOf("{")
  const last = trimmed.lastIndexOf("}")
  if (first < 0 || last <= first) return undefined
  try {
    return asRecord(JSON.parse(trimmed.slice(first, last + 1)))
  } catch {
    return undefined
  }
}

/**
 * Unwraps an OpenAI-style JSON error envelope serialized inside an Aeon
 * message (notification errors carry these verbatim), preserving its HTTP
 * status, type, code and param. Returns undefined for plain prose messages.
 */
function parseEmbeddedAeonError(input: unknown): EmbeddedAeonError | undefined {
  const candidates: Array<Record<string, unknown>> = []
  if (typeof input === "string") {
    const parsed = tryParseEmbeddedJsonObject(input)
    if (parsed) candidates.push(parsed)
  } else {
    const record = asRecord(input)
    if (!record) return undefined
    candidates.push(record)
    const parsed = tryParseEmbeddedJsonObject(asString(record.message) ?? "")
    if (parsed) candidates.push(parsed)
    const body = asRecord(record.body)
    const bodyParsed = tryParseEmbeddedJsonObject(
      asString(body?.message) ?? asString(record.body) ?? "",
    )
    if (bodyParsed) candidates.push(bodyParsed)
  }
  for (const candidate of candidates) {
    const inner = asRecord(candidate.error) ?? candidate
    const statusValue = Number(
      candidate.status
        ?? candidate.httpStatus
        ?? inner.status
        ?? inner.httpStatus,
    )
    const status =
      Number.isInteger(statusValue) && statusValue >= 400 && statusValue < 600 ?
        statusValue
      : undefined
    const type =
      asString(inner.type) && inner.type !== "error" ? asString(inner.type)
      : asString(candidate.type) && candidate.type !== "error" ?
        asString(candidate.type)
      : undefined
    const code = asString(inner.code) ?? asString(candidate.code)
    const param = asString(inner.param) ?? asString(candidate.param)
    const message = asString(inner.message) ?? asString(candidate.message)
    if (status || type || code || param) {
      return {
        status: status ?? inferStatusFromErrorMeta(type, code),
        type,
        code,
        param,
        message,
      }
    }
  }
  return undefined
}

/** The backend's `codexErrorInfo` enum a turn error carries, as a string. */
export function extractAeonErrorInfo(value: unknown): string {
  const record = asRecord(value)
  if (!record) return ""
  const info =
    record.codexErrorInfo ?? record.codex_error_info ?? record.errorInfo
  if (typeof info === "string") return info
  const infoRecord = asRecord(info)
  if (infoRecord) {
    const wrapped = asString(infoRecord.string)
    if (wrapped) return wrapped
    const [first] = Object.keys(infoRecord)
    return first ?? ""
  }
  return ""
}

const CONTEXT_WINDOW_INFOS = new Set([
  "contextwindowexceeded",
  "context_window_exceeded",
  "context_length_exceeded",
  "model_context_window_exceeded",
  "modelcontextwindowexceeded",
  "input_too_long",
  "prompt_too_long",
  "payload_too_large",
  "request_too_large",
  "websocket_message_too_large",
])

/** Whether an Aeon error message is the cloud thread running out of room. */
function isAeonContextWindowExceeded(
  message: string,
  codexErrorInfo = "",
): boolean {
  const info = codexErrorInfo
    .trim()
    .toLowerCase()
    .replace(/^codex_error_info_string_/, "")
  if (CONTEXT_WINDOW_INFOS.has(info)) return true
  const msg = message.toLowerCase()
  return (
    msg.includes("ran out of room in the model's context window")
    || msg.includes("context_length_exceeded")
    || msg.includes("context_window_exceeded")
    || msg.includes("model_context_window_exceeded")
    || msg.includes("context window exceeded")
    || msg.includes("maximum context length")
    || msg.includes("exceeds the context window")
    || /exceeds[^.\n]{0,40}context\s*(window|length|limit)/.test(msg)
    || /context\s*(window\s*)?is\s*full/.test(msg)
    || msg.includes("prompt is too long")
    || msg.includes("input is too long")
    || msg.includes("input_too_long")
    || msg.includes("prompt_too_long")
    || msg.includes("too many tokens")
    || msg.includes("payload_too_large")
    || msg.includes("request_too_large")
    || msg.includes("websocket_message_too_large")
    || msg.includes("payload too large")
    || msg.includes("message too large")
    || msg.includes("received message larger than max")
  )
}

/** gRPC status codes (numeric or named) back to the HTTP status they mean. */
export function mapGrpcCodeToHttpStatus(code: unknown): number {
  if (typeof code === "number") {
    if (code === 3) return 400
    if (code === 5) return 404
    if (code === 7) return 403
    if (code === 8) return 429
    if (code === 14) return 503
    if (code === 16) return 401
    return 502
  }
  switch (String(code ?? "").toUpperCase()) {
    case "INVALID_ARGUMENT": {
      return 400
    }
    case "NOT_FOUND": {
      return 404
    }
    case "PERMISSION_DENIED": {
      return 403
    }
    case "RESOURCE_EXHAUSTED": {
      return 429
    }
    case "UNAVAILABLE": {
      return 503
    }
    case "UNAUTHENTICATED": {
      return 401
    }
    default: {
      return 502
    }
  }
}

interface AeonRpcErrorOptions {
  status?: number
  code?: unknown
  body?: unknown
  headers?: Headers
  codexErrorInfo?: string
  contextWindowExceeded?: boolean
}

/**
 * An Aeon failure carrying its HTTP status (so `forwardError` and the
 * dispatcher's failover classification see the real 401/404/429 instead of a
 * flattened 500), plus the `codexErrorInfo`/context-overflow facts the turn
 * layer needs to decide whether a fresh-thread replay can recover.
 */
export class AeonRpcError extends HTTPError {
  code?: unknown
  codexErrorInfo: string
  contextWindowExceeded: boolean
  errorType?: string
  errorCode?: string
  errorParam?: string

  constructor(message: string, options: AeonRpcErrorOptions = {}) {
    const embedded =
      parseEmbeddedAeonError(message) ?? parseEmbeddedAeonError(options.body)
    const finalMessage = embedded?.message ?? message
    const status = options.status ?? embedded?.status ?? 502
    const body =
      typeof options.body === "string" ? options.body
      : options.body !== undefined ? JSON.stringify(options.body)
      : JSON.stringify({
          error: {
            message: finalMessage,
            type: embedded?.type ?? "upstream_error",
            code: embedded?.code ?? null,
            param: embedded?.param ?? null,
          },
        })
    super(
      finalMessage,
      new Response(body, { status, headers: options.headers }),
      body,
    )
    this.name = "AeonRpcError"
    this.code = options.code
    this.codexErrorInfo = options.codexErrorInfo ?? ""
    this.errorType = embedded?.type
    this.errorCode = embedded?.code
    this.errorParam = embedded?.param
    this.contextWindowExceeded =
      options.contextWindowExceeded
      ?? isAeonContextWindowExceeded(finalMessage, this.codexErrorInfo)
  }
}

/** Builds an {@link AeonRpcError} from an error source object/message pair. */
export function aeonErrorFromSource(
  message: string,
  source?: unknown,
  headers?: Headers,
): AeonRpcError {
  return new AeonRpcError(message, {
    body: source,
    headers,
    codexErrorInfo: extractAeonErrorInfo(asRecord(source)?.error ?? source),
  })
}

async function post(
  auth: AeonAuth,
  method: string,
  request: unknown,
  accept: string,
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetchWithConnectionProxy(
    auth.connection,
    AEON_GRPC_URL,
    {
      method: "POST",
      headers: aeonHeaders(auth, accept),
      body: JSON.stringify({ method: METHOD_PREFIX + method, request }),
      signal,
      redirect: "error",
    },
  )
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    const parsed = tryParseEmbeddedJsonObject(body)
    const message =
      asString(parsed?.message)
      ?? asString(asRecord(parsed?.error)?.message)
      ?? body.slice(0, 300)
      ?? `HTTP ${response.status}`
    throw new AeonRpcError(
      `Codex Aeon ${method} failed (HTTP ${response.status}): ${message || `HTTP ${response.status}`}`,
      {
        status: response.status,
        code: parsed?.code,
        body: parsed ?? body,
        headers: response.headers,
        codexErrorInfo: extractAeonErrorInfo(asRecord(parsed?.error) ?? parsed),
      },
    )
  }
  return response
}

export async function callAeon<T = Record<string, unknown>>(
  auth: AeonAuth,
  method: string,
  request: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await post(auth, method, request, "application/json", signal)
  const text = await response.text()
  let parsed: Record<string, unknown>
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    throw new AeonRpcError(`Codex Aeon ${method} returned invalid JSON`, {
      status: 502,
    })
  }
  // An RPC-level failure still answers 200, as `{ code, message }` with a
  // non-zero gRPC code; map it so callers can branch on the real status
  // (the parked-call fallback keys off the 404).
  if (
    "code" in parsed
    && parsed.code !== 0
    && parsed.code !== "OK"
    && parsed.code !== null
    && typeof parsed.message === "string"
    && !("thread" in parsed)
    && !("data" in parsed)
  ) {
    throw new AeonRpcError(
      `Codex Aeon ${method} failed (${String(parsed.code)}): ${parsed.message}`,
      {
        status: mapGrpcCodeToHttpStatus(parsed.code),
        code: parsed.code,
        body: parsed,
        codexErrorInfo: extractAeonErrorInfo(asRecord(parsed.error) ?? parsed),
      },
    )
  }
  return parsed as T
}

/** Opens `ThreadService/Attach` and yields its NDJSON envelopes. */
export async function openAeonAttach(
  auth: AeonAuth,
  threadId: string,
  signal: AbortSignal,
): Promise<AsyncIterator<Record<string, unknown>>> {
  const response = await post(
    auth,
    "ThreadService/Attach",
    { threadId },
    "application/x-ndjson",
    signal,
  )
  const contentType = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase()
  if (contentType && contentType !== "application/x-ndjson") {
    throw new AeonRpcError(
      `Codex Aeon Attach expected application/x-ndjson, got ${contentType}`,
      { status: response.status },
    )
  }
  if (!response.body) throw new Error("Codex Aeon Attach returned no body")
  return readNdjson(response.body, signal)
}

async function* readNdjson(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  // The fetch signal aborts the request but not necessarily a reader already
  // parked on `read()`; cancel explicitly so a parked turn stops now.
  const onAbort = () => {
    reader.cancel().catch(() => {})
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer +=
        done ? decoder.decode() : decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line.length > MAX_NDJSON_LINE_CHARS)
          throw new Error("Codex Aeon NDJSON line exceeded 32 MiB")
        if (line) yield JSON.parse(line) as Record<string, unknown>
      }
      if (buffer.length > MAX_NDJSON_LINE_CHARS)
        throw new Error("Codex Aeon NDJSON line exceeded 32 MiB")
      if (done) {
        if (buffer.trim()) yield JSON.parse(buffer) as Record<string, unknown>
        return
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    try {
      reader.releaseLock()
    } catch {
      // The lock was already released by cancellation; nothing to clean up.
    }
  }
}

/** Server request ids arrive as `{ string }`, `{ integer }` or a bare string. */
export function serverRequestId(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (raw && typeof raw === "object") {
    const record = raw as { string?: unknown; integer?: unknown }
    if (typeof record.string === "string") return record.string
    if (record.integer !== undefined && record.integer !== null)
      return String(record.integer as number)
  }
  return ""
}
