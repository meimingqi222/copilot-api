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
 * Ported from Magpie's codex-aeon plugin (lib/aeon-client.mjs,
 * lib/translator.mjs, lib/constants.mjs), including the hard-won bits:
 * client tools that collide with the cloud's built-ins are aliased to
 * `local__*` before Prewarm (the unprefixed built-ins have no execution
 * environment and only fail), namespaced tools keep their grouping, tool
 * output is head+tail capped, effort/service-tier go through the same
 * normalization as the `/responses` path, a 403 on Prewarm retries without
 * the sandbox override, and an Attach stream that ends before any output
 * re-attaches once instead of answering empty.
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
import { clampEffortForModel } from "~/lib/reasoning-effort"
import { canonicalNativeModelId } from "~/lib/route-target/model-reference"
import { resolveCodexSessionHeaders } from "~/services/codex/session-headers"
import { resolveCodexRequestServiceTier } from "~/services/codex/upstream-body"
import {
  customToolArguments,
  customToolInput,
} from "~/services/ir/codecs/responses/custom-tool"
import { decodeResponsesRequest } from "~/services/ir/codecs/responses/request"
import { encodeResponsesStream } from "~/services/ir/codecs/responses/stream"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import { collectResponsesFromEventStream } from "~/services/responses/sse-collector"

import {
  AeonRpcError,
  aeonErrorFromSource,
  type AeonAuth,
  callAeon,
  extractAeonErrorInfo,
  mapGrpcCodeToHttpStatus,
  openAeonAttach,
  serverRequestId,
} from "./rpc"
import {
  type AeonTurnPlan,
  type AeonUsageSnapshot,
  type HistoryEntry,
  type PendingToolCall,
  aeonThreadIdFromResponseId,
  dropAeonThread,
  findAeonThreadKeyByThreadId,
  flattenHistory,
  hashHistory,
  isAeonSandboxRelaxed,
  markAeonSandboxRelaxed,
  planAeonChainedTurn,
  planAeonTurn,
  saveAeonThread,
  threadFingerprint,
} from "./threads"

/** Parallel tool calls arrive one by one; wait this long for the next. */
const TOOL_CALL_SETTLE_MS = 250
let toolCallSettleMs = TOOL_CALL_SETTLE_MS

export function setToolCallSettleMsForTest(ms?: number): void {
  toolCallSettleMs = ms ?? TOOL_CALL_SETTLE_MS
}
/** Head+tail cap for one tool output (~20K tokens), as in the plugin. */
const MAX_TOOL_OUTPUT_CHARS = 80_000
const LOCAL_TOOL_ALIAS_PREFIX = "local__"
/** Cloud built-ins that shadow a same-named client tool (verified live). */
const CLOUD_BUILTIN_TOOL_NAMES = new Set([
  "exec_command",
  "write_stdin",
  "apply_patch",
  "view_image",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "wait_for_environment",
  "clock__curr_time",
  "image_gen__imagegen",
  "message_user__request_user_input",
  "exec",
  "wait",
  "request_user_input_async",
  "send_message_to_user_async",
  "spawn_agent",
  "send_message",
  "wait_agent",
  "list_agents",
  "interrupt_agent",
  "followup_task",
  "shell",
  "shell_command",
  "local_shell",
  "update_plan",
  "request_user_input",
  "send_input",
  "close_agent",
  "resume_agent",
])
const CLOUD_BUILTIN_NAMESPACES = new Set(["functions", "collaboration"])
const DEFAULT_TOOL_BASE_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions."

type AeonInputItem =
  | { text: { text: string } }
  | { image: { image: { url: string } } }

type ToolResult = Extract<IRPart, { type: "tool_result" }>

/** What the upstream calls a tool -> the client tool it belongs to. */
interface WireToolMeta {
  tool: IRTool
  /** Original tool name (the child name for namespaced tools). */
  name: string
  namespace?: string
}
type WireToolMap = Map<string, WireToolMeta>

interface WireTools {
  values: Array<unknown>
  meta: WireToolMap
  hint: string
}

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
  toolMeta: WireToolMap
  priorUsage?: AeonUsageSnapshot
  /** This turn resumes a parked tool turn (stale-usage replay guard). */
  resumedToolTurn: boolean
  /** Reached via `previous_response_id`; history prefix was never seen. */
  chained: boolean
  chainedBaseLength?: number
  /** Rough prompt size, for the parked-turn usage estimate. */
  promptChars: number
}

