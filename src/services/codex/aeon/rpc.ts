/**
 * Codex Cloud "app server backend" RPC, the protocol Codex Desktop uses for
 * cloud threads: JSON envelopes `{ method, request }` posted to one `/grpc`
 * endpoint. Unary calls answer JSON; `ThreadService/Attach` answers an
 * `application/x-ndjson` stream of notifications and server requests.
 *
 * Ported from Magpie's codex-aeon plugin (lib/aeon-client.mjs).
 */
import type { ProviderConnection } from "~/lib/provider-connections"

import { HTTPError } from "~/lib/error"
import { fetchWithConnectionProxy } from "~/lib/quota/upstream-proxy"

const AEON_GRPC_URL = "https://codex-cloud-backend.chatgpt.com/grpc"
const METHOD_PREFIX = "/oaiproto.codex_app_server_backend."

export interface AeonAuth {
  connection: ProviderConnection
  accessToken: string
  accountId?: string
}

function aeonHeaders(auth: AeonAuth, accept: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${auth.accessToken}`,
    "X-OpenAI-Product-Sku": "codex",
    originator: "Codex Desktop",
    "User-Agent": "Codex Desktop/26.1201.41126 (Windows; x86_64)",
    ...(auth.accountId ? { "ChatGPT-Account-Id": auth.accountId } : {}),
  }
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
    throw new HTTPError(
      `Codex Aeon ${method} failed (HTTP ${response.status})`,
      new Response(body, {
        status: response.status,
        headers: response.headers,
      }),
      body,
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
  const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>
  // An RPC-level failure still answers 200, as `{ code, message }`.
  if (
    typeof parsed.code !== "undefined"
    && typeof parsed.message === "string"
    && !("thread" in parsed)
    && !("data" in parsed)
  ) {
    throw new Error(
      `Codex Aeon ${method} failed (${String(parsed.code)}): ${parsed.message}`,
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
  if (!response.body) throw new Error("Codex Aeon Attach returned no body")
  return readNdjson(response.body)
}

async function* readNdjson(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer +=
        done ? decoder.decode() : decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) yield JSON.parse(line) as Record<string, unknown>
      }
      if (done) {
        if (buffer.trim()) yield JSON.parse(buffer) as Record<string, unknown>
        return
      }
    }
  } finally {
    reader.releaseLock()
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
