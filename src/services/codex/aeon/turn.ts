/**
 * Serves a Codex Responses request on a Codex Aeon cloud thread instead of
 * the stateless `/responses` endpoint.
 *
 * The cloud thread keeps the conversation, so each request only adds what is
 * new and the upstream prompt cache stays warm. Client tools are offered as
 * the thread's dynamic tools: a tool call parks the cloud turn, and the
 * client's next request answers it with `RespondServerRequest`. A parked call
 * expires after one to two minutes; the results then go to the same thread as
 * a message, which still reuses its cache.
 *
 * Ported from Magpie's codex-aeon plugin (lib/aeon-client.mjs, translator.mjs).
 */
import type {
  ApiCredential,
  ProviderConnection,
} from "~/lib/provider-connections"
import type {
  IRPart,
  IRTool,
  IRUsage,
  RequestIR,
  StreamEvent,
} from "~/services/ir/types"
import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"
import type { RequestExecutionContext } from "~/services/providers/runtime"

import { HTTPError } from "~/lib/error"
import { logger } from "~/lib/logger"
import { getCredentialContextString } from "~/lib/provider-connections"
import { canonicalNativeModelId } from "~/lib/route-target/model-reference"
import { resolveCodexSessionHeaders } from "~/services/codex/session-headers"
import { resolveCodexServiceTier } from "~/services/codex/upstream-body"
import { decodeResponsesRequest } from "~/services/ir/codecs/responses/request"
import { encodeResponsesStream } from "~/services/ir/codecs/responses/stream"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import { collectResponsesFromEventStream } from "~/services/responses/sse-collector"

import { type AeonAuth, callAeon, openAeonAttach, serverRequestId } from "./rpc"
import {
  type AeonTurnPlan,
  type HistoryEntry,
  type PendingToolCall,
  dropAeonThread,
  flattenHistory,
  hashHistory,
  planAeonTurn,
  saveAeonThread,
  threadFingerprint,
} from "./threads"

/** Parallel tool calls arrive one by one; wait this long for the next. */
const TOOL_CALL_SETTLE_MS = 250
const AEON_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"])

type AeonInputItem =
  | { text: { text: string } }
  | { image: { image: { url: string } } }

interface TurnSetup {
  auth: AeonAuth
  threadId: string
  turnId?: string
  attach: AsyncIterator<Record<string, unknown>>
  attachCtl: AbortController
  /** History the thread holds once this turn's input is in. */
  history: Array<HistoryEntry>
  /** Server requests already answered; Attach replays them on reconnect. */
  answered: Set<string>
  fingerprint: string
  key?: string
}

type ToolResult = Extract<IRPart, { type: "tool_result" }>

function aeonEffort(ir: RequestIR): string {
  const effort = ir.generation?.reasoning?.effort
  if (effort && AEON_EFFORTS.has(effort)) return effort
  return effort === "none" || effort === "minimal" ? "low" : "medium"
}

function aeonServiceTier(payload: ResponsesPayload): string | undefined {
  const tier = resolveCodexServiceTier(payload.service_tier)
  return tier === "priority" ? "fast" : tier
}

function imageUrl(part: IRPart): string | undefined {
  if (part.type !== "image") return undefined
  return part.source.type === "url" ?
      part.source.url
    : `data:${part.source.mediaType};base64,${part.source.data}`
}

function partText(part: IRPart): string {
  switch (part.type) {
    case "text": {
      return part.text
    }
    case "tool_call": {
      return `[Tool call ${part.name} ${part.id}]: ${part.arguments}`
    }
    case "tool_result": {
      return `[Tool result ${part.callId}${part.isError ? " (error)" : ""}]: ${resultText(part)}`
    }
    default: {
      return ""
    }
  }
}

function resultText(part: ToolResult): string {
  return part.content
    .map((item) => (item.type === "text" ? item.text : `[${item.type}]`))
    .join("\n")
}

/** User parts sent as-is: text joined, images kept. */
function userInput(parts: Array<IRPart>): Array<AeonInputItem> {
  const text = parts.map(partText).filter(Boolean).join("\n\n")
  const items: Array<AeonInputItem> = text ? [{ text: { text } }] : []
  for (const part of parts) {
    const url = imageUrl(part)
    if (url) items.push({ image: { image: { url } } })
  }
  return items.length > 0 ? items : [{ text: { text: " " } }]
}

