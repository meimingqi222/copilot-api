/**
 * Kiro Native Protocol Adapter (Anthropic Messages).
 *
 * Kiro has no Anthropic-compatible API: a Messages request is turned into a
 * Kiro conversation (`generateAssistantResponse`, or `/v1/responses` for
 * accounts in Kiro IDE's CreateResponse experiment) and Kiro's AWS event
 * stream / SSE is turned back into Messages events. Ported from Magpie's
 * `@magpie-community/opencode-kiro-auth` plugin.
 */

import { randomBytes } from "node:crypto"

import { HTTPError } from "~/lib/error"
import { asRecord } from "~/lib/json-shape"
import {
  getMutableProviderConnection,
  type ProviderConnection,
} from "~/lib/provider-connections"

import {
  markKiroRegionRefused,
  markKiroRegionSpent,
  resolveKiroAuth,
} from "~/services/kiro/account"
import { kiroStoredFromConnection } from "~/services/kiro/auth"
import {
  KIRO_CREDIT_REGIONS,
  KIRO_TOO_LONG,
  kiroIsThinksModel,
} from "~/services/kiro/constants"
import {
  kiroErrorResponse,
  kiroFailure,
  kiroRequestId,
  kiroTooLongSaid,
  kiroUsedUpSaid,
  kiroWaitOf,
} from "~/services/kiro/errors"
import { loadKiroModelCatalog } from "~/services/kiro/models"
import {
  kiroPromptTokens,
  kiroReasoningScope,
  kiroSent,
  kiroSessionOf,
  kiroThinkingBudget,
  kiroToolNames,
  type KiroRequestInput,
} from "~/services/kiro/request"
import {
  kiroSearchFailedText,
  kiroSecretless,
  KIRO_SEARCH_NAME,
  KIRO_SEARCH_PURPOSE,
  KIRO_SEARCH_QUERY,
  hostedSearch,
  keepKiroSearched,
  type KiroHostedSearch,
} from "~/services/kiro/search-spec"
import { kiroWebSearch, type KiroSearchAnswer } from "~/services/kiro/search"
import {
  collectKiroMessage,
  kiroCrMessages,
  kiroEvents,
  kiroGarMessages,
  openKiroReplyStream,
  type KiroRawEvent,
  type KiroStreamEvent,
  type KiroUsage,
} from "~/services/kiro/stream"
import { kiroPaced } from "~/services/kiro/transport"
import type { KiroAuthContext } from "~/services/kiro/types"

import type { AdapterMessagesResult, ProtocolAdapter } from "./types"

interface KiroAskParams {
  connection: ProviderConnection
  credential: { id: string }
  req: KiroRequestInput
  model: string
  budget: number
  conversation: string
  signal?: AbortSignal
}

interface KiroAskResult {
  res: Response
  auth: KiroAuthContext
  sse: boolean
  prompt: number
  scope: string
}

function isAbort(error: unknown): boolean {
  return (error as { name?: string })?.name === "AbortError"
}

function liveCredential(
  connection: ProviderConnection,
  credential: { id: string },
) {
  const live = getMutableProviderConnection(connection.id) ?? connection
  const found = live.credentials.find((item) => item.id === credential.id)
  return { connection: live, credential: found ?? live.credentials[0]! }
}

async function resolveAuthFor(
  connection: ProviderConnection,
  credential: { id: string },
  options: {
    forceRefresh?: boolean
    failedAccessToken?: string
    signal?: AbortSignal
  } = {},
): Promise<KiroAuthContext> {
  const live = liveCredential(connection, credential)
  return resolveKiroAuth(live.connection, live.credential, options)
}

async function sendTurn(
  params: KiroAskParams,
  auth: KiroAuthContext,
): Promise<KiroAskResult> {
  const live = liveCredential(params.connection, params.credential)
  const stored = kiroStoredFromConnection(live.connection)
  const catalog =
    kiroIsThinksModel(params.model) ? undefined : (
      await loadKiroModelCatalog(params.connection, auth, params.signal)
    )
  const scope = kiroReasoningScope(
    params.connection.id,
    auth,
    stored,
    params.model,
  )
  const sent = await kiroSent({
    req: params.req,
    model: params.model,
    profile: auth.profile,
    budget: params.budget,
    conversation: params.conversation,
    scope,
    catalog,
  })
  const prompt = kiroPromptTokens(sent)
  const { res, sse } = await kiroPaced(
    params.connection,
    auth,
    JSON.stringify(sent),
    params.signal,
  )
  return { res, auth, sse, prompt, scope }
}

