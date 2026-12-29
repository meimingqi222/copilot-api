import { randomBytes } from "node:crypto"

import { asNumber, asRecord } from "~/lib/json-shape"

import { KIRO_USER_RATE } from "./constants"
import { kiroErrorResponse, kiroFailedBefore, kiroUserRate } from "./errors"
import { sealKiroReasoning } from "./request"

export interface KiroUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reported: boolean
  credits?: number
  searches?: number
}

export type KiroStreamEvent =
  | { kind: "text"; text: string }
  | { kind: "think"; text: string }
  | { kind: "sig"; text: string }
  | { kind: "redacted"; text: string }
  | { kind: "toolStart"; id: string; name: string }
  | { kind: "toolArgs"; text: string }
  | {
      kind: "serverTool"
      id: string
      name: string
      input: Record<string, unknown>
    }
  | { kind: "searched"; id: string; content: unknown }
  | { kind: "stop"; reason: string; usage: KiroUsage }
  | { kind: "error"; text: string; status?: number }

export interface KiroRawEvent {
  kind?: string
  m?: Record<string, unknown>
  failed?: string
}

export interface KiroSseFrame {
  event: string
  data: string
}

interface AwsFrame {
  headers: Record<string, string>
  payload: Uint8Array
}

/** Read an AWS event stream: length, headers, payload, checksum. */
async function* kiroFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<AwsFrame> {
  let buffer = new Uint8Array(0)
  const reader = body.getReader()
  try {
    for (;;) {
      while (buffer.length >= 12) {
        const view = new DataView(
          buffer.buffer,
          buffer.byteOffset,
          buffer.byteLength,
        )
        const total = view.getUint32(0)
        const headerLength = view.getUint32(4)
        if (total < 16 || total > 16 << 20 || headerLength > total - 16) {
          throw new Error("a malformed event stream")
        }
        if (buffer.length < total) break
        const rest = buffer.subarray(12, total)
        yield {
          headers: kiroFrameHeaders(rest.subarray(0, headerLength)),
          payload: rest.subarray(headerLength, rest.length - 4),
        }
        buffer = buffer.slice(total)
      }
      const { value, done } = await reader.read()
      if (done) {
        if (buffer.length) throw new Error("unexpected EOF")
        return
      }
      if (!value) continue
      const next = new Uint8Array(buffer.length + value.length)
      next.set(buffer)
      next.set(value, buffer.length)
      buffer = next
    }
  } finally {
    reader.releaseLock?.()
  }
}

function kiroFrameHeaders(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {}
  const decoder = new TextDecoder()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let index = 0
  while (index < bytes.length) {
    const nameLength = bytes[index]!
    if (bytes.length < index + 2 + nameLength) break
    const name = decoder.decode(
      bytes.subarray(index + 1, index + 1 + nameLength),
    )
    const type = bytes[index + 1 + nameLength]!
    index += 2 + nameLength
    const sizes: Record<number, number> = {
      0: 0,
      1: 0,
      2: 1,
      3: 2,
      4: 4,
      5: 8,
      8: 8,
      9: 16,
    }
    if (type === 6 || type === 7) {
      if (bytes.length < index + 2) break
      const length = view.getUint16(index)
      if (bytes.length < index + 2 + length) break
      if (type === 7) {
        out[name] = decoder.decode(
          bytes.subarray(index + 2, index + 2 + length),
        )
      }
      index += 2 + length
      continue
    }
    const size = sizes[type]
    if (size === undefined || bytes.length < index + size) break
    index += size
  }
  return out
}

function kiroException(kind: string | undefined, payload: Uint8Array): string {
  const decoded = new TextDecoder().decode(payload)
  const parsed = asRecord(JSON.parse(decoded)) ?? {}
  let message =
    (typeof parsed.message === "string" && parsed.message)
    || (typeof parsed.Message === "string" && parsed.Message)
    || decoded.trim()
  if (parsed.reason) message += ` (${parsed.reason})`
  if (parsed.reason === KIRO_USER_RATE) return kiroUserRate(message)
  if (String(kind).toLowerCase().includes("throttl")) {
    return `rate limited: ${message}`
  }
  return kind ? `${kind}: ${message}` : message
}