/** A new thread gets earlier turns as one transcript message. */
function transcriptInput(history: Array<HistoryEntry>): Array<AeonInputItem> {
  if (history.every((entry) => entry.role === "user")) {
    return userInput(history.flatMap((entry) => entry.parts))
  }
  const label = { user: "User", assistant: "Assistant", tool: "Tool" }
  const lines = history.map(
    (entry) =>
      `${label[entry.role]}:\n${entry.parts.map(partText).filter(Boolean).join("\n")}`,
  )
  const items: Array<AeonInputItem> = [{ text: { text: lines.join("\n\n") } }]
  const last = history.at(-1)
  if (last?.role === "user") {
    for (const part of last.parts) {
      const url = imageUrl(part)
      if (url) items.push({ image: { image: { url } } })
    }
  }
  return items
}

function dynamicTools(tools: Array<IRTool> | undefined): Array<unknown> {
  return (tools ?? []).map((tool) => ({
    function: {
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: tool.parameters,
    },
  }))
}

function instructionsText(ir: RequestIR): string {
  return ir.instructions
    .flatMap((instruction) => instruction.parts.map((part) => part.text))
    .join("\n\n")
    .trim()
}

async function addUserMessage(
  auth: AeonAuth,
  options: {
    threadId: string
    ir: RequestIR
    model: string
    serviceTier?: string
    input: Array<AeonInputItem>
    signal: AbortSignal
  },
): Promise<string | undefined> {
  const { ir } = options
  const format = ir.generation?.textFormat
  const outputSchema =
    format?.type === "json_schema" ? format.jsonSchema.schema : undefined
  const result = await callAeon<{ turn?: { id?: string } }>(
    auth,
    "ThreadService/AddUserMessage",
    {
      threadId: options.threadId,
      clientUserMessageId: crypto.randomUUID(),
      model: options.model,
      effort: aeonEffort(ir),
      input: { values: options.input },
      summary: { string: "REASONING_SUMMARY_STRING_AUTO" },
      ...(options.serviceTier ?
        { serviceTier: { string: options.serviceTier } }
      : {}),
      ...(outputSchema && typeof outputSchema === "object" ?
        { outputSchema }
      : {}),
    },
    options.signal,
  )
  return result.turn?.id
}

function toolResultItems(part: ToolResult): Array<unknown> {
  const items: Array<unknown> = []
  const text = part.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n")
  items.push({ inputText: { text } })
  for (const item of part.content) {
    const url = imageUrl(item)
    if (url) items.push({ inputImage: { imageUrl: url } })
  }
  return items
}

/**
 * Answers the parked calls. Returns false when the upstream forgot them
 * before any was answered, so the caller can send the results as a message.
 */
async function answerParkedCalls(
  auth: AeonAuth,
  threadId: string,
  pending: Array<PendingToolCall>,
  results: Array<ToolResult>,
  signal: AbortSignal,
): Promise<boolean> {
  const byCallId = new Map(results.map((result) => [result.callId, result]))
  let answered = 0
  for (const call of pending) {
    const result = byCallId.get(call.callId)
    try {
      await callAeon(
        auth,
        "ThreadService/RespondServerRequest",
        {
          threadId,
          requestId: call.requestId,
          result: {
            dynamicToolCallResponse: {
              contentItems: {
                values:
                  result ?
                    toolResultItems(result)
                  : [{ inputText: { text: "Tool call was not executed." } }],
              },
              success: result ? !result.isError : false,
            },
          },
        },
        signal,
      )
      answered++
    } catch (error) {
      if (
        answered === 0
        && error instanceof HTTPError
        && error.response.status === 404
      ) {
        return false
      }
      throw error
    }
  }
  return true
}

