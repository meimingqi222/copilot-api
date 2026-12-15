/**
 * How a native Responses request that names `previous_response_id` is sent,
 * after Magpie's `internal/gateway/prev_response.go`.
 *
 * Every answered turn's whole conversation is kept under the response id the
 * client saw, scoped to the caller (not the connection), with the account
 * that answered it. A continuation is then sent:
 *
 * - as the client's delta after the id, only to the same connection and
 *   credential that answered it, when that upstream keeps responses;
 * - otherwise whole, without the id, its earlier items no longer naming ids
 *   that only the account that made them can resolve.
 *
 * A delta the upstream refuses, or a relay's reply that does not name the
 * response it followed (DeepSeek's Responses API drops the id with a 200),
 * is sent again whole, and that relay's deltas stop for a day.
 */

import type { RequestExecutionContext } from "~/services/providers/runtime"
import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import type { ResponsesPayload } from "~/services/protocols/responses/types"

import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"
import { logger } from "~/lib/logger"
import {
  continuationScope,
  continuationSocketSessionId,
  socketKeepsContinuation,
} from "~/lib/request-scope"

import {
  buildStatelessRequestInput,
  getStatelessTranscript,
  normalizeResponsesInputToItems,
  sanitizeStatelessInputItems,
} from "./openai-responses-transcript"

/** Magpie's prevDeltaLapse. */
const DELTA_LAPSE_MS = 24 * 60 * 60_000
const deltaLapsedUntil = new Map<string, number>()

/** Item kinds that may go without their id (Magpie's idOptional). */
const ID_OPTIONAL = new Set([
  "",
  "message",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "tool_search_call",
  "tool_search_output",
  "computer_call_output",
  "shell_call",
  "shell_call_output",
  "apply_patch_call",
  "apply_patch_call_output",
  "mcp_approval_response",
  "additional_tools",
  "compaction",
])

interface ResponsesContinuation {
  /** The body to send first. */
  payload: ResponsesPayload
  /** Whether `payload` is a delta after the previous response's id. */
  delta: boolean
  /** The conversation whole, for a delta the upstream turns away. */
  whole?: ResponsesPayload
  /** The id a delta follows, for the relay's echo check. */
  previousId?: string
  /** A relay, whose delta must be echoed back. */
  relay: boolean
  route: string
  /** What to keep once the turn completes; absent when nothing is kept. */
  record?: {
    connectionId: string
    input: Array<unknown>
    instructions?: string
    route: string
    kept: boolean
    executionSessionId?: string
  }
  mode: string
}

function routeOf(connection: ProviderConnection, credential: ApiCredential) {
  return `${connection.id}::${credential.id}`
}

/** OpenAI's API and Azure OpenAI keep responses (Magpie's prevVendorKeeps). */
function vendorKeeps(connection: ProviderConnection): boolean {
  try {
    const host = new URL(connection.baseUrl).hostname
    return host === "api.openai.com" || host.endsWith(".openai.azure.com")
  } catch {
    return false
  }
}

function deltaLapsed(route: string): boolean {
  const until = deltaLapsedUntil.get(route)
  if (until === undefined) return false
  if (Date.now() < until) return true
  deltaLapsedUntil.delete(route)
  return false
}

/** A relay answered a delta not as one: its turns go whole for a day. */
export function noteDeltaIgnored(plan: ResponsesContinuation, why: string) {
  if (!plan.relay) return
  if (!deltaLapsedUntil.has(plan.route))
    logger.warn(
      `[openai-responses-compatible] ${plan.route} ${why} after previous_response_id; its turns go whole for 24h`,
    )
  deltaLapsedUntil.set(plan.route, Date.now() + DELTA_LAPSE_MS)
}

/** An upstream's refusal of the previous response (Magpie's prevRefused). */
export function refusesPreviousResponse(status: number, body: string) {
  if (status !== 400 && status !== 404 && status !== 422) return false
  return /previous_?response/i.test(body)
}

/**
 * Earlier items made by another account lose the ids only it can resolve;
 * a reasoning item without its encrypted content has nothing left to send.
 */
