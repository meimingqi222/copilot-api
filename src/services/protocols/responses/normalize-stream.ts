import type { CopilotStreamEventLike } from "~/services/protocols/responses/types"
import { ResponsesOutput } from "~/services/responses/output-item"
import { CustomToolInputDecoder } from "~/services/ir/codecs/responses/custom-tool-input"

// Per-item events whose schema carries a part index. Upstreams that omit it
// still leave only one plausible part, so strict parsers accept 0.
const CONTENT_INDEX_EVENTS = new Set([
  "response.content_part.added",
  "response.content_part.done",
  "response.output_text.delta",
  "response.output_text.done",
  "response.output_text.annotation.added",
  "response.refusal.delta",
  "response.refusal.done",
  "response.reasoning_text.delta",
  "response.reasoning_text.done",
  "response.audio.delta",
  "response.audio.done",
  "response.audio.transcript.delta",
  "response.audio.transcript.done",
  "response.code_interpreter_call_code.delta",
  "response.code_interpreter_call_code.done",
])

const SUMMARY_INDEX_EVENTS = new Set([
  "response.reasoning_summary_part.added",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.delta",
  "response.reasoning_summary_text.done",
])

interface NormalizedOutputState {
  callId?: string
  itemId?: string
}

interface CustomToolNormalizationState {
  raw: string
  decoder?: CustomToolInputDecoder
  emitted: string
  done: boolean
}

interface NormalizationState {
  outputs: Map<number, NormalizedOutputState>
  output: ResponsesOutput
  toolKinds: Map<string, "custom" | "function">
  customTools: Map<string, CustomToolNormalizationState>
  responseId?: string
  changed: boolean
}

// A registered adapter may already normalize, and native HTTP/WS routes
// also accept synthesized streams. Reuse an existing normalized iterable —
// and keep its observer list addressable, so a caller that normalizes first
// and registers a cache afterwards still gets recorded instead of having
// the observer silently dropped. Events already yielded cannot be rewound;
// a late observer only sees the events that follow its registration.
const observersByStream = new WeakMap<
  AsyncIterable<CopilotStreamEventLike>,
  ResponsesStreamEventObserver[]
>()

/**
 * Observes each event AFTER full normalization: identity anchored to the
 * item announced at its index, terminal snapshots reconciled by
 * `ResponsesOutput.finish` (including a terminal frame whose `output` field
 * is missing entirely), and the response id pinned to the first seen.
 * Observers must not keep their own partial reconciliation state — that is
 * how the caches once diverged from what the client received.
 */
type ResponsesStreamEventObserver = (parsed: Record<string, unknown>) => void

export function normalizeResponsesStreamIds(
  response: AsyncIterable<CopilotStreamEventLike>,
  observer?: ResponsesStreamEventObserver,
): AsyncIterable<CopilotStreamEventLike> {
  const registered = observersByStream.get(response)
  if (registered) {
    if (observer) registered.push(observer)
    return response
  }
  const observers: ResponsesStreamEventObserver[] = observer ? [observer] : []
  const stream = normalizeEvents(response, observers)
  observersByStream.set(stream, observers)
  return stream
}

async function* normalizeEvents(
  response: AsyncIterable<CopilotStreamEventLike>,
  observers: ResponsesStreamEventObserver[],
): AsyncIterable<CopilotStreamEventLike> {
  const state: NormalizationState = {
    outputs: new Map(),
    output: new ResponsesOutput(),
    toolKinds: new Map(),
    customTools: new Map(),
    changed: false,
  }

  for await (const event of response) {
    if (!event.data || event.data === "[DONE]") {
      yield event
      continue
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>
    } catch {
      yield event
      continue
    }

    state.changed = false
    normalizeParsedEvent(parsed, state)
    state.output.observe(parsed)
    const custom = normalizeCustomToolEvent(parsed, state)
    if (custom === "drop") continue
    if (Array.isArray(custom)) {
      for (const replacement of custom) {
        notifyObservers(observers, replacement)
        yield { ...event, data: JSON.stringify(replacement) }
      }
      continue
    }
    notifyObservers(observers, parsed)
    yield state.changed ? { ...event, data: JSON.stringify(parsed) } : event
  }
}

function notifyObservers(
  observers: ResponsesStreamEventObserver[],
  packet: Record<string, unknown>,
): void {
  // Registrations during a callback apply to the next event.
  const count = observers.length
  for (let i = 0; i < count; i++) {
    try {
      observers[i]!(packet)
    } catch {
      // Recording is best-effort and must not interrupt other observers.
    }
  }
}