async function prewarm(
  auth: AeonAuth,
  ir: RequestIR,
  model: string,
  serviceTier: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  const instructions = instructionsText(ir)
  const tools = dynamicTools(ir.tools)
  const result = await callAeon<{ thread?: { id?: string } }>(
    auth,
    "ThreadService/Prewarm",
    {
      ephemeral: true,
      threadSource: "aeon_child",
      model,
      deferredEnvironment: true,
      enableTokenUsageProjection: true,
      sandbox: "SANDBOX_MODE_DANGER_FULL_ACCESS",
      approvalPolicy: { string: "ASK_FOR_APPROVAL_STRING_NEVER" },
      config: { features: { flags: { apps: false } } },
      ...(serviceTier ? { serviceTier: { string: serviceTier } } : {}),
      ...(instructions ? { baseInstructions: instructions } : {}),
      ...(tools.length > 0 ? { dynamicTools: { values: tools } } : {}),
    },
    signal,
  )
  const threadId = result.thread?.id
  if (!threadId) throw new Error("Codex Aeon Prewarm returned no thread id")
  return threadId
}

/** Opens the thread's stream and starts this request's turn on it. */
async function startTurn(
  auth: AeonAuth,
  plan: AeonTurnPlan,
  request: {
    ir: RequestIR
    model: string
    serviceTier?: string
    entries: Array<HistoryEntry>
    signal?: AbortSignal
  },
): Promise<Omit<TurnSetup, "fingerprint" | "key">> {
  const { ir, model, serviceTier, entries } = request
  const attachCtl = new AbortController()
  request.signal?.addEventListener("abort", () => attachCtl.abort(), {
    once: true,
  })
  const threadId =
    plan.kind === "fresh" ?
      await prewarm(auth, ir, model, serviceTier, attachCtl.signal)
    : plan.state.threadId
  const attach = await openAeonAttach(auth, threadId, attachCtl.signal)
  try {
    let turnId: string | undefined
    if (plan.kind === "tool_results") {
      const parked = await answerParkedCalls(
        auth,
        threadId,
        plan.state.pending,
        plan.results,
        attachCtl.signal,
      )
      turnId =
        parked ?
          plan.state.turnId
        : await addUserMessage(auth, {
            threadId,
            ir,
            model,
            serviceTier,
            input: userInput(plan.results),
            signal: attachCtl.signal,
          })
    } else {
      turnId = await addUserMessage(auth, {
        threadId,
        ir,
        model,
        serviceTier,
        input:
          plan.kind === "message" ?
            userInput(plan.parts)
          : transcriptInput(entries),
        signal: attachCtl.signal,
      })
    }
    const answered = new Set(
      plan.kind === "tool_results" ?
        plan.state.pending.map((call) => call.requestId)
      : [],
    )
    return {
      auth,
      threadId,
      turnId,
      attach,
      attachCtl,
      history: entries,
      answered,
    }
  } catch (error) {
    attachCtl.abort()
    throw error
  }
}

function usageFrom(last: Record<string, unknown>): IRUsage {
  const count = (key: string) => Number(last[key] ?? 0)
  return {
    source: "reported",
    inputTokens: count("inputTokens"),
    cacheReadTokens: count("cachedInputTokens"),
    outputTokens: count("outputTokens"),
    reasoningTokens: count("reasoningOutputTokens"),
    totalTokens:
      count("totalTokens") || count("inputTokens") + count("outputTokens"),
  }
}

function params(
  notification: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  const value = notification[name] as { params?: Record<string, unknown> }
  return value?.params
}