function safeException(kind: string | undefined, payload: Uint8Array): string {
  try {
    return kiroException(kind, payload)
  } catch {
    return new TextDecoder().decode(payload).trim() || "Kiro stream error"
  }
}

const STREAM_ERRORS = [
  "error",
  "throttlingError",
  "validationError",
  "serviceUnavailableError",
  "internalServerException",
]

export async function* kiroGarMessages(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<KiroRawEvent> {
  const decoder = new TextDecoder()
  for await (const frame of kiroFrames(body)) {
    const type = frame.headers[":message-type"]
    if (type === "exception" || type === "error") {
      yield {
        failed: safeException(
          frame.headers[":exception-type"] || frame.headers[":error-code"],
          frame.payload,
        ),
      }
      return
    }
    let message: Record<string, unknown>
    try {
      message = asRecord(JSON.parse(decoder.decode(frame.payload))) ?? {}
    } catch {
      continue
    }
    const kind = frame.headers[":event-type"]
    if (kind && STREAM_ERRORS.includes(kind)) {
      yield { failed: safeException(kind, frame.payload) }
      return
    }
    yield { kind, m: message }
  }
}

// ---- ThinkParser: split a reply that opens with <thinking>…</thinking> ----

const OPEN = "<thinking>"
const CLOSE = "</thinking>"

function partialSuffix(value: string, tag: string): number {
  for (let n = Math.min(tag.length - 1, value.length); n > 0; n--) {
    if (value.endsWith(tag.slice(0, n))) return n
  }
  return 0
}

export class KiroThinkParser {
  private state = 0
  private buffer = ""
  private said = false

  feed(chunk: string): Array<{ kind: "think" | "text"; text: string }> {
    this.buffer += chunk
    const out: Array<{ kind: "think" | "text"; text: string }> = []
    for (;;) {
      if (this.state === 0) {
        const trimmed = this.buffer.replace(/^[ \t\r\n]+/, "")
        if (trimmed.startsWith(OPEN)) {
          this.buffer = trimmed.slice(OPEN.length)
          this.state = 1
          continue
        }
        if (trimmed.length < OPEN.length && OPEN.startsWith(trimmed)) {
          return out
        }
        this.state = 2
        continue
      }
      if (this.state === 1) {
        if (!this.said) {
          this.buffer = this.buffer.replace(/^[\r\n]+/, "")
          if (!this.buffer) return out
        }
        const closeIndex = this.buffer.indexOf(CLOSE)
        if (closeIndex >= 0) {
          if (closeIndex > 0) {
            out.push({ kind: "think", text: this.buffer.slice(0, closeIndex) })
            this.said = true
          }
          this.buffer = this.buffer
            .slice(closeIndex + CLOSE.length)
            .replace(/^[\r\n]+/, "")
          this.state = 2
          continue
        }
        const keep = this.buffer.length - partialSuffix(this.buffer, CLOSE)
        if (keep > 0) {
          out.push({ kind: "think", text: this.buffer.slice(0, keep) })
          this.buffer = this.buffer.slice(keep)
          this.said = true
        }
        return out
      }
      if (this.buffer) out.push({ kind: "text", text: this.buffer })
      this.buffer = ""
      return out
    }
  }

  end(): Array<{ kind: "think" | "text"; text: string }> {
    if (!this.buffer) return []
    const event = {
      kind: this.state === 1 ? ("think" as const) : ("text" as const),
      text: this.buffer,
    }
    this.buffer = ""
    if (this.state === 0) this.state = 2
    return [event]
  }
}

// ---- CreateResponse SSE ----

const CR_STOPS: Record<string, string> = {
  max_output_tokens: "MAX_TOKENS",
  content_filter: "CONTENT_FILTERED",
  compaction_required_for_model_handoff:
    "COMPACTION_REQUIRED_FOR_MODEL_HANDOFF",
}
const CR_TYPES = new Set([
  "invalid_request",
  "not_found",
  "too_many_requests",
  "insufficient_quota",
  "server_error",
  "model_error",
])
const CR_LINE = 4 << 20

function kiroCrFailed(error: Record<string, unknown> | undefined): string {
  let type = typeof error?.type === "string" ? error.type : undefined
  let code = typeof error?.code === "string" ? error.code : undefined
  if (!type && code && CR_TYPES.has(code)) {
    type = code
    code = undefined
  }
  const lowered = String(type ?? "").toLowerCase()
  const throttled =
    lowered === "too_many_requests" || code === "rate_limit_exceeded"
  const reason = kiroCrReasonForStream(
    code === "context_length_exceeded" ? 413 : 0,
    code,
  )
  let message =
    (typeof error?.message === "string" && error.message)
    || `CreateResponse stream failed (${type ?? code ?? "unknown"})`
  if (reason) message += ` (${reason})`
  if (reason === KIRO_USER_RATE) return kiroUserRate(message)
  if (throttled) return `rate limited: ${message}`
  return type ? `${type}: ${message}` : message
}

function kiroCrReasonForStream(
  status: number,
  code: string | undefined,
): string | undefined {
  if (status === 413) return "CONTENT_LENGTH_EXCEEDS_THRESHOLD"
  if (!code) return undefined
  const reasons: Record<string, string> = {
    context_length_exceeded: "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
    model_not_found: "INVALID_MODEL_ID",
    invalid_function_parameters: "TOOL_SCHEMA_INVALID",
    invalid_json: "REQUEST_BODY_INVALID_JSON",
    "kiro:model_requires_user_opt_in": "MODEL_REQUIRES_USER_OPT_IN",
    server_is_overloaded: "MODEL_TEMPORARILY_UNAVAILABLE",
    rate_limit_exceeded: "USER_REQUEST_RATE_EXCEEDED",
  }
  return (
    reasons[code]
    ?? (code.startsWith("kiro:") ? code.slice(5).toUpperCase() : code)
  )
}

interface KiroCrState {
  open: Set<string>
  argued: Set<string>
  call?: string
  refused: boolean
}

function kiroCrReasoningDone(
  item: Record<string, unknown>,
): Array<KiroRawEvent> {
  const events: Array<KiroRawEvent> = []
  let env: Record<string, unknown> | undefined
  try {
    env = asRecord(JSON.parse(String(item.encrypted_content ?? "")))
  } catch {
    env = undefined
  }
  const signature = asRecord(env?.reasoningText)?.signature
  if (typeof signature === "string" && signature) {
    events.push({
      kind: "reasoningContentEvent",
      m: { signature, encrypted: env },
    })
  }
  if (typeof env?.redactedContent === "string" && env.redactedContent) {
    events.push({
      kind: "reasoningContentEvent",
      m: { redactedContent: env.redactedContent },
    })
  }
  return events
}

function kiroCrFunctionAdded(
  item: Record<string, unknown>,
  state: KiroCrState,
): Array<KiroRawEvent> {
  const call = String(item.call_id ?? item.id ?? "")
  state.call = call
  state.open.add(call)
  return [
    {
      kind: "toolUseEvent",
      m: {
        toolUseId: call,
        name: item.name,
        input: item.arguments ?? "",
      },
    },
  ]
}

function kiroCrFunctionDone(
  item: Record<string, unknown>,
  state: KiroCrState,
): Array<KiroRawEvent> {
  const id = String(item.call_id ?? item.id ?? "")
  if (!state.open.has(id)) return []
  state.open.delete(id)
  if (state.argued.delete(id)) return []
  return [
    {
      kind: "toolUseEvent",
      m: { toolUseId: id, input: item.arguments ?? "" },
    },
  ]
}

function kiroCrCompleted(
  parsed: Record<string, unknown>,
  type: string,
): Array<KiroRawEvent> {
  const events: Array<KiroRawEvent> = []
  const response = asRecord(parsed.response) ?? {}
  const incomplete =
    type === "response.incomplete" || response.status === "incomplete"
  const incompleteDetails = asRecord(response.incomplete_details)
  const stopReason =
    (incomplete && CR_STOPS[String(incompleteDetails?.reason ?? "")])
    || "END_TURN"
  events.push({ kind: "metadataEvent", m: { stopReason } })
  const usage = asRecord(response.usage)
  const pct = usage?.["kiro:context_usage_percentage"]
  if (typeof pct === "number" && Number.isFinite(pct)) {
    events.push({
      kind: "contextUsageEvent",
      m: { contextUsagePercentage: pct },
    })
  }
  const credits = asRecord(usage?.["kiro:credits"])
  if (typeof credits?.value === "number" && Number.isFinite(credits.value)) {
    events.push({
      kind: "meteringEvent",
      m: {
        usage: credits.value,
        ...(credits.unit !== undefined ? { unit: credits.unit } : {}),
      },
    })
  }
  return events
}

function kiroCrLine(line: string, state: KiroCrState): Array<KiroRawEvent> {
  if (!line.startsWith("data:")) return []
  const data = line.slice(5).trim()
  if (!data || data === "[DONE]") return []
  let parsed: Record<string, unknown>
  try {
    parsed = asRecord(JSON.parse(data)) ?? {}
  } catch {
    return []
  }
  const type = typeof parsed.type === "string" ? parsed.type : ""
  if (
    type === "response.output_text.delta"
    && typeof parsed.delta === "string"
  ) {
    return [{ kind: "assistantResponseEvent", m: { content: parsed.delta } }]
  }
  if (
    (type === "response.reasoning_text.delta"
      || type === "response.reasoning.delta")
    && typeof parsed.delta === "string"
  ) {
    return [{ kind: "reasoningContentEvent", m: { text: parsed.delta } }]
  }
  if (type === "response.refusal.delta" && typeof parsed.delta === "string") {
    state.refused = true
    return [{ kind: "assistantResponseEvent", m: { content: parsed.delta } }]
  }
  if (type === "response.refusal.done" && typeof parsed.refusal === "string") {
    return state.refused ?
        []
      : [{ kind: "assistantResponseEvent", m: { content: parsed.refusal } }]
  }
  if (type === "response.output_item.added") {
    const item = asRecord(parsed.item) ?? {}
    return item.type === "function_call" ? kiroCrFunctionAdded(item, state) : []
  }
  if (
    type === "response.function_call_arguments.delta"
    && typeof parsed.delta === "string"
  ) {
    if (state.call) state.argued.add(state.call)
    return [
      {
        kind: "toolUseEvent",
        m: { toolUseId: state.call, input: parsed.delta },
      },
    ]
  }
  if (type === "response.function_call_arguments.done") {
    if (state.call && state.open.has(state.call)) {
      state.open.delete(state.call)
      state.argued.delete(state.call)
      state.call = undefined
    }
    return []
  }
  if (type === "response.output_item.done") {
    const item = asRecord(parsed.item) ?? {}
    if (item.type === "reasoning") return kiroCrReasoningDone(item)
    if (item.type === "function_call") return kiroCrFunctionDone(item, state)
    return []
  }
  if (type === "response.completed" || type === "response.incomplete") {
    return kiroCrCompleted(parsed, type)
  }
  if (type === "error" || type === "response.failed") {
    const error =
      type === "error" ?
        asRecord(parsed.error)
      : asRecord(asRecord(parsed.response)?.error)
    return [{ failed: kiroCrFailed(error) }]
  }
  return []
}

export async function* kiroCrMessages(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<KiroRawEvent> {
  const state: KiroCrState = {
    open: new Set<string>(),
    argued: new Set<string>(),
    refused: false,
  }
  const decoder = new TextDecoder()
  let buffer = ""
  const reader = body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer +=
        done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = done ? "" : (lines.pop() ?? "")
      if (buffer.length > CR_LINE) {
        throw new Error("a server-sent event over 4 MiB")
      }
      for (const rawLine of lines) {
        for (const event of kiroCrLine(rawLine.replace(/\r$/, ""), state)) {
          yield event
          if (event.failed) return
        }
      }
      if (done) return
    }
  } finally {
    reader.releaseLock?.()
  }
}