function normalizeParsedEvent(
  parsed: Record<string, unknown>,
  state: NormalizationState,
): void {
  normalizeResponseId(parsed, state)

  const type = getString(parsed.type)
  if (!type) {
    return
  }

  switch (type) {
    case "response.output_item.added":
    case "response.output_item.done": {
      const outputIndex = getNumber(parsed.output_index)
      const item = getRecord(parsed.item)
      if (outputIndex !== undefined && item) {
        const rawId = getString(item.id)
        const rawCall = getString(item.call_id)
        normalizeOutputItem(item, outputIndex, state)
        state.output.start(item, outputIndex, rawId, rawCall)
      }
      return
    }
    case "response.completed":
    case "response.created":
    case "response.failed":
    case "response.in_progress":
    case "response.incomplete": {
      const response = getRecord(parsed.response)
      if (!response) {
        return
      }
      const terminal = getArray(response.output) ?? []
      const output =
        type === "response.completed" || type === "response.incomplete" ?
          state.output.finish(terminal)
        : terminal
      if (
        output.length !== terminal.length
        || output.some((item, index) => item !== terminal[index])
      ) {
        response.output = output
        state.changed = true
      }
      for (const [index, item] of output.entries()) {
        const record = getRecord(item)
        if (record) {
          const live = state.output.liveIndex(record)
          if (
            live === undefined
            && record.call_id
            && state.outputs.get(index)?.callId
            && state.outputs.get(index)?.callId !== record.call_id
          )
            continue
          normalizeOutputItem(record, live ?? index, state)
        }
      }
      return
    }
    default: {
      const outputIndex = getNumber(parsed.output_index)
      if (outputIndex === undefined) {
        return
      }
      normalizeIndexedEvent(parsed, outputIndex, state)
    }
  }
}

function normalizeResponseId(
  parsed: Record<string, unknown>,
  state: NormalizationState,
): void {
  const response = getRecord(parsed.response)
  if (response) {
    const responseId = getString(response.id)
    if (!state.responseId && responseId) {
      state.responseId = responseId
    }
    if (state.responseId && response.id !== state.responseId) {
      response.id = state.responseId
      state.changed = true
    }
  }

  const responseId = getString(parsed.response_id)
  if (!state.responseId && responseId) {
    state.responseId = responseId
  }
  if (
    state.responseId
    && responseId !== undefined
    && parsed.response_id !== state.responseId
  ) {
    parsed.response_id = state.responseId
    state.changed = true
  }
}

function normalizeOutputItem(
  item: Record<string, unknown>,
  outputIndex: number,
  state: NormalizationState,
): void {
  const outputState = getOrCreateOutputState(
    state,
    outputIndex,
    getString(item.id),
    getString(item.call_id),
  )

  if (outputState.itemId && item.id !== outputState.itemId) {
    item.id = outputState.itemId
    state.changed = true
  }

  if (
    outputState.callId
    && (Object.hasOwn(item, "call_id")
      || item.type === "function_call"
      || item.type === "custom_tool_call"
      || item.type === "tool_search_call")
    && item.call_id !== outputState.callId
  ) {
    item.call_id = outputState.callId
    state.changed = true
  }

  const itemId = getString(item.id)
  if (itemId) {
    const type = getString(item.type)
    if (type === "custom_tool_call") state.toolKinds.set(itemId, "custom")
    else if (type === "function_call") state.toolKinds.set(itemId, "function")
  }
}

/**
 * Some Responses-compatible upstreams (Fireworks Nexus) stream custom tool
 * input as `function_call_arguments.delta` carrying a JSON `{"content":"..."}`
 * envelope, while strict clients require `custom_tool_call_input.delta` for a
 * `custom_tool_call` item. Rewrite those events into the custom-tool shape so
 * the client sees one consistent kind.
 */
function normalizeCustomToolEvent(
  parsed: Record<string, unknown>,
  state: NormalizationState,
): Array<Record<string, unknown>> | "drop" | undefined {
  const type = getString(parsed.type)
  if (
    type !== "response.function_call_arguments.delta"
    && type !== "response.function_call_arguments.done"
  ) {
    if (type === "response.output_item.done") {
      return finishCustomToolOnItemDone(parsed, state)
    }
    return undefined
  }
  const itemId = getString(parsed.item_id)
  if (!itemId || state.toolKinds.get(itemId) !== "custom") return undefined

  if (type === "response.function_call_arguments.done") {
    const custom = getOrCreateCustomToolState(state, itemId)
    const finalInput =
      customToolFinalInput(parsed.arguments) ?? custom.decoder?.value ?? ""
    return finishCustomToolEvents(parsed, custom, finalInput)
  }

  const custom = getOrCreateCustomToolState(state, itemId)
  if (custom.done) return "drop"
  const fragment = getString(parsed.delta) ?? ""
  custom.raw += fragment
  if (!custom.decoder) {
    const field = customToolWrapperField(custom.raw)
    if (!field) return "drop"
    custom.decoder = new CustomToolInputDecoder(field)
    const text = custom.decoder.push(custom.raw)
    if (!text) return "drop"
    custom.emitted += text
    return [customInputEvent(parsed, "delta", { delta: text })]
  }
  const text = custom.decoder.push(fragment)
  if (!text) return "drop"
  custom.emitted += text
  return [customInputEvent(parsed, "delta", { delta: text })]
}