/** Translates the turn's NDJSON envelopes into IR stream events. */
async function* pumpTurn(
  setup: TurnSetup,
  request: { ir: RequestIR; model: string; signal?: AbortSignal },
): AsyncGenerator<StreamEvent> {
  const { auth, threadId, attach, attachCtl } = setup
  let turnId = setup.turnId
  const tools = new Map((request.ir.tools ?? []).map((t) => [t.name, t]))
  const output: Array<IRPart> = []
  const openParts = new Map<string, number>()
  const pending: Array<PendingToolCall> = []
  let index = 0
  let settle: ReturnType<typeof setTimeout> | undefined
  let finished = false

  yield {
    type: "message_start",
    id: `resp_${threadId}`,
    model: request.model,
    source: { wire: "responses", providerId: "codex" },
  }

  const textPart = function* (
    key: string,
    kind: "text" | "thinking",
    delta: string,
  ): Generator<StreamEvent> {
    let at = openParts.get(key)
    if (at === undefined) {
      at = index++
      openParts.set(key, at)
      const part: IRPart =
        kind === "text" ?
          { type: "text", text: "" }
        : { type: "thinking", text: "", source: { wire: "responses" } }
      output[at] = part
      yield { type: "part_start", partId: key, index: at, part: { ...part } }
    }
    const part = output[at]
    if (part.type === "text" || part.type === "thinking") part.text += delta
    yield {
      type: "part_delta",
      partId: key,
      index: at,
      delta: { type: kind, text: delta },
    }
  }

  const closeParts = function* (): Generator<StreamEvent> {
    for (const [key, at] of openParts) {
      yield { type: "part_end", partId: key, index: at }
    }
    openParts.clear()
  }

  try {
    while (true) {
      const step = await attach.next().catch((error: unknown) => {
        // The settle timer aborts the stream once tool calls are in.
        if (
          pending.length > 0
          && attachCtl.signal.aborted
          && !request.signal?.aborted
        )
          return { done: true as const, value: undefined }
        throw error
      })
      if (step.done) break
      const envelope = step.value
      if (envelope.error) {
        const error = envelope.error as { message?: string }
        throw new Error(error.message ?? "Codex Aeon stream error")
      }
      const result = envelope.result as Record<string, unknown> | undefined
      const serverRequest = result?.serverRequest as
        | Record<string, { id?: unknown; params?: Record<string, unknown> }>
        | undefined
      if (serverRequest) {
        const toolCall = serverRequest.itemToolCall
        if (!toolCall) {
          // Only client tools exist; refuse sandbox requests so the turn moves on.
          const [kind] = Object.keys(serverRequest)
          const requestId = serverRequestId(serverRequest[kind]?.id)
          if (requestId)
            void callAeon(auth, "ThreadService/RespondServerRequest", {
              threadId,
              requestId,
              error: {
                code: -32601,
                message: "Use the provided client tools.",
              },
            }).catch(() => {})
          continue
        }
        const requestId = serverRequestId(toolCall.id)
        if (setup.answered.has(requestId)) continue
        setup.answered.add(requestId)
        const p = toolCall.params ?? {}
        turnId ??= typeof p.turnId === "string" ? p.turnId : undefined
        const callId =
          typeof p.callId === "string" && p.callId ?
            p.callId
          : serverRequestId(toolCall.id)
        const name = String(p.tool ?? "")
        const args =
          typeof p.arguments === "string" ?
            p.arguments
          : JSON.stringify(p.arguments ?? {})
        const tool = tools.get(name)
        yield* closeParts()
        const at = index++
        const part: IRPart = {
          type: "tool_call",
          id: callId,
          name,
          arguments: "",
          ...(tool?.namespace ?
            { namespace: tool.namespace, originalName: tool.originalName }
          : {}),
          ...(tool?.responsesType ? { responsesType: tool.responsesType } : {}),
        }
        output[at] = part
        yield {
          type: "part_start",
          partId: callId,
          index: at,
          part: { ...part },
        }
        part.arguments = args
        yield {
          type: "part_delta",
          partId: callId,
          index: at,
          delta: { type: "tool_arguments", text: args },
        }
        yield { type: "part_end", partId: callId, index: at }
        pending.push({ callId, requestId })
        clearTimeout(settle)
        settle = setTimeout(() => attachCtl.abort(), TOOL_CALL_SETTLE_MS)
        continue
      }
      const notification = result?.notification as
        | Record<string, unknown>
        | undefined
      if (!notification) continue
      const errorParams = params(notification, "error")
      if (errorParams) {
        const inner = errorParams.error as { message?: string } | undefined
        if (!errorParams.willRetry)
          throw new Error(inner?.message ?? "Codex Aeon turn failed")
        continue
      }
      const forTurn = (p: Record<string, unknown>) =>
        !turnId || !p.turnId || p.turnId === turnId
      const message = params(notification, "itemAgentMessageDelta")
      if (message && forTurn(message) && typeof message.delta === "string") {
        yield* textPart(
          `msg_${String(message.itemId ?? "")}`,
          "text",
          message.delta,
        )
        continue
      }
      const summary = params(notification, "itemReasoningSummaryTextDelta")
      if (summary && forTurn(summary) && typeof summary.delta === "string") {
        yield* textPart(
          `rs_${String(summary.itemId ?? "")}`,
          "thinking",
          summary.delta,
        )
        continue
      }
      const usage = params(notification, "threadTokenUsageUpdated")
      if (usage) {
        const last = (usage.tokenUsage as { last?: Record<string, unknown> })
          ?.last
        if (last) yield { type: "usage", usage: usageFrom(last) }
        continue
      }
      const completed = params(notification, "turnCompleted")
      if (completed) {
        const turn = completed.turn as
          | { id?: string; error?: { message?: string } }
          | undefined
        if (turnId && turn?.id && turn.id !== turnId) continue
        if (turn?.error?.message) throw new Error(turn.error.message)
        pending.length = 0
        break
      }
    }
    yield* closeParts()
    finished = true
    saveAeonThread(setup.key, {
      threadId,
      fingerprint: setup.fingerprint,
      ...historyAfter(setup.history, output),
      pending: [...pending],
      turnId,
    })
    yield {
      type: "message_end",
      stop: { reason: pending.length > 0 ? "tool_calls" : "complete" },
      status: "completed",
    }
  } finally {
    clearTimeout(settle)
    attachCtl.abort()
    if (!finished) {
      dropAeonThread(setup.key)
      if (turnId && pending.length === 0)
        void callAeon(auth, "ThreadService/InterruptTurn", {
          threadId,
          turnId,
        }).catch(() => {})
    }
  }
}