async function askKiro(params: KiroAskParams): Promise<KiroAskResult> {
  let auth = await resolveAuthFor(params.connection, params.credential, {
    signal: params.signal,
  })
  const send = async (current: KiroAuthContext): Promise<KiroAskResult> => {
    try {
      return await sendTurn(params, current)
    } catch (error) {
      if (isAbort(error) || error instanceof HTTPError) throw error
      throw kiroErrorResponse(
        502,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  let result = await send(auth)
  if (result.res.status === 403) {
    await result.res.body?.cancel().catch(() => undefined)
    auth = await resolveAuthFor(params.connection, params.credential, {
      forceRefresh: true,
      failedAccessToken: result.auth.token,
      signal: params.signal,
    })
    result = await send(auth)
  }
  if (result.res.status === 403 && result.auth.key) {
    const text = (await result.res.text()).slice(0, 1 << 20)
    const failure = kiroFailure(403, text, kiroRequestId(result.res.headers))
    const wait = kiroWaitOf(result.res.headers, text)
    markKiroRegionRefused(result.auth.key, result.auth.region)
    const next = await resolveAuthFor(params.connection, params.credential, {
      signal: params.signal,
    })
    if (next.region === result.auth.region) {
      throw kiroErrorResponse(failure.status, failure.message, wait)
    }
    result = await send(next)
  }
  const tried = new Set<string>()
  while (!result.res.ok && result.auth.key) {
    const text = (await result.res.text()).slice(0, 1 << 20)
    const failure = kiroFailure(
      result.res.status,
      text,
      kiroRequestId(result.res.headers),
    )
    const wait = kiroWaitOf(result.res.headers, text)
    if (!kiroUsedUpSaid(failure.message)) {
      throw kiroErrorResponse(failure.status, failure.message, wait)
    }
    tried.add(result.auth.region)
    markKiroRegionSpent(result.auth.key, result.auth.region)
    let next: KiroAuthContext
    try {
      next = await resolveAuthFor(params.connection, params.credential, {
        signal: params.signal,
      })
    } catch (error) {
      if (error instanceof HTTPError && error.response.status === 429) {
        throw kiroErrorResponse(
          429,
          `${error.message} ${failure.message}`,
          wait,
        )
      }
      throw error
    }
    if (tried.has(next.region)) {
      const off = KIRO_CREDIT_REGIONS.filter(
        (region) => !next.open?.includes(region),
      )
      const head =
        `Kiro credits used up in ${(next.open ?? []).join(", ")}`
        + (off.length ?
          `; ${off.join(", ")} not enabled: ask your admin to enable it`
        : "")
        + ". "
      throw kiroErrorResponse(429, head + failure.message, wait)
    }
    result = await send(next)
  }
  if (!result.res.ok) {
    const text = (await result.res.text()).slice(0, 1 << 20)
    const failure = kiroFailure(
      result.res.status,
      text,
      kiroRequestId(result.res.headers),
    )
    throw kiroErrorResponse(
      failure.status,
      failure.message,
      kiroWaitOf(result.res.headers, text),
    )
  }
  return result
}

async function* rawEventsFor(
  result: KiroAskResult,
): AsyncGenerator<KiroRawEvent> {
  if (!result.res.body) {
    throw kiroErrorResponse(502, "Kiro returned an empty reply")
  }
  yield* result.sse ?
    kiroCrMessages(result.res.body)
  : kiroGarMessages(result.res.body)
}

function semanticEvents(
  result: KiroAskResult,
  model: string,
  budget: number,
): AsyncGenerator<KiroStreamEvent> {
  return kiroEvents(rawEventsFor(result), {
    model,
    budget,
    scope: result.scope,
    prompt: result.prompt,
  })
}

interface KiroSearchParams {
  connection: ProviderConnection
  credential: { id: string }
  req: KiroRequestInput
  model: string
  budget: number
  conversation: string
  hosted: KiroHostedSearch
  first: KiroAskResult
  signal?: AbortSignal
}

interface KiroSearchTurnState {
  said: Array<Record<string, unknown>>
  calls: Array<{ args: string }>
  client: boolean
  current: { args: string } | null
  stop: Extract<KiroStreamEvent, { kind: "stop" }> | null
}

interface KiroSearchRuntime {
  connection: ProviderConnection
  credential: { id: string }
  hosted: KiroHostedSearch
  signal?: AbortSignal
  usage: KiroUsage
  auth: KiroAuthContext
  refreshed: boolean
}

function kiroSearchStreamEvent(
  state: KiroSearchTurnState,
  event: KiroStreamEvent,
): Array<KiroStreamEvent> {
  if (event.kind === "toolStart") {
    state.current = event.name === KIRO_SEARCH_NAME ? { args: "" } : null
    if (state.current) {
      state.calls.push(state.current)
      return []
    }
    state.client = true
    state.said.push({
      type: "tool_use",
      id: event.id,
      name: event.name,
      input: "",
    })
    return [event]
  }
  if (event.kind === "toolArgs") {
    if (state.current) {
      state.current.args += event.text
      return []
    }
    const block = state.said.at(-1)
    if (block?.type === "tool_use") {
      block.input = `${block.input ?? ""}${event.text}`
    }
    return [event]
  }
  if (event.kind === "stop") {
    state.stop = event
    return []
  }
  if (event.kind === "text") {
    const block = state.said.at(-1)
    if (block?.type === "text") {
      block.text = `${block.text ?? ""}${event.text}`
    } else {
      state.said.push({ type: "text", text: event.text })
    }
  } else if (event.kind === "think") {
    const block = state.said.at(-1)
    if (block?.type === "thinking") {
      block.thinking = `${block.thinking ?? ""}${event.text}`
    } else {
      state.said.push({
        type: "thinking",
        thinking: event.text,
        signature: "",
      })
    }
  } else if (event.kind === "sig") {
    if (state.said.at(-1)?.type !== "thinking") {
      state.said.push({ type: "thinking", thinking: "", signature: "" })
    }
    state.said.at(-1)!.signature =
      `${state.said.at(-1)!.signature ?? ""}${event.text}`
  } else if (event.kind === "redacted") {
    state.said.push({ type: "redacted_thinking", data: event.text })
  }
  return [event]
}

async function* runKiroSearchCalls(
  rt: KiroSearchRuntime,
  state: KiroSearchTurnState,
): AsyncGenerator<KiroStreamEvent> {
  for (const block of state.said) {
    if (block.type !== "tool_use") continue
    try {
      block.input = block.input ? JSON.parse(String(block.input)) : {}
    } catch {
      block.input = {}
    }
  }
  for (const call of state.calls) {
    const id = `srvtoolu_${randomBytes(12).toString("hex")}`
    let input: Record<string, unknown> = {}
    try {
      const parsed = asRecord(call.args ? JSON.parse(call.args) : {})
      if (parsed) input = parsed
    } catch {
      input = {}
    }
    const { [KIRO_SEARCH_PURPOSE]: _purpose, ...shown } = input
    input = shown
    yield { kind: "serverTool", id, name: KIRO_SEARCH_NAME, input }
    const query = typeof input.query === "string" ? input.query.trim() : ""
    let found: KiroSearchAnswer
    if (!query) found = { code: "invalid_tool_input" }
    else if (query.length > KIRO_SEARCH_QUERY)
      found = { code: "query_too_long" }
    else if ((rt.usage.searches ?? 0) >= rt.hosted.uses) {
      found = { code: "max_uses_exceeded" }
    } else {
      rt.usage.searches = (rt.usage.searches ?? 0) + 1
      found = await kiroWebSearch(
        rt.connection,
        rt.auth,
        query,
        rt.hosted,
        rt.signal,
      )
      if ("status" in found && found.status === 403 && !rt.refreshed) {
        rt.refreshed = true
        try {
          rt.auth = await resolveAuthFor(rt.connection, rt.credential, {
            forceRefresh: true,
            failedAccessToken: rt.auth.token,
            signal: rt.signal,
          })
          found = await kiroWebSearch(
            rt.connection,
            rt.auth,
            query,
            rt.hosted,
            rt.signal,
          )
        } catch (error) {
          if (isAbort(error) || rt.signal?.aborted) throw error
          found = {
            code: "unavailable",
            why: kiroSecretless(
              error instanceof Error ? error.message : String(error),
            ),
          }
        }
      }
      if ("status" in found && found.status === 403) {
        found = {
          code: "unavailable",
          why: "Kiro turned down the token for its web search (403)",
        }
      }
    }
    const content =
      "results" in found ?
        found.results
      : {
          type: "web_search_tool_result_error",
          error_code: found.code,
        }
    keepKiroSearched(
      id,
      "results" in found ?
        found.text
      : kiroSearchFailedText(found.code) + (found.why ? ` (${found.why})` : ""),
    )
    yield { kind: "searched", id, content }
    state.said.push(
      { type: "server_tool_use", id, name: KIRO_SEARCH_NAME, input },
      { type: "web_search_tool_result", tool_use_id: id, content },
    )
  }
}

async function* searchingKiro(
  params: KiroSearchParams,
): AsyncGenerator<KiroStreamEvent> {
  const {
    connection,
    credential,
    hosted,
    model,
    budget,
    signal,
    conversation,
  } = params
  let { first } = params
  const messages = [...(params.req.messages ?? [])]
  const usage: KiroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reported: false,
    searches: 0,
  }
  const runtime: KiroSearchRuntime = {
    connection,
    credential,
    hosted,
    signal,
    usage,
    auth: first.auth,
    refreshed: false,
  }
  for (let turn = 1; ; turn++) {
    const state: KiroSearchTurnState = {
      said: [],
      calls: [],
      client: false,
      current: null,
      stop: null,
    }
    for await (const event of semanticEvents(first, model, budget)) {
      if (event.kind === "error") {
        if (turn > 1 && kiroTooLongSaid(event.text)) {
          yield { ...event, status: 400, text: KIRO_TOO_LONG + event.text }
        } else {
          yield turn > 1 ? { ...event, status: 502 } : event
        }
        return
      }
      for (const item of kiroSearchStreamEvent(state, event)) yield item
    }
    if (signal?.aborted) {
      throw Object.assign(new Error("the request was cancelled"), {
        name: "AbortError",
      })
    }
    const stop = state.stop
    if (!stop) return
    usage.input += stop.usage.input
    usage.output += stop.usage.output
    usage.cacheRead += stop.usage.cacheRead
    usage.cacheWrite += stop.usage.cacheWrite
    usage.reported ||= stop.usage.reported
    if (stop.usage.credits !== undefined) {
      usage.credits = (usage.credits ?? 0) + stop.usage.credits
    }
    yield* runKiroSearchCalls(runtime, state)
    if (state.calls.length === 0) {
      yield { ...stop, usage }
      return
    }
    if (signal?.aborted) {
      throw Object.assign(new Error("the request was cancelled"), {
        name: "AbortError",
      })
    }
    if (state.client) {
      yield { kind: "stop", reason: "tool_use", usage }
      return
    }
    if (turn >= hosted.uses + 2) {
      yield { kind: "stop", reason: "pause_turn", usage }
      return
    }
    messages.push({ role: "assistant", content: state.said })
    let next: KiroAskResult
    try {
      next = await askKiro({
        connection,
        credential,
        req: { ...params.req, messages },
        model,
        budget,
        conversation,
        signal,
      })
    } catch (error) {
      if (error instanceof HTTPError) {
        yield {
          kind: "error",
          status: error.response.status,
          text: `Kiro, after its web search: ${error.message} (${error.response.status})`,
        }
        return
      }
      throw error
    }
    first = next
    runtime.auth = next.auth
  }
}

interface KiroReplyContext {
  events: AsyncIterable<KiroStreamEvent>
  model: string
  names: Map<string, string>
}

async function createKiroReply(params: {
  connection: ProviderConnection
  credential: { id: string }
  target: { upstreamModelId?: string }
  payload: unknown
  signal?: AbortSignal
  ctx?: {
    forwardedHeaders?: Record<string, string | undefined>
    c?: { req: { header(name: string): string | undefined } }
  }
}): Promise<KiroReplyContext> {
  const payload = asRecord(params.payload) ?? {}
  const req = payload as unknown as KiroRequestInput
  const model = params.target.upstreamModelId || String(payload.model ?? "auto")
  const budget = kiroThinkingBudget(req, model)
  const hosted = hostedSearch(req)
  if (hosted && "error" in hosted) {
    throw kiroErrorResponse(400, hosted.error)
  }
  const names = kiroToolNames(req)
  const conversation = kiroSessionOf(
    params.ctx?.forwardedHeaders,
    params.ctx?.c ? (name) => params.ctx!.c!.req.header(name) : undefined,
  )
  const first = await askKiro({
    connection: params.connection,
    credential: params.credential,
    req,
    model,
    budget,
    conversation,
    signal: params.signal,
  })
  const events =
    hosted ?
      searchingKiro({
        connection: params.connection,
        credential: params.credential,
        req,
        model,
        budget,
        conversation,
        hosted,
        first,
        signal: params.signal,
      })
    : semanticEvents(first, model, budget)
  return { events, model, names }
}

export const kiroNativeAdapter: ProtocolAdapter = {
  protocol: "kiro-native",
  translation: {
    promptsForJsonObject: true,
    rejectsHistoricalReasoning: true,
    preservesReasoningEffort: true,
  },
  async createMessages({
    target,
    connection,
    credential,
    payload,
    signal,
    ctx,
  }) {
    const reply = await createKiroReply({
      connection,
      credential,
      target,
      payload,
      signal,
      ctx: ctx as unknown as {
        forwardedHeaders?: Record<string, string | undefined>
        c?: { req: { header(name: string): string | undefined } }
      },
    })
    if (payload.stream === true) {
      const stream = await openKiroReplyStream(
        reply.events,
        reply.model,
        reply.names,
      )
      return {
        credentialId: credential.id,
        response: stream as unknown as AsyncIterable<unknown>,
      } satisfies AdapterMessagesResult
    }
    return {
      credentialId: credential.id,
      response: await collectKiroMessage(
        reply.events,
        reply.model,
        reply.names,
      ),
    } satisfies AdapterMessagesResult
  },
}