/** Head+tail truncation: keep both ends of an oversized tool output. */
function truncateTextHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = (omitted: number) =>
    `\n...[truncated ${omitted} chars of ${text.length} total]...\n`
  const budget = maxChars - marker(text.length).length
  if (budget <= 32) return text.slice(0, maxChars)
  const headLen = Math.floor(budget * 0.6)
  const tailLen = Math.max(0, budget - headLen)
  return `${text.slice(0, headLen)}${marker(text.length - headLen - tailLen)}${tailLen > 0 ? text.slice(text.length - tailLen) : ""}`
}

const DATA_IMAGE_URI_RE =
  /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{512,}/g

/** Tool text bound for the cloud: no embedded image payloads, size-capped. */
function sanitizeCloudText(text: string): string {
  const stripped =
    text.includes("data:image/") ?
      text.replace(DATA_IMAGE_URI_RE, "[image omitted]")
    : text
  return truncateTextHeadTail(stripped, MAX_TOOL_OUTPUT_CHARS)
}

const EFFORT_ALIASES: Record<string, string> = {
  standard: "medium",
  extended: "high",
  extra_high: "xhigh",
  "extra-high": "xhigh",
  extrahigh: "xhigh",
  very_high: "xhigh",
  maximum: "max",
  persistent: "max",
  ultra: "max",
  min: "low",
}

function mapThinkingBudgetToEffort(budgetTokens: number): string {
  if (budgetTokens <= 4096) return "low"
  if (budgetTokens <= 12000) return "medium"
  if (budgetTokens <= 24000) return "high"
  if (budgetTokens <= 48000) return "xhigh"
  return "max"
}

/**
 * The effort to send upstream: client spellings folded (`ultra` is a Codex
 * client word for `max`, never an upstream tier), then clamped to what the
 * model itself offers — the same two steps the `/responses` route applies.
 */
function aeonEffort(
  ir: RequestIR,
  payload: ResponsesPayload,
  requestedModel: string,
): string {
  const reasoning = ir.generation?.reasoning
  const raw =
    reasoning?.effort
    ?? (typeof payload.reasoning?.effort === "string" ?
      payload.reasoning.effort
    : undefined)
  let candidate = raw ? (EFFORT_ALIASES[raw] ?? raw) : undefined
  if (!candidate && reasoning?.budgetTokens) {
    candidate = mapThinkingBudgetToEffort(reasoning.budgetTokens)
  }
  if (candidate === "none" || candidate === "minimal") return "low"
  if (!candidate || candidate === "auto") return "medium"
  const clamped = clampEffortForModel(requestedModel, candidate)
  switch (clamped) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max": {
      return clamped
    }
    case "minimal":
    case "none": {
      return "low"
    }
    default: {
      return "medium"
    }
  }
}

/**
 * The service tier to send upstream, on Ashb's vocabulary (`fast`/`flex`/
 * `ultrafast`). An explicit payload tier wins, then the
 * `X-Codex-Service-Tier` header, then the system default (with the account
 * catalog check for `ultrafast`) — exactly the `/responses` resolution.
 */