function historyAfter(
  history: Array<HistoryEntry>,
  output: Array<IRPart>,
): { historyHash: string; historyLength: number } {
  const assistant = flattenHistory([
    {
      role: "assistant",
      parts: output.filter((part) => part.type !== "thinking"),
    },
  ])
  const all = [...history, ...assistant]
  return { historyHash: hashHistory(all), historyLength: all.length }
}

/** The conversation's thread key; scoped so tenants and accounts never share. */
function threadKey(
  connection: ProviderConnection,
  payload: ResponsesPayload,
  ctx?: RequestExecutionContext,
): string | undefined {
  const { sessionId } = resolveCodexSessionHeaders(payload, ctx)
  if (!sessionId) return undefined
  return [connection.id, ctx?.transcriptScopeId ?? "", sessionId].join("::")
}

export async function createAeonResponses(
  target: { connection: ProviderConnection; credential: ApiCredential },
  payload: ResponsesPayload,
  signal?: AbortSignal,
  ctx?: RequestExecutionContext,
): Promise<AsyncIterable<CopilotStreamEventLike> | ResponsesResponse> {
  const { connection, credential } = target
  const ir = decodeResponsesRequest(payload)
  const model = canonicalNativeModelId(payload.model)
  const serviceTier = aeonServiceTier(payload)
  const fingerprint = threadFingerprint(ir, serviceTier)
  const entries = flattenHistory(ir.turns)
  const key = threadKey(connection, payload, ctx)
  const request = { ir, model, serviceTier, entries, signal }

  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  if (!token)
    throw new Error(`Codex access token missing for "${connection.name}"`)
  const auth: AeonAuth = {
    connection,
    accessToken: token,
    accountId: getCredentialContextString(connection, "oauthAccountId"),
  }

  let plan = planAeonTurn(key, fingerprint, entries)
  let started: Omit<TurnSetup, "fingerprint" | "key">
  try {
    started = await startTurn(auth, plan, request)
  } catch (error) {
    dropAeonThread(key)
    if (error instanceof HTTPError && error.response.status === 401) {
      auth.accessToken =
        (await ensureOAuthConnectionAccessToken(connection, credential, {
          forceRefresh: true,
          failedAccessToken: token,
        })) ?? token
    } else if (plan.kind === "fresh") {
      throw error
    } else {
      logger.warn(
        `[codex-aeon] thread ${plan.state.threadId} unusable, starting fresh: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    plan = { kind: "fresh" }
    started = await startTurn(auth, plan, request)
  }

  const events = encodeResponsesStream(
    pumpTurn({ ...started, fingerprint, key }, { ir, model, signal }),
    payload,
  )
  if (payload.stream === true) return events
  return collectResponsesFromEventStream(events, model)
}
