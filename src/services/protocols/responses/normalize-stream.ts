import type { CopilotStreamEventLike } from "~/services/protocols/responses/types"
import {
  outputItemKey,
  restoreOmittedReasoning,
} from "~/services/responses/output-item"
import { isNonEmptyString } from "~/lib/json-shape"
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
  completedOutputItems: Map<number, Record<string, unknown>>
  completedOutputFallback: Array<Record<string, unknown>>
  toolKinds: Map<string, "custom" | "function">
  customTools: Map<string, CustomToolNormalizationState>
  responseId?: string
  changed: boolean
}

export async function* normalizeResponsesStreamIds(
  response: AsyncIterable<CopilotStreamEventLike>,
): AsyncIterable<CopilotStreamEventLike> {
  const state: NormalizationState = {
    outputs: new Map(),
    completedOutputItems: new Map(),
    completedOutputFallback: [],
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
    collectAndHydrateCompletedOutput(parsed, state)
    const custom = normalizeCustomToolEvent(parsed, state)
    if (custom === "drop") continue
    if (Array.isArray(custom)) {
      for (const replacement of custom) {
        yield { ...event, data: JSON.stringify(replacement) }
      }
      continue
    }
    yield state.changed ? { ...event, data: JSON.stringify(parsed) } : event
  }
}

function collectAndHydrateCompletedOutput(
  parsed: Record<string, unknown>,
  state: NormalizationState,
): void {
  if (parsed.type === "response.output_item.done") {
    const item = getRecord(parsed.item)
    if (!item) return
    const outputIndex = getNumber(parsed.output_index)
    if (outputIndex === undefined) {
      state.completedOutputFallback.push({ ...item })
    } else {
      state.completedOutputItems.set(outputIndex, { ...item })
    }
    return
  }
  if (
    parsed.type !== "response.completed"
    && parsed.type !== "response.incomplete"
  ) {
    return
  }

  const response = getRecord(parsed.response)
  if (!response) return
  const output = getArray(response.output)
  if (output && output.length > 0) {
    for (const [index, value] of output.entries()) {
      const item = getRecord(value)
      if (!item || isNonEmptyString(item.id)) continue
      const completedId = state.completedOutputItems.get(index)?.id
      if (isNonEmptyString(completedId)) {
        item.id = completedId
        state.changed = true
      }
    }

    // A terminal response can contain a valid but partial output prefix. Keep
    // that authoritative prefix, then append only collected indexed items that
    // fall beyond it. This does not assume the upstream must duplicate every
    // item in response.completed; it merely preserves items already delivered
    // as response.output_item.done on the same stream.
    for (const [index, item] of [...state.completedOutputItems.entries()].sort(
      ([left], [right]) => left - right,
    )) {
      if (index >= output.length && !hasOutputItem(output, item)) {
        output.push(item)
        state.changed = true
      }
    }
    for (const item of state.completedOutputFallback) {
      // Without output_index or a stable item identity we cannot distinguish a
      // missing tail item from another copy already present in completed.
      if (outputItemKey(item) && !hasOutputItem(output, item)) {
        output.push(item)
        state.changed = true
      }
    }
    return
  }

  const indexed = [...state.completedOutputItems.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, item]) => item)
  if (indexed.length > 0 || state.completedOutputFallback.length > 0) {
    response.output = [...indexed, ...state.completedOutputFallback]
    state.changed = true
  }
}

function hasOutputItem(
  output: Array<unknown>,
  candidate: Record<string, unknown>,
): boolean {
  const candidateKey = outputItemKey(candidate)
  if (!candidateKey) return false
  return output.some((value) => {
    const item = getRecord(value)
    return item ? outputItemKey(item) === candidateKey : false
  })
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
        normalizeOutputItem(item, outputIndex, state)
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
      const terminal = getArray(response.output)
      if (!terminal) return
      // Repair shifted positions before the per-index state overwrites IDs.
      const output =
        type === "response.completed" || type === "response.incomplete" ?
          restoreOmittedReasoning(terminal, state.completedOutputItems)
        : terminal
      if (output.length !== terminal.length) {
        response.output = output
        state.changed = true
      }
      for (const [index, item] of output.entries()) {
        const record = getRecord(item)
        if (record) {
          normalizeOutputItem(record, index, state)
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
    && Object.hasOwn(item, "call_id")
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