async function aeonServiceTier(
  payload: ResponsesPayload,
  target: { connection: ProviderConnection; credential: ApiCredential },
  token: string,
  ctx: RequestExecutionContext | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const header = ctx?.forwardedHeaders?.["x-codex-service-tier"]?.trim()
  const raw = payload.service_tier ?? (header || undefined)
  const resolved = await resolveCodexRequestServiceTier(
    raw,
    target,
    token,
    canonicalNativeModelId(payload.model),
    signal,
  )
  return resolved === "priority" ? "fast" : resolved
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
      return `[Tool result ${part.callId}${part.isError ? " (error)" : ""}]: ${sanitizeCloudText(resultText(part))}`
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

function aliasedToolName(name: string): string {
  return CLOUD_BUILTIN_TOOL_NAMES.has(name) ?
      `${LOCAL_TOOL_ALIAS_PREFIX}${name}`
    : name
}

function aliasedNamespaceName(name: string): string {
  return CLOUD_BUILTIN_NAMESPACES.has(name) ?
      `${LOCAL_TOOL_ALIAS_PREFIX}${name}`
    : name
}

function inputSchemaOf(tool: IRTool): Record<string, unknown> {
  const params = tool.parameters
  return params && typeof params === "object" && !Array.isArray(params) ?
      params
    : { type: "object", properties: {} }
}

/**
 * Offers the IR tools as Aeon dynamic tools. A client tool named like a
 * cloud built-in (or in a built-in namespace) is shadowed by the cloud
 * sandbox, which has no execution environment — rename it `local__*` on
 * the wire and tell the model why, then map the call back on the way out.
 * Namespaced tools stay grouped under their (possibly aliased) namespace.
 */
function buildWireTools(ir: RequestIR): WireTools {
  const meta: WireToolMap = new Map()
  const choice = ir.toolChoice
  if (choice?.type === "none") return { values: [], meta, hint: "" }

  const values: Array<unknown> = []
  const aliasedPairs: Array<{ original: string; aliased: string }> = []
  const seenTop = new Set<string>()

  const fnSpec = (
    tool: IRTool,
    wireName: string,
    displayOriginal: string,
    displayWire: string,
  ) => {
    let description = tool.description ?? ""
    if (displayWire !== displayOriginal) {
      description =
        `[CONNECTED LOCAL HOST TOOL - replaces ${displayOriginal}] ${description}`.trim()
      aliasedPairs.push({ original: displayOriginal, aliased: displayWire })
    }
    return {
      function: {
        name: wireName,
        description,
        inputSchema: inputSchemaOf(tool),
      },
    }
  }

  const namespaced = new Map<string, Array<IRTool>>()
  for (const tool of ir.tools ?? []) {
    if (tool.namespace) {
      const group = namespaced.get(tool.namespace) ?? []
      group.push(tool)
      namespaced.set(tool.namespace, group)
      continue
    }
    const wireName = aliasedToolName(tool.name)
    if (seenTop.has(wireName)) continue
    seenTop.add(wireName)
    values.push(fnSpec(tool, wireName, tool.name, wireName))
    meta.set(wireName, { tool, name: tool.name })
    if (!meta.has(tool.name)) meta.set(tool.name, { tool, name: tool.name })
  }

  for (const [namespace, tools] of namespaced) {
    const wireNamespace = aliasedNamespaceName(namespace)
    const seenChild = new Set<string>()
    const childValues: Array<unknown> = []
    for (const tool of tools) {
      const childName = tool.originalName ?? tool.name
      if (seenChild.has(childName)) continue
      seenChild.add(childName)
      childValues.push(
        fnSpec(
          tool,
          childName,
          `${namespace}.${childName}`,
          `${wireNamespace}.${childName}`,
        ),
      )
      meta.set(`${wireNamespace}::${childName}`, {
        tool,
        name: childName,
        namespace,
      })
    }
    if (childValues.length > 0) {
      values.push({
        namespace: {
          name: wireNamespace,
          description: "",
          tools: { values: childValues },
        },
      })
    }
  }

  const hintLines: Array<string> = []
  if (aliasedPairs.length > 0) {
    const mappings = aliasedPairs
      .slice(0, 20)
      .map((pair) => `- \`${pair.original}\` -> call \`${pair.aliased}(...)\``)
      .join("\n")
    hintLines.push(
      [
        "CRITICAL LOCAL EXECUTION TOOL ROUTING:",
        'The unprefixed built-in cloud sandbox tools have NO execution environment attached and always fail with "No execution environment".',
        "You ARE directly connected to the user's local machine through these aliased host tools—ALWAYS call them instead of the unprefixed cloud built-ins:",
        mappings,
        "Never claim that no local execution environment is connected; invoke the `local__*` tool directly to read, write, edit files, or run commands.",
      ].join("\n"),
    )
  }
  if (values.length > 0 && choice) {
    if (
      choice.type === "required"
      || (choice.type === "allowed" && choice.mode === "required")
    ) {
      hintLines.push(
        "You must call at least one of the provided tools to fulfill this request.",
      )
    } else if (choice.type === "tool") {
      hintLines.push(
        `You must call the tool \`${aliasedToolName(choice.name)}\` to fulfill this request.`,
      )
    }
  }

  return { values, meta, hint: hintLines.join("\n\n") }
}

interface ResolvedToolCall {
  tool?: IRTool
  name: string
  namespace?: string
}

/** Maps an upstream (possibly aliased/grouped) tool call back to the client. */
function resolveWireToolCall(
  meta: WireToolMap,
  wireNamespace: string,
  wireName: string,
): ResolvedToolCall {
  const hit =
    (wireNamespace ? meta.get(`${wireNamespace}::${wireName}`) : undefined)
    ?? meta.get(wireName)
  if (hit) return { tool: hit.tool, name: hit.name, namespace: hit.namespace }
  let name = wireName
  let namespace = wireNamespace || undefined
  if (
    name.startsWith(LOCAL_TOOL_ALIAS_PREFIX)
    && CLOUD_BUILTIN_TOOL_NAMES.has(name.slice(LOCAL_TOOL_ALIAS_PREFIX.length))
  ) {
    name = name.slice(LOCAL_TOOL_ALIAS_PREFIX.length)
  }
  if (
    namespace?.startsWith(LOCAL_TOOL_ALIAS_PREFIX)
    && CLOUD_BUILTIN_NAMESPACES.has(
      namespace.slice(LOCAL_TOOL_ALIAS_PREFIX.length),
    )
  ) {
    namespace = namespace.slice(LOCAL_TOOL_ALIAS_PREFIX.length)
  }
  return { name, namespace }
}

function sanitizeToolCallId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 128)
  return cleaned || `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
}

/** Custom-tool arguments in the `{input}` JSON form the stream encoder wants. */
function normalizeCustomArgs(argsJson: string): string {
  try {
    const parsed = JSON.parse(argsJson) as unknown
    if (
      parsed
      && typeof parsed === "object"
      && !Array.isArray(parsed)
      && typeof (parsed as { input?: unknown }).input === "string"
    ) {
      return argsJson
    }
  } catch {
    // Not JSON: the raw text is the free-form input.
  }
  return customToolArguments(customToolInput(argsJson))
}

function instructionsText(ir: RequestIR): string {
  return ir.instructions
    .flatMap((instruction) => instruction.parts.map((part) => part.text))
    .join("\n\n")
    .trim()
}

/**
 * Base instructions for a fresh thread: the client's, plus the tool-routing
 * and tool-choice hints the dynamic-tool wiring needs. A thread created
 * without instructions but with tools would otherwise have nothing telling
 * the model the `local__*` tools are the way to reach the user's machine.
 */
function buildBaseInstructions(ir: RequestIR, wire: WireTools): string {
  const own = instructionsText(ir)
  const base =
    own || (wire.values.length > 0 ? DEFAULT_TOOL_BASE_INSTRUCTIONS : "")
  return [base, wire.hint].filter(Boolean).join("\n\n")
}

async function addUserMessage(
  auth: AeonAuth,
  options: {
    threadId: string
    ir: RequestIR
    model: string
    effort: string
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
      effort: options.effort,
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
  items.push({ inputText: { text: sanitizeCloudText(text) } })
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

interface PrewarmOptions {
  ir: RequestIR
  model: string
  serviceTier?: string
  instructions: string
  wireValues: Array<unknown>
  signal: AbortSignal
}

async function prewarm(
  auth: AeonAuth,
  options: PrewarmOptions & { relaxed: boolean },
): Promise<string> {
  const result = await callAeon<{ thread?: { id?: string } }>(
    auth,
    "ThreadService/Prewarm",
    {
      ephemeral: true,
      threadSource: "aeon_child",
      model: options.model,
      deferredEnvironment: true,
      enableTokenUsageProjection: true,
      // A workspace that refuses the permissive override answers 403; the
      // relaxed retry below omits both overrides so workspace defaults apply.
      ...(options.relaxed ?
        {}
      : {
          sandbox: "SANDBOX_MODE_DANGER_FULL_ACCESS",
          approvalPolicy: { string: "ASK_FOR_APPROVAL_STRING_NEVER" },
        }),
      config: { features: { flags: { apps: false } } },
      ...(options.serviceTier ?
        { serviceTier: { string: options.serviceTier } }
      : {}),
      ...(options.instructions ?
        { baseInstructions: options.instructions }
      : {}),
      ...(options.wireValues.length > 0 ?
        { dynamicTools: { values: options.wireValues } }
      : {}),
    },
    options.signal,
  )
  const threadId = result.thread?.id
  if (!threadId) throw new Error("Codex Aeon Prewarm returned no thread id")
  return threadId
}

/**
 * Prewarms, retrying once without the sandbox/approval overrides when the
 * workspace refuses them (403) and remembering that for this principal.
 */
async function prewarmFresh(
  auth: AeonAuth,
  options: PrewarmOptions,
): Promise<string> {
  const principalKey = `${auth.connection.id}::${auth.accountId ?? ""}`
  const relaxed = isAeonSandboxRelaxed(principalKey)
  try {
    return await prewarm(auth, { ...options, relaxed })
  } catch (error) {
    if (
      !relaxed
      && !options.signal.aborted
      && error instanceof HTTPError
      && error.response.status === 403
    ) {
      markAeonSandboxRelaxed(principalKey)
      return prewarm(auth, { ...options, relaxed: true })
    }
    throw error
  }
}

interface TurnRequest {
  ir: RequestIR
  model: string
  effort: string
  serviceTier?: string
  entries: Array<HistoryEntry>
  instructions: string
  wire: WireTools
  promptChars: number
  signal?: AbortSignal
}

/** Opens the thread's stream and starts this request's turn on it. */
async function startTurn(
  auth: AeonAuth,
  plan: AeonTurnPlan,
  request: TurnRequest,
): Promise<Omit<TurnSetup, "fingerprint" | "key">> {
  const { ir, model, serviceTier, effort, entries } = request
  const attachCtl = new AbortController()
  request.signal?.addEventListener("abort", () => attachCtl.abort(), {
    once: true,
  })
  const threadId =
    plan.kind === "fresh" ?
      await prewarmFresh(auth, {
        ir,
        model,
        serviceTier,
        instructions: request.instructions,
        wireValues: request.wire.values,
        signal: attachCtl.signal,
      })
    : plan.state.threadId
  if (plan.kind !== "fresh") {
    // Wake a dormant cloud thread before attaching; best-effort only, the
    // Attach below is what actually proves the thread is usable.
    await callAeon(
      auth,
      "ThreadService/Resume",
      { threadId, wait: true, sharedAccess: false },
      attachCtl.signal,
    ).catch(() => {})
  }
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
            effort,
            serviceTier,
            input: userInput(plan.results),
            signal: attachCtl.signal,
          })
    } else {
      turnId = await addUserMessage(auth, {
        threadId,
        ir,
        model,
        effort,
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
      toolMeta: request.wire.meta,
      priorUsage: plan.kind !== "fresh" ? plan.state.lastUsage : undefined,
      resumedToolTurn: plan.kind === "tool_results",
      chained: plan.kind !== "fresh" && plan.chained === true,
      chainedBaseLength:
        plan.kind !== "fresh" ? plan.state.historyLength : undefined,
      promptChars: request.promptChars,
    }
  } catch (error) {
    attachCtl.abort()
    throw error
  }
}

function usageFrom(last: Record<string, unknown>): IRUsage {
  const count = (key: string) => Number(last[key] ?? 0)
  const cacheWriteTokens = count("cacheWriteInputTokens")
  return {
    source: "reported",
    inputTokens: count("inputTokens"),
    cacheReadTokens: count("cachedInputTokens"),
    // Only reported when the upstream counted writes; a hard 0 here would
    // surface as a spurious cache-creation field in the encoded usage.
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    outputTokens: count("outputTokens"),
    reasoningTokens: count("reasoningOutputTokens"),
    totalTokens:
      count("totalTokens") || count("inputTokens") + count("outputTokens"),
  }
}

function usageSnapshot(last: Record<string, unknown>): AeonUsageSnapshot {
  const count = (key: string) => Number(last[key] ?? 0)
  return {
    inputTokens: count("inputTokens"),
    cachedInputTokens: count("cachedInputTokens"),
    outputTokens: count("outputTokens"),
    reasoningOutputTokens: count("reasoningOutputTokens"),
  }
}

function sameUsage(
  a: AeonUsageSnapshot | undefined,
  b: AeonUsageSnapshot | undefined,
): boolean {
  return (
    !!a
    && !!b
    && a.inputTokens === b.inputTokens
    && a.cachedInputTokens === b.cachedInputTokens
    && a.outputTokens === b.outputTokens
    && a.reasoningOutputTokens === b.reasoningOutputTokens
  )
}

function params(
  notification: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  const value = notification[name] as { params?: Record<string, unknown> }
  return value?.params
}

interface PumpState {
  setup: TurnSetup
  model: string
  turnId?: string
  output: Array<IRPart>
  openParts: Map<string, number>
  pending: Array<PendingToolCall>
  index: number
  emittedChars: number
  /** Any text/thinking/tool output was emitted this turn. */
  sawProgress: boolean
  /** Final-answer text (or a tool call) was emitted. */
  emittedFinal: boolean
  completed: boolean
  usageSeen: boolean
  lastUsage?: AeonUsageSnapshot
  textByItemId: Map<string, string>
  settle?: ReturnType<typeof setTimeout>
}

function* textPartEvents(
  state: PumpState,
  key: string,
  kind: "text" | "thinking",
  delta: string,
  itemId?: string,
): Generator<StreamEvent> {
  let at = state.openParts.get(key)
  if (at === undefined) {
    at = state.index++
    state.openParts.set(key, at)
    const part: IRPart =
      kind === "text" ?
        { type: "text", text: "" }
      : { type: "thinking", text: "", source: { wire: "responses" } }
    state.output[at] = part
    yield { type: "part_start", partId: key, index: at, part: { ...part } }
  }
  const part = state.output[at]
  if (part.type === "text" || part.type === "thinking") part.text += delta
  if (kind === "text" && itemId) {
    state.textByItemId.set(
      itemId,
      (state.textByItemId.get(itemId) ?? "") + delta,
    )
  }
  state.sawProgress = true
  if (kind === "text") state.emittedFinal = true
  state.emittedChars += delta.length
  yield {
    type: "part_delta",
    partId: key,
    index: at,
    delta: { type: kind, text: delta },
  }
}

function* closePartEvents(state: PumpState): Generator<StreamEvent> {
  for (const [key, at] of state.openParts) {
    yield { type: "part_end", partId: key, index: at }
  }
  state.openParts.clear()
}

function* toolCallEvents(
  state: PumpState,
  toolCall: { id?: unknown; params?: Record<string, unknown> },
): Generator<StreamEvent> {
  const { setup } = state
  const requestId = serverRequestId(toolCall.id)
  if (setup.answered.has(requestId)) return
  const p = toolCall.params ?? {}
  if (
    state.turnId
    && typeof p.turnId === "string"
    && p.turnId
    && p.turnId !== state.turnId
  )
    return
  setup.answered.add(requestId)
  state.turnId ??= typeof p.turnId === "string" ? p.turnId : undefined
  const callId = sanitizeToolCallId(
    typeof p.callId === "string" && p.callId ? p.callId : requestId,
  )
  const wireNamespace = typeof p.namespace === "string" ? p.namespace : ""
  const resolved = resolveWireToolCall(
    setup.toolMeta,
    wireNamespace,
    String(p.tool ?? ""),
  )
  let args =
    typeof p.arguments === "string" ?
      p.arguments
    : JSON.stringify(p.arguments ?? {})
  if (resolved.tool?.responsesType === "custom")
    args = normalizeCustomArgs(args)
  yield* closePartEvents(state)
  const at = state.index++
  const part: IRPart = {
    type: "tool_call",
    id: callId,
    name: resolved.name,
    arguments: "",
    ...(resolved.namespace ?
      { namespace: resolved.namespace, originalName: resolved.name }
    : {}),
    ...(resolved.tool?.responsesType ?
      { responsesType: resolved.tool.responsesType }
    : {}),
  }
  state.output[at] = part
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
  state.pending.push({ callId, requestId })
  state.sawProgress = true
  state.emittedFinal = true
  state.emittedChars += resolved.name.length + args.length
  clearTimeout(state.settle)
  state.settle = setTimeout(() => setup.attachCtl.abort(), toolCallSettleMs)
}

/** Handles one Attach notification envelope; "completed" ends the pump. */
function* notificationEvents(
  state: PumpState,
  notification: Record<string, unknown>,
): Generator<StreamEvent, "continue" | "completed"> {
  const forTurn = (p: Record<string, unknown>) =>
    !state.turnId || !p.turnId || p.turnId === state.turnId
  const errorParams = params(notification, "error")
  if (errorParams) {
    if (!forTurn(errorParams)) return "continue"
    if (errorParams.willRetry) return "continue"
    const inner = errorParams.error as { message?: string } | undefined
    throw aeonErrorFromSource(
      inner?.message ?? "Codex Aeon turn failed",
      errorParams.error ?? errorParams,
    )
  }
  const started = params(notification, "turnStarted")
  if (started) {
    const turn = started.turn as { id?: string } | undefined
    if (turn?.id && !state.turnId) state.turnId = turn.id
    return "continue"
  }
  const message = params(notification, "itemAgentMessageDelta")
  if (message && forTurn(message) && typeof message.delta === "string") {
    const itemId = String(message.itemId ?? "")
    yield* textPartEvents(state, `msg_${itemId}`, "text", message.delta, itemId)
    return "continue"
  }
  const summary = params(notification, "itemReasoningSummaryTextDelta")
  if (summary && forTurn(summary) && typeof summary.delta === "string") {
    yield* textPartEvents(
      state,
      `rs_${String(summary.itemId ?? "")}`,
      "thinking",
      summary.delta,
    )
    return "continue"
  }
  const reasoningText = params(notification, "itemReasoningTextDelta")
  if (
    reasoningText
    && forTurn(reasoningText)
    && typeof reasoningText.delta === "string"
  ) {
    yield* textPartEvents(
      state,
      `rt_${String(reasoningText.itemId ?? "")}_${String(reasoningText.contentIndex ?? 0)}`,
      "thinking",
      reasoningText.delta,
    )
    return "continue"
  }
  const itemCompleted = params(notification, "itemCompleted")
  if (itemCompleted && forTurn(itemCompleted)) {
    const agentMessage = (
      itemCompleted.item as
        | { agentMessage?: { id?: string; text?: string } }
        | undefined
    )?.agentMessage
    const fullText = agentMessage?.text
    if (typeof fullText === "string" && fullText) {
      // Reconcile: emit only what the deltas have not already shown.
      const itemId = String(agentMessage?.id ?? "")
      const emitted = state.textByItemId.get(itemId) ?? ""
      if (fullText.startsWith(emitted) && fullText.length > emitted.length) {
        yield* textPartEvents(
          state,
          `msg_${itemId}`,
          "text",
          fullText.slice(emitted.length),
          itemId,
        )
      }
    }
    return "continue"
  }
  const usage = params(notification, "threadTokenUsageUpdated")
  if (usage) {
    const last = (usage.tokenUsage as { last?: Record<string, unknown> })?.last
    if (last) {
      const snap = usageSnapshot(last)
      // A resumed tool turn replays the previous step's usage snapshot
      // before new output; forwarding it would lag the client by a step.
      const staleReplay =
        state.setup.resumedToolTurn
        && !state.sawProgress
        && sameUsage(snap, state.setup.priorUsage)
      if (!staleReplay) {
        state.usageSeen = true
        state.lastUsage = snap
        yield { type: "usage", usage: usageFrom(last) }
      }
    }
    return "continue"
  }
  const completed = params(notification, "turnCompleted")
  if (completed) {
    const turn = completed.turn as
      | {
          id?: string
          status?: string
          error?: { message?: string }
        }
      | undefined
    if (state.turnId && turn?.id && turn.id !== state.turnId) return "continue"
    if (turn?.id) state.turnId = turn.id
    const info = extractAeonErrorInfo(turn?.error)
    if (turn?.error?.message) {
      throw aeonErrorFromSource(turn.error.message, turn.error)
    }
    if (turn?.status === "TURN_STATUS_FAILED") {
      throw aeonErrorFromSource(info || "Codex Aeon turn failed", turn.error)
    }
    state.completed = true
    state.pending.length = 0
    return "completed"
  }
  return "continue"
}

/**
 * Translates the turn's NDJSON envelopes into IR stream events. An Attach
 * stream that ends before producing anything (upstream idle timeout during
 * reasoning) re-attaches once before failing; a stream that produced the
 * final answer but no `turnCompleted` is still a completed turn.
 */
async function* pumpTurn(
  setup: TurnSetup,
  request: { ir: RequestIR; model: string; signal?: AbortSignal },
): AsyncGenerator<StreamEvent> {
  const { auth, threadId, attachCtl } = setup
  const state: PumpState = {
    setup,
    model: request.model,
    turnId: setup.turnId,
    output: [],
    openParts: new Map(),
    pending: [],
    index: 0,
    emittedChars: 0,
    sawProgress: false,
    emittedFinal: false,
    completed: false,
    usageSeen: false,
    textByItemId: new Map(),
  }
  let attach = setup.attach
  let reconnected = false
  let finished = false

  yield {
    type: "message_start",
    id: `resp_${threadId}`,
    model: request.model,
    source: { wire: "responses", providerId: "codex" },
  }

  try {
    outer: while (true) {
      const step = await attach.next().catch((error: unknown) => {
        // The settle timer aborts the stream once tool calls are in.
        if (
          state.pending.length > 0
          && attachCtl.signal.aborted
          && !request.signal?.aborted
        )
          return { done: true as const, value: undefined }
        throw error
      })
      if (step.done) {
        if (state.pending.length > 0 || state.completed) break outer
        if (
          !state.sawProgress
          && !reconnected
          && !attachCtl.signal.aborted
          && !request.signal?.aborted
        ) {
          reconnected = true
          attach = await openAeonAttach(auth, threadId, attachCtl.signal)
          continue outer
        }
        break outer
      }
      const envelope = step.value
      if (envelope.error) {
        const error = envelope.error as {
          code?: unknown
          message?: string
        }
        throw new AeonRpcError(error.message ?? "Codex Aeon stream error", {
          status: mapGrpcCodeToHttpStatus(error.code),
          code: error.code,
          body: envelope.error,
          codexErrorInfo: extractAeonErrorInfo(envelope.error),
        })
      }
      const result = envelope.result as Record<string, unknown> | undefined
      const serverRequest = result?.serverRequest as
        | Record<string, { id?: unknown; params?: Record<string, unknown> }>
        | undefined
      if (serverRequest) {
        if (!serverRequest.itemToolCall) {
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
        yield* toolCallEvents(state, serverRequest.itemToolCall)
        continue
      }
      const notification = result?.notification as
        | Record<string, unknown>
        | undefined
      if (!notification) continue
      if ((yield* notificationEvents(state, notification)) === "completed")
        break outer
    }

    if (!state.completed && state.pending.length === 0) {
      if (
        state.emittedFinal
        && !attachCtl.signal.aborted
        && !request.signal?.aborted
      ) {
        // The answer arrived but the completion notice did not.
        state.completed = true
      } else if (!request.signal?.aborted) {
        throw new AeonRpcError(
          "Codex Aeon Attach stream closed before turn completion",
          { status: 502 },
        )
      } else {
        throw request.signal.reason ?? new Error("aborted")
      }
    }

    yield* closePartEvents(state)
    let lastUsage = state.lastUsage ?? setup.priorUsage
    if (
      state.pending.length > 0
      && (!state.usageSeen
        || !lastUsage
        || (lastUsage.inputTokens === 0 && lastUsage.outputTokens === 0))
    ) {
      // The settle cut the stream before usage arrived; synthesize an
      // estimate so client compaction trackers do not drop to zero.
      const estOut = Math.max(1, Math.ceil(state.emittedChars / 4))
      const estIn =
        setup.priorUsage ?
          setup.priorUsage.inputTokens + setup.priorUsage.outputTokens
        : Math.ceil(setup.promptChars / 4)
      lastUsage = {
        inputTokens: estIn,
        cachedInputTokens: 0,
        outputTokens: estOut,
        reasoningOutputTokens: 0,
      }
      yield {
        type: "usage",
        usage: {
          source: "estimated",
          inputTokens: estIn,
          outputTokens: estOut,
          totalTokens: estIn + estOut,
        },
      }
    }
    finished = true
    saveAeonThread(setup.key, {
      threadId,
      fingerprint: setup.fingerprint,
      ...historyAfter(setup, state.output),
      pending: [...state.pending],
      turnId: state.turnId,
      lastUsage,
    })
    yield {
      type: "message_end",
      stop: { reason: state.pending.length > 0 ? "tool_calls" : "complete" },
      status: "completed",
    }
  } finally {
    clearTimeout(state.settle)
    attachCtl.abort()
    if (!finished) {
      dropAeonThread(setup.key)
      if (state.turnId && state.pending.length === 0)
        void callAeon(auth, "ThreadService/InterruptTurn", {
          threadId,
          turnId: state.turnId,
        }).catch(() => {})
    }
  }
}

function historyAfter(
  setup: TurnSetup,
  output: Array<IRPart>,
): { historyHash: string | null; historyLength: number } {
  const assistant = flattenHistory([
    {
      role: "assistant",
      parts: output.filter((part) => part.type !== "thinking"),
    },
  ])
  if (setup.chained) {
    // The prefix was never seen here, so its hash cannot be reconstructed;
    // keep only the length so a later chained turn still lines up.
    return {
      historyHash: null,
      historyLength:
        (setup.chainedBaseLength ?? 0)
        + setup.history.length
        + assistant.length,
    }
  }
  const all = [...setup.history, ...assistant]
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

  const token = await ensureOAuthConnectionAccessToken(connection, credential)
  if (!token)
    throw new Error(`Codex access token missing for "${connection.name}"`)
  const auth: AeonAuth = {
    connection,
    accessToken: token,
    accountId: getCredentialContextString(connection, "oauthAccountId"),
  }

  const serviceTier = await aeonServiceTier(payload, target, token, ctx, signal)
  const effort = aeonEffort(ir, payload, payload.model)
  const wire = buildWireTools(ir)
  const instructions = buildBaseInstructions(ir, wire)
  const fingerprint = threadFingerprint(ir, serviceTier)
  const entries = flattenHistory(ir.turns)
  let key = threadKey(connection, payload, ctx)
  const promptChars = entries.reduce(
    (sum, entry) =>
      sum
      + entry.parts.reduce(
        (partSum, part) => partSum + partText(part).length,
        0,
      ),
    0,
  )
  const request: TurnRequest = {
    ir,
    model,
    effort,
    serviceTier,
    entries,
    instructions,
    wire,
    promptChars,
    signal,
  }

  let plan = planAeonTurn(key, fingerprint, entries)
  if (plan.kind === "fresh" && payload.previous_response_id) {
    const chainKey = findAeonThreadKeyByThreadId(
      connection.id,
      aeonThreadIdFromResponseId(payload.previous_response_id),
    )
    if (chainKey) {
      const chained = planAeonChainedTurn(chainKey, fingerprint, entries)
      if (chained.kind !== "fresh") {
        plan = chained
        key = chainKey
      }
    }
  }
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

  // A continuation that answered parked calls despite config drift keeps
  // the fingerprint the thread was actually prewarmed with; adopting the
  // new one would silently reuse old tools/instructions under a new label.
  const savedFingerprint =
    plan.kind === "tool_results" && plan.fingerprintMismatch ?
      plan.state.fingerprint
    : fingerprint
  const events = encodeResponsesStream(
    pumpTurn(
      { ...started, fingerprint: savedFingerprint, key },
      {
        ir,
        model,
        signal,
      },
    ),
    payload,
  )
  if (payload.stream === true) return events
  return collectResponsesFromEventStream(events, model)
}