// ---- events: Kiro's reply → semantic events ----

export interface KiroEventsParams {
  model: string
  budget: number
  scope: string
  prompt?: number
}

interface KiroEventsState {
  budget: number
  scope: string
  think: KiroThinkParser
  reasoningText: string
  tool: string
  tools: number
  stop: string
  usage: KiroUsage
  said: number
  failed: string
}

function kiroRawEvent(
  state: KiroEventsState,
  kind: string | undefined,
  message: Record<string, unknown>,
): Array<KiroStreamEvent> {
  const events: Array<KiroStreamEvent> = []
  if (kind === "assistantResponseEvent") {
    const text = typeof message.content === "string" ? message.content : ""
    state.said += text.length
    if (state.budget) {
      for (const item of state.think.feed(text)) events.push(item)
    } else if (text) {
      events.push({ kind: "text", text })
    }
    return events
  }
  if (kind === "reasoningContentEvent") {
    if (typeof message.text === "string" && message.text) {
      state.reasoningText += message.text
      state.said += message.text.length
      events.push({ kind: "think", text: message.text })
    }
    if (typeof message.signature === "string" && message.signature) {
      const content = asRecord(message.encrypted) ?? {
        reasoningText: {
          text: state.reasoningText,
          signature: message.signature,
        },
      }
      events.push({
        kind: "sig",
        text: sealKiroReasoning(content, state.scope),
      })
      state.reasoningText = ""
    }
    if (
      typeof message.redactedContent === "string"
      && message.redactedContent
    ) {
      events.push({
        kind: "redacted",
        text: sealKiroReasoning(
          { redactedContent: message.redactedContent },
          state.scope,
        ),
      })
    }
    return events
  }
  if (kind === "toolUseEvent") {
    if (
      typeof message.toolUseId === "string"
      && message.toolUseId
      && message.toolUseId !== state.tool
    ) {
      for (const item of state.think.end()) events.push(item)
      state.tool = message.toolUseId
      state.tools++
      events.push({
        kind: "toolStart",
        id: message.toolUseId,
        name: typeof message.name === "string" ? message.name : "",
      })
    }
    if (message.input !== undefined && message.input !== null) {
      if (typeof message.input === "string") {
        if (message.input) {
          events.push({ kind: "toolArgs", text: message.input })
        }
        state.said += message.input.length
      } else {
        const serialized = JSON.stringify(message.input)
        if (serialized !== "{}") {
          events.push({ kind: "toolArgs", text: serialized })
        }
        state.said += serialized.length
      }
    }
    return events
  }
  if (kind === "metadataEvent" || kind === "messageMetadataEvent") {
    if (typeof message.stopReason === "string" && message.stopReason) {
      state.stop = message.stopReason
    }
    const tokenUsage = asRecord(message.tokenUsage)
    if (tokenUsage) {
      state.usage.reported = true
      state.usage.input +=
        asNumber(tokenUsage.uncachedInputTokens)
        ?? asNumber(tokenUsage.inputTokens)
        ?? 0
      state.usage.output += asNumber(tokenUsage.outputTokens) ?? 0
      state.usage.cacheRead += asNumber(tokenUsage.cacheReadInputTokens) ?? 0
      state.usage.cacheWrite += asNumber(tokenUsage.cacheWriteInputTokens) ?? 0
    }
    return events
  }
  if (kind === "meteringEvent") {
    const value = message.usage
    if (
      typeof value === "number"
      && Number.isFinite(value)
      && value >= 0
      && (!message.unit || /^credit/i.test(String(message.unit)))
    ) {
      state.usage.credits = (state.usage.credits ?? 0) + value
    }
  }
  return events
}