function withoutForeignIds(items: Array<unknown>, history: number) {
  const out: Array<unknown> = []
  for (const [index, item] of items.entries()) {
    const record = asRecord(item)
    if (index >= history || !record || !("id" in record)) {
      out.push(item)
      continue
    }
    const type = typeof record.type === "string" ? record.type : ""
    if (type === "reasoning" && !record.encrypted_content) continue
    if (type === "reasoning" || ID_OPTIONAL.has(type)) {
      const { id: _id, ...rest } = record
      out.push(rest)
    } else out.push(item)
  }
  return out
}

function notFound(): never {
  const body = JSON.stringify({
    error: {
      type: "invalid_request_error",
      code: "previous_response_not_found",
      param: "previous_response_id",
      message:
        "Previous response history is unavailable. Retry with complete input history and without previous_response_id.",
    },
  })
  throw new HTTPError(
    "previous_response_not_found: full input replay required",
    new Response(body, { status: 400 }),
    body,
  )
}

export function planResponsesContinuation(input: {
  connection: ProviderConnection
  credential: ApiCredential
  payload: ResponsesPayload
  ctx?: RequestExecutionContext
}): ResponsesContinuation {
  const { connection, credential, payload } = input
  const route = routeOf(connection, credential)
  const strip = connection.stripPreviousResponseId === true
  const relay = !strip && !vendorKeeps(connection)
  // A socket keeps its turns whatever store says (Codex sends store:false on
  // every WebSocket request); HTTP still honors store:false.
  const storesTurn =
    payload.store !== false || socketKeepsContinuation(input.ctx)
  // A vendor told `store: false` did not keep the response even on a socket,
  // so its next turn must be replayed whole from the locally kept transcript.
  const keeps = !strip && payload.store !== false && !deltaLapsed(route)
  const scope = continuationScope("native", input.ctx)
  const previousId =
    typeof payload.previous_response_id === "string" ?
      payload.previous_response_id.trim()
    : ""
  const fresh = normalizeResponsesInputToItems(payload.input)
  const cached =
    previousId ? getStatelessTranscript(scope, previousId) : undefined
  const plan = (
    first: ResponsesPayload,
    full: Array<unknown> | undefined,
    mode: string,
    delta = false,
    whole?: ResponsesPayload,
  ): ResponsesContinuation => ({
    payload: first,
    delta,
    whole,
    previousId,
    relay,
    route,
    mode,
    ...(full
      && storesTurn && {
        record: {
          connectionId: scope,
          input: full,
          instructions: first.instructions ?? whole?.instructions,
          route,
          kept: keeps,
          executionSessionId: continuationSocketSessionId(input.ctx),
        },
      }),
  })

  if (previousId && !cached) {
    // Only a vendor that keeps responses (OpenAI/Azure) may still resolve the
    // id on its own. A relay that ignores it would silently answer from this
    // turn alone, so a miss there asks for the full history instead.
    if (strip || relay) notFound()
    return plan(payload, undefined, "passthrough")
  }
  if (!cached) {
    const first =
      strip ?
        {
          ...payload,
          previous_response_id: undefined,
          input: sanitizeStatelessInputItems(payload.input),
        }
      : payload
    return plan(
      first,
      normalizeResponsesInputToItems(first.input),
      strip ? "first-turn" : "passthrough",
    )
  }

  const history = buildStatelessRequestInput(cached.input, fresh)
  const instructions = payload.instructions ?? cached.instructions
  const foreign = cached.route !== route
  const wholeInput =
    foreign ?
      withoutForeignIds(history, history.length - fresh.length)
    : history
  const whole: ResponsesPayload = {
    ...payload,
    input: (strip ?
      sanitizeStatelessInputItems(wholeInput as ResponsesPayload["input"])
    : wholeInput) as ResponsesPayload["input"],
    previous_response_id: undefined,
    ...(instructions !== undefined && { instructions }),
  }
  const recorded = normalizeResponsesInputToItems(whole.input)
  if (cached.kept && !foreign && keeps)
    return plan(payload, recorded, "delta", true, whole)
  return plan(whole, recorded, foreign ? "replayed-elsewhere" : "replayed")
}

/** Test hook. */
export function clearResponsesDeltaLapsesForTest(): void {
  deltaLapsedUntil.clear()
}