function finishCustomToolOnItemDone(
  parsed: Record<string, unknown>,
  state: NormalizationState,
): Array<Record<string, unknown>> | undefined {
  const item = getRecord(parsed.item)
  if (!item || getString(item.type) !== "custom_tool_call") return undefined
  const itemId = getString(item.id)
  const custom = itemId ? state.customTools.get(itemId) : undefined
  if (!itemId || !custom) return undefined
  state.customTools.delete(itemId)
  state.toolKinds.delete(itemId)
  if (custom.done) return undefined
  const finalInput = getString(item.input) ?? custom.decoder?.value ?? ""
  const events = finishCustomToolEvents(parsed, custom, finalInput)
  events.push(parsed)
  return events
}

function finishCustomToolEvents(
  base: Record<string, unknown>,
  custom: CustomToolNormalizationState,
  finalInput: string,
): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = []
  if (custom.emitted.length === 0) {
    if (finalInput) {
      custom.emitted = finalInput
      events.push(customInputEvent(base, "delta", { delta: finalInput }))
    }
  } else if (finalInput.startsWith(custom.emitted)) {
    const remainder = finalInput.slice(custom.emitted.length)
    if (remainder) {
      custom.emitted = finalInput
      events.push(customInputEvent(base, "delta", { delta: remainder }))
    }
  }
  custom.done = true
  events.push(customInputEvent(base, "done", { input: finalInput }))
  return events
}

function customInputEvent(
  base: Record<string, unknown>,
  kind: "delta" | "done",
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const {
    arguments: _arguments,
    item: _item,
    delta: _delta,
    input: _input,
    ...rest
  } = base
  return {
    ...rest,
    type:
      kind === "delta" ?
        "response.custom_tool_call_input.delta"
      : "response.custom_tool_call_input.done",
    ...payload,
  }
}

function getOrCreateCustomToolState(
  state: NormalizationState,
  itemId: string,
): CustomToolNormalizationState {
  let custom = state.customTools.get(itemId)
  if (!custom) {
    custom = { raw: "", emitted: "", done: false }
    state.customTools.set(itemId, custom)
  }
  return custom
}

function customToolWrapperField(raw: string): "content" | "input" | undefined {
  const match = /^\s*\{\s*"(content|input)"\s*:\s*"/.exec(raw)
  if (!match) return undefined
  return match[1] as "content" | "input"
}

function customToolFinalInput(args: unknown): string | undefined {
  if (typeof args !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(args)
    if (typeof parsed === "string") return parsed
    const record = getRecord(parsed)
    if (record) {
      const content = getString(record.content)
      if (content !== undefined) return content
      const input = getString(record.input)
      if (input !== undefined) return input
    }
  } catch {
    // Raw freeform input, not a JSON envelope.
  }
  return args
}

function normalizeIndexedEvent(
  parsed: Record<string, unknown>,
  outputIndex: number,
  state: NormalizationState,
): void {
  const outputState = getOrCreateOutputState(
    state,
    outputIndex,
    getString(parsed.item_id),
    getString(parsed.call_id),
  )

  if (outputState.itemId && parsed.item_id !== outputState.itemId) {
    parsed.item_id = outputState.itemId
    state.changed = true
  }

  if (
    outputState.callId
    && Object.hasOwn(parsed, "call_id")
    && parsed.call_id !== outputState.callId
  ) {
    parsed.call_id = outputState.callId
    state.changed = true
  }

  const type = getString(parsed.type)
  if (
    type
    && CONTENT_INDEX_EVENTS.has(type)
    && parsed.content_index === undefined
  ) {
    parsed.content_index = 0
    state.changed = true
  }
  if (
    type
    && SUMMARY_INDEX_EVENTS.has(type)
    && parsed.summary_index === undefined
  ) {
    parsed.summary_index = 0
    state.changed = true
  }
}

function getOrCreateOutputState(
  state: NormalizationState,
  outputIndex: number,
  itemId?: string,
  callId?: string,
): NormalizedOutputState {
  const existing = state.outputs.get(outputIndex)
  if (existing) {
    if (!existing.itemId && itemId) {
      existing.itemId = itemId
    }
    if (!existing.callId && callId) {
      existing.callId = callId
    }
    return existing
  }

  const created: NormalizedOutputState = {
    itemId: itemId ?? `item_${outputIndex}`,
    ...(callId ? { callId } : {}),
  }
  state.outputs.set(outputIndex, created)
  return created
}

function getArray(value: unknown): Array<unknown> | undefined {
  return Array.isArray(value) ? value : undefined
}

function getNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : undefined
}

function getString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}