export async function* kiroEvents(
  source: AsyncIterable<KiroRawEvent>,
  params: KiroEventsParams,
): AsyncGenerator<KiroStreamEvent> {
  const { budget, scope, prompt = 0 } = params
  const state: KiroEventsState = {
    budget,
    scope,
    think: new KiroThinkParser(),
    reasoningText: "",
    tool: "",
    tools: 0,
    stop: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reported: false,
      credits: undefined,
    },
    said: 0,
    failed: "",
  }
  try {
    for await (const event of source) {
      if (event.failed) {
        state.failed = event.failed
        break
      }
      for (const item of kiroRawEvent(state, event.kind, event.m ?? {})) {
        yield item
      }
    }
  } catch (error) {
    if ((error as { name?: string })?.name !== "AbortError") {
      state.failed = `the reply broke off: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  for (const item of state.think.end()) yield item
  if (state.failed) {
    yield { kind: "error", text: state.failed }
    return
  }
  const { usage } = state
  if (!usage.reported && prompt > 0) usage.input = prompt
  if (!usage.output) usage.output = Math.floor((state.said + 3) / 4)
  const full = /^model_context_window_exceeded$/i.test(state.stop)
  if (full && !state.said && !state.tools) {
    yield {
      kind: "error",
      text: "the reply stopped as the model's context window was full (MODEL_CONTEXT_WINDOW_EXCEEDED)",
    }
    return
  }
  let reason = "end_turn"
  if (state.tools > 0) reason = "tool_use"
  else if (full) reason = "model_context_window_exceeded"
  else if (/^max_tokens$/i.test(state.stop)) reason = "max_tokens"
  else if (/^content_filtered$/i.test(state.stop)) reason = "refusal"
  yield { kind: "stop", reason, usage }
}

export function kiroAnthropicUsage(usage: KiroUsage): Record<string, unknown> {
  return {
    ...(usage.reported ?
      {
        input_tokens: usage.input,
        output_tokens: usage.output,
        cache_read_input_tokens: usage.cacheRead,
        cache_creation_input_tokens: usage.cacheWrite,
      }
    : {
        input_tokens: usage.input,
        output_tokens: usage.output,
      }),
    ...(usage.searches ?
      { server_tool_use: { web_search_requests: usage.searches } }
    : {}),
    ...(usage.credits !== undefined ? { credit: usage.credits } : {}),
  }
}

function finishKiroContent(
  content: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  for (const block of content) {
    if (block.type === "tool_use") {
      try {
        block.input = block.input ? JSON.parse(String(block.input)) : {}
      } catch {
        block.input = {}
      }
    }
  }
  return content
}

/** Non-streaming: fold the semantic events into one Messages response. */
export async function collectKiroMessage(
  events: AsyncIterable<KiroStreamEvent>,
  model: string,
  names: Map<string, string>,
): Promise<Record<string, unknown>> {
  const id = `msg_${randomBytes(12).toString("hex")}`
  const content: Array<Record<string, unknown>> = []
  let last: Record<string, unknown> | undefined
  const add = (block: Record<string, unknown>): Record<string, unknown> => {
    content.push(block)
    return block
  }
  for await (const event of events) {
    if (event.kind === "text") {
      if (last?.type === "text") last.text = `${last.text ?? ""}${event.text}`
      else last = add({ type: "text", text: event.text })
    } else if (event.kind === "think") {
      if (last?.type === "thinking") {
        last.thinking = `${last.thinking ?? ""}${event.text}`
      } else {
        last = add({ type: "thinking", thinking: event.text, signature: "" })
      }
    } else if (event.kind === "sig") {
      if (last?.type !== "thinking") {
        last = add({ type: "thinking", thinking: "", signature: "" })
      }
      last.signature = `${last.signature ?? ""}${event.text}`
    } else if (event.kind === "redacted") {
      last = add({ type: "redacted_thinking", data: event.text })
    } else if (event.kind === "serverTool") {
      last = add({
        type: "server_tool_use",
        id: event.id,
        name: event.name,
        input: event.input,
      })
    } else if (event.kind === "searched") {
      last = add({
        type: "web_search_tool_result",
        tool_use_id: event.id,
        content: event.content,
      })
    } else if (event.kind === "toolStart") {
      last = add({
        type: "tool_use",
        id: event.id,
        name: names.get(event.name) ?? event.name,
        input: "",
      })
    } else if (event.kind === "toolArgs") {
      if (last?.type === "tool_use") {
        last.input = `${last.input ?? ""}${event.text}`
      }
    } else if (event.kind === "error") {
      if (event.status) throw kiroErrorResponse(event.status, event.text)
      if (content.length === 0) throw kiroFailedBefore(event.text)
      return {
        id,
        type: "message",
        role: "assistant",
        model,
        content: finishKiroContent(content),
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: kiroAnthropicUsage({
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          reported: false,
        }),
      }
    } else if (event.kind === "stop") {
      return {
        id,
        type: "message",
        role: "assistant",
        model,
        content: finishKiroContent(content),
        stop_reason: event.reason,
        stop_sequence: null,
        usage: kiroAnthropicUsage(event.usage),
      }
    }
  }
  throw kiroErrorResponse(502, "the reply ended before it was complete")
}

/** Streaming: peek the head (pre-answer errors become HTTP statuses), then SSE. */
export async function openKiroReplyStream(
  events: AsyncIterable<KiroStreamEvent>,
  model: string,
  names: Map<string, string>,
): Promise<AsyncIterable<KiroSseFrame>> {
  const iterator = events[Symbol.asyncIterator]()
  const head = await iterator.next()
  if (head.done) {
    throw kiroErrorResponse(502, "the reply ended before it was complete")
  }
  if (head.value.kind === "error") {
    throw kiroFailedBefore(head.value.text)
  }
  return kiroReplyFrames(iterator, head, model, names)
}

async function* kiroReplyFrames(
  iterator: AsyncIterator<KiroStreamEvent>,
  head: IteratorResult<KiroStreamEvent>,
  model: string,
  names: Map<string, string>,
): AsyncGenerator<KiroSseFrame> {
  const id = `msg_${randomBytes(12).toString("hex")}`
  const sse = (type: string, data: Record<string, unknown>): KiroSseFrame => ({
    event: type,
    data: JSON.stringify({ type, ...data }),
  })
  let index = -1
  let open = ""
  let started = false
  let pending: IteratorResult<KiroStreamEvent> | undefined = head
  try {
    for (;;) {
      if (!started) {
        started = true
        yield sse("message_start", {
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        })
        continue
      }
      const closeFrames = function* (): Generator<KiroSseFrame> {
        if (open) {
          yield sse("content_block_stop", { index })
        }
        open = ""
      }
      const begin = function* (
        kind: string,
        block: Record<string, unknown>,
      ): Generator<KiroSseFrame> {
        yield* closeFrames()
        index++
        open = kind
        yield sse("content_block_start", { index, content_block: block })
      }
      const result = pending ?? (await iterator.next())
      pending = undefined
      if (result.done) return
      const event = result.value
      switch (event.kind) {
        case "text": {
          if (open !== "text") {
            yield* begin("text", { type: "text", text: "" })
          }
          yield sse("content_block_delta", {
            index,
            delta: { type: "text_delta", text: event.text },
          })
          break
        }
        case "think": {
          if (open !== "thinking") {
            yield* begin("thinking", {
              type: "thinking",
              thinking: "",
              signature: "",
            })
          }
          yield sse("content_block_delta", {
            index,
            delta: { type: "thinking_delta", thinking: event.text },
          })
          break
        }
        case "sig": {
          if (open !== "thinking") {
            yield* begin("thinking", {
              type: "thinking",
              thinking: "",
              signature: "",
            })
          }
          yield sse("content_block_delta", {
            index,
            delta: { type: "signature_delta", signature: event.text },
          })
          break
        }
        case "redacted": {
          yield* begin("redacted", {
            type: "redacted_thinking",
            data: event.text,
          })
          yield* closeFrames()
          break
        }
        case "toolStart": {
          yield* begin("tool", {
            type: "tool_use",
            id: event.id,
            name: names.get(event.name) ?? event.name,
            input: {},
          })
          break
        }
        case "toolArgs": {
          if (open === "tool") {
            yield sse("content_block_delta", {
              index,
              delta: { type: "input_json_delta", partial_json: event.text },
            })
          }
          break
        }
        case "serverTool": {
          yield* begin("server", {
            type: "server_tool_use",
            id: event.id,
            name: event.name,
            input: {},
          })
          yield sse("content_block_delta", {
            index,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(event.input),
            },
          })
          yield* closeFrames()
          break
        }
        case "searched": {
          yield* begin("searched", {
            type: "web_search_tool_result",
            tool_use_id: event.id,
            content: event.content,
          })
          yield* closeFrames()
          break
        }
        case "error": {
          yield* closeFrames()
          yield sse("error", {
            error: { type: "api_error", message: event.text },
          })
          return
        }
        case "stop": {
          yield* closeFrames()
          yield sse("message_delta", {
            delta: { stop_reason: event.reason, stop_sequence: null },
            usage: kiroAnthropicUsage(event.usage),
          })
          yield sse("message_stop", {})
          return
        }
      }
    }
  } finally {
    await iterator.return?.(undefined).catch(() => undefined)
  }
}
