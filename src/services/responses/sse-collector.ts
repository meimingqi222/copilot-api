import type {
  CopilotStreamEventLike,
  ResponsesResponse,
  ResponsesUsage,
} from "~/services/protocols/responses/types"

import { HTTPError } from "~/lib/error"
import { decodeResponsesUsage } from "~/services/ir/codecs/responses/result"
import { readResponseBytes } from "~/lib/request-body"
import {
  measureUpstreamRead,
  measureLocalWork,
} from "~/lib/upstream-performance"

import {
  extractWsErrorMessage,
  extractWsErrorStatus,
} from "./upstream-ws-error"
import { ResponsesOutput } from "~/services/responses/output-item"

const MAX_COLLECTED_SSE_BYTES = 32 * 1024 * 1024

function parseEventData(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith("data:")) {
    return undefined
  }
  const payload = trimmed.slice(5).trim()
  if (!payload || payload === "[DONE]") {
    return undefined
  }
  try {
    return JSON.parse(payload) as Record<string, unknown>
  } catch {
    return undefined
  }
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

interface ResponsesCollectorState {
  output: ResponsesOutput
  terminalEvent?: Record<string, unknown>
}

function createTerminalError(event: Record<string, unknown>): HTTPError {
  const response = getRecord(event.response)
  const error = getRecord(event.error) ?? getRecord(response?.error)
  const message = extractWsErrorMessage(event)
  const status = extractWsErrorStatus(event)
  const headers = new Headers()
  const retryAfter = error?.resets_in_seconds
  if (typeof retryAfter === "number" && retryAfter > 0) {
    headers.set("Retry-After", String(retryAfter))
  }

  // Normalize the nested response.failed shape to the standard top-level
  // error envelope. Dispatch and downstream error serialization can then keep
  // type/code/message and classify quota/auth/rate failures correctly.
  const responseBody = JSON.stringify({
    error: error ?? { message, type: "error" },
  })
  const failure = new HTTPError(
    message,
    new Response(null, { status, headers }),
    responseBody,
  )
  failure.reportedUsage = decodeResponsesUsage(
    getRecord(response?.usage) as ResponsesUsage | undefined,
  )
  failure.serviceTier =
    typeof response?.service_tier === "string" ?
      response.service_tier
    : undefined
  return failure
}

function consumeResponsesEvent(
  state: ResponsesCollectorState,
  event: Record<string, unknown>,
): void {
  const type = typeof event.type === "string" ? event.type : ""
  if (type === "error" || type === "response.failed") {
    throw createTerminalError(event)
  }

  state.output.observe(event)
  if (type === "response.completed" || type === "response.incomplete") {
    const response = getRecord(event.response)
    if (response) response.output = state.output.finish(response.output)
    state.terminalEvent = event
  }
}

function finishResponsesCollection(
  state: ResponsesCollectorState,
  model: string,
): ResponsesResponse {
  if (!state.terminalEvent) {
    throw new Error(
      "Upstream responses stream ended before a terminal response event",
    )
  }

  const response = getRecord(state.terminalEvent.response)
  if (!response) {
    throw new Error("Terminal response event missing response object")
  }

  return {
    ...(response as unknown as ResponsesResponse),
    model: typeof response.model === "string" ? response.model : model,
  }
}

function createCollectorState(): ResponsesCollectorState {
  return {
    output: new ResponsesOutput(),
  }
}

export function collectResponsesFromSseText(
  text: string,
  model: string,
): ResponsesResponse {
  const state = createCollectorState()

  let lineStart = 0
  while (lineStart <= text.length) {
    const lineEnd = text.indexOf("\n", lineStart)
    const line =
      lineEnd === -1 ? text.slice(lineStart) : text.slice(lineStart, lineEnd)
    lineStart = lineEnd === -1 ? text.length + 1 : lineEnd + 1
    const event = parseEventData(line)
    if (!event) {
      continue
    }

    consumeResponsesEvent(state, event)
  }

  return finishResponsesCollection(state, model)
}

/** Collect a normalized Responses event iterable into its terminal response. */
export async function collectResponsesFromEventStream(
  stream: AsyncIterable<CopilotStreamEventLike>,
  model: string,
): Promise<ResponsesResponse> {
  const state = createCollectorState()
  for await (const event of stream) {
    if (!event.data || event.data === "[DONE]") continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>
    } catch {
      continue
    }
    consumeResponsesEvent(state, parsed)
  }
  return finishResponsesCollection(state, model)
}

export async function collectResponsesFromSseResponse(
  response: Response,
  model: string,
): Promise<ResponsesResponse> {
  const text = new TextDecoder().decode(
    await measureUpstreamRead(response, () =>
      readResponseBytes(response, MAX_COLLECTED_SSE_BYTES),
    ),
  )
  return measureLocalWork("responseTranslationMs", () =>
    collectResponsesFromSseText(text, model),
  )
}
