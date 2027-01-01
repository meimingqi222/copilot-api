import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

import type {
  CopilotStreamEventLike,
  ResponsesPayload,
  ResponsesResponse,
} from "~/services/protocols/responses/types"
import type {
  IRPart,
  IRSealedReasoning,
  IRUsage,
  IRWebSearchResult,
  RequestIR,
  ResultIR,
  StreamEvent,
} from "~/services/ir/types"

import {
  imagePartFromGenerationCall,
  responsesImageCall,
} from "~/services/ir/image-generation"
import { mergeUsage } from "~/services/ir/usage"
import { CustomToolInputDecoder } from "~/services/ir/codecs/responses/custom-tool-input"
import { customToolArguments, customToolInput } from "./custom-tool"
import { getResponsesReasoningText } from "~/services/protocols/responses/types"
import {
  ResponseThought,
  ResponsesOutput,
  reasoningChannel,
} from "~/services/responses/output-item"
import {
  decodeResponsesResult,
  encodeResponsesResult,
  restoreResponsesToolNamespace,
  webSearchCallItem,
} from "./result"

import { asRecord, asString } from "~/lib/json-shape"
import {
  rememberSealedOrigin,
  withSealedIssuer,
} from "~/services/ir/opaque-provenance"

type WireRecord = Record<string, unknown>

const RESPONSES_DELTA_TYPES = new Set([
  "response.output_text.delta",
  "response.refusal.delta",
  "response.refusal.done",
  "response.reasoning_summary_text.delta",
  "response.reasoning_text.delta",
  "response.function_call_arguments.delta",
])

function sealedReasoningFromItem(
  item: WireRecord | undefined,
  source: ResultIR["source"],
): IRSealedReasoning | undefined {
  if (!item || !asString(item.encrypted_content)) return undefined
  const sealed = withSealedIssuer({
    by: "responses",
    ...(source.issuer && { issuer: source.issuer }),
    payload: { ...item },
  })
  rememberSealedOrigin(sealed)
  return sealed
}

function sameSealed(
  left: IRSealedReasoning | undefined,
  right: IRSealedReasoning | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.by === right.by && isDeepStrictEqual(left.payload, right.payload)
}

interface StreamPart {
  id: string
  part: IRPart
  itemId?: string
  thought?: ResponseThought
}

/** Match wire identity before falling back to a single unindexed thought. */
function findReasoningIndex(
  wire: WireRecord,
  started: ReadonlyMap<number, StreamPart>,
  reasoningIndices: ReadonlyMap<string, number>,
  completed?: ReadonlyMap<number, StreamPart>,
): number | undefined {
  const index = number(wire.output_index)
  const itemId = asString(wire.item_id) ?? asString(wire.id)
  if (index !== undefined) {
    const current = started.get(index) ?? completed?.get(index)
    if (
      current?.part.type === "thinking"
      && (!itemId || !current.itemId || current.itemId === itemId)
    )
      return index
  }
  if (itemId) {
    const key = reasoningIndices.get(itemId)
    if (key !== undefined) {
      const current = started.get(key) ?? completed?.get(key)
      if (current?.part.type === "thinking" && current.itemId === itemId)
        return key
    }
  }
  let match: number | undefined
  for (const [key, current] of started) {
    if (
      current.part.type !== "thinking"
      || (index !== undefined && key >= 0)
      || (itemId && current.itemId && current.itemId !== itemId)
    )
      continue
    if (match !== undefined) return undefined
    match = key
  }
  return match
}

function number(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined
}

function parse(data: string | undefined): WireRecord | undefined {
  if (!data || data === "[DONE]") return undefined
  return asRecord(JSON.parse(data) as unknown)
}

function responseFromRecord(value: unknown): ResponsesResponse | undefined {
  const response = asRecord(value)
  if (
    !response
    || typeof response.id !== "string"
    || typeof response.model !== "string"
  )
    return undefined
  return response as unknown as ResponsesResponse
}

function decodeAddedPart(
  item: WireRecord,
  index: number,
  source: ResultIR["source"],
): IRPart | undefined {
  if (item.type === "message") return { type: "text", text: "" }
  if (item.type === "reasoning") {
    const sealed = sealedReasoningFromItem(item, source)
    return {
      type: "thinking",
      text: "",
      source,
      ...(sealed && { sealed }),
    }
  }
  if (item.type !== "function_call") return undefined
  const namespace = asString(item.namespace)
  const name = asString(item.name) ?? "unknown_function"
  return {
    type: "tool_call",
    id: asString(item.call_id) ?? asString(item.id) ?? `call_${index}`,
    name: namespace ? `${namespace}__${name}` : name,
    arguments: asString(item.arguments) ?? "",
    ...(namespace ? { namespace, originalName: name } : {}),
  }
}

function* terminalMissingEvents(
  response: ResponsesResponse,
  populated: ReadonlySet<number>,
  startIndex: number,
  imageIndices: ReadonlyMap<string, number>,
  source: ResultIR["source"],
): Iterable<StreamEvent> {
  let nextIndex = startIndex
  for (const [outputIndex, item] of (response.output ?? []).entries()) {
    if (
      populated.has(outputIndex)
      || (item.type === "image_generation_call"
        && item.id !== undefined
        && populated.has(imageIndices.get(item.id) ?? -1))
    )
      continue
    const missing = decodeResponsesResult(
      { ...response, output: [item] },
      { issuer: source.issuer },
    )
    for (const part of missing.parts) {
      const index = nextIndex++
      const partId = asString(item.id) ?? `terminal_${index}`
      if (part.type === "text" || part.type === "thinking") {
        yield { type: "part_start", partId, index, part: { ...part, text: "" } }
        if (part.text)
          yield {
            type: "part_delta",
            partId,
            index,
            delta: { type: part.type, text: part.text },
          }
      } else {
        yield { type: "part_start", partId, index, part }
      }
      yield { type: "part_end", partId, index }
    }
  }
}

/** Image bytes are atomic and may first appear on done; previews are not IR parts. */
function* imageResultEvents(
  item: Record<string, unknown>,
  index: number,
  populated: Set<number>,
  imageIndices: Map<string, number>,
): Iterable<StreamEvent> {
  if (populated.has(index)) return
  const part = imagePartFromGenerationCall(item)
  if (!part) return
  const partId = part.id ?? `image_${index}`
  populated.add(index)
  if (part.id) imageIndices.set(part.id, index)
  yield { type: "part_start", partId, index, part }
  yield { type: "part_end", partId, index }
}

function* decodeFailure(wire: WireRecord): Iterable<StreamEvent> {
  const response = responseFromRecord(wire.response)
  const usage = response && decodeResponsesResult(response).usage
  if (usage) yield { type: "usage", usage }
  const error = asRecord(wire.error) ?? asRecord(response?.error)
  yield {
    type: "error",
    error: {
      type: asString(error?.type) ?? asString(wire.type) ?? "api_error",
      message:
        asString(error?.message)
        ?? asString(wire.message)
        ?? "Responses stream failed",
    },
  }
}

/** Final argument snapshots include any prefix already sent as deltas. */
function* completeToolArguments(
  current: StreamPart | undefined,
  index: number,
  arguments_: string | undefined,
): Iterable<StreamEvent> {
  if (current?.part.type !== "tool_call" || !arguments_) return
  const prefix = current.part.arguments
  if (!arguments_.startsWith(prefix)) {
    throw new Error("Responses tool arguments changed after being streamed")
  }
  const suffix = arguments_.slice(prefix.length)
  current.part = { ...current.part, arguments: arguments_ }
  if (suffix) {
    yield {
      type: "part_delta",
      partId: current.id,
      index,
      delta: { type: "tool_arguments", text: suffix },
    }
  }
}

/** Snapshots can fill an emitted prefix, but cannot rewrite it or reopen an ended part. */
function* completeReasoningText(
  current: StreamPart | undefined,
  index: number,
  item: WireRecord | undefined,
): Generator<StreamEvent, boolean> {
  if (current?.part.type !== "thinking" || !item) return false
  const thought = (current.thought ??= new ResponseThought())
  const suffix = thought.complete(item, true)
  if (suffix === undefined) return false
  current.part = { ...current.part, text: thought.text }
  if (suffix)
    yield {
      type: "part_delta",
      partId: current.id,
      index,
      delta: { type: "thinking", text: suffix },
    }
  return true
}

function* finishResponsePart(
  started: Map<number, StreamPart>,
  index: number,
  item: WireRecord | undefined,
  completedReasoning: Map<number, StreamPart>,
  reasoningIndices: Map<string, number>,
): Iterable<StreamEvent> {
  const current = started.get(index)
  if (!current) return
  if (current.part.type === "tool_call") {
    // If done omits arguments, keep the call open for the terminal snapshot.
    if (!asString(item?.arguments)) return
    yield* completeToolArguments(current, index, asString(item?.arguments))
  }
  if (current.part.type === "thinking") {
    current.itemId ??= asString(item?.id)
    if (current.itemId) reasoningIndices.set(current.itemId, index)
    const sealed = sealedReasoningFromItem(item, current.part.source)
    if (sealed && !sameSealed(current.part.sealed, sealed)) {
      current.part = { ...current.part, sealed }
      yield {
        type: "part_delta",
        partId: current.id,
        index,
        delta: { type: "sealed", sealed },
      }
    }
    // An empty done is not authoritative; completion may carry the full thought.
    if (!(yield* completeReasoningText(current, index, item))) return
    completedReasoning.set(index, current)
  }
  yield { type: "part_end", partId: current.id, index }
  started.delete(index)
}

interface ResponseStreamState {
  started: Map<number, StreamPart>
  completedReasoning: Map<number, StreamPart>
  populated: Set<number>
  imageIndices: Map<string, number>
  source: ResultIR["source"]
  reasoningIndices: Map<string, number>
  output: ResponsesOutput
}

function* completeTerminalParts(
  response: ResponsesResponse,
  state: ResponseStreamState,
): Iterable<StreamEvent> {
  const { started, completedReasoning, populated, reasoningIndices, output } =
    state
  for (const [index, item] of (response.output ?? []).entries()) {
    if (item.type === "function_call") {
      const live =
        output.liveIndex(item)
        ?? (!item.id && !item.call_id ? index : undefined)
      // Coverage is in terminal coordinates. Completion is in live coordinates.
      if (live === undefined) {
        populated.delete(index)
        continue
      }
      populated.add(index)
      if (started.get(live)?.part.type === "tool_call")
        yield* finishResponsePart(
          started,
          live,
          asRecord(item),
          completedReasoning,
          reasoningIndices,
        )
    }
    if (item.type === "reasoning") {
      // Legacy unindexed deltas belong to one item, not every terminal thought.
      const key =
        findReasoningIndex(
          { ...item, output_index: index },
          started,
          reasoningIndices,
          completedReasoning,
        ) ?? index
      const completed = completedReasoning.get(key)
      if (item.type === "reasoning" && completed?.part.type === "thinking") {
        const sealed = sealedReasoningFromItem(
          asRecord(item),
          completed.part.source,
        )
        if (sealed && !sameSealed(completed.part.sealed, sealed)) {
          completed.part = { ...completed.part, sealed }
          yield {
            type: "part_delta",
            partId: completed.id,
            index: key,
            delta: { type: "sealed", sealed },
          }
        }
      }
      yield* completeReasoningText(completed, key, asRecord(item))
      if (started.get(key)?.part.type === "thinking") {
        yield* finishResponsePart(
          started,
          key,
          asRecord(item),
          completedReasoning,
          reasoningIndices,
        )
        populated.add(index)
      } else if (completedReasoning.has(key)) {
        populated.add(index)
      }
    }
  }
  for (const [index, current] of started) {
    if (current.part.type === "tool_call") continue
    yield { type: "part_end", partId: current.id, index }
    started.delete(index)
  }
}

function refusalStop(result: ResultIR, refused: boolean): ResultIR["stop"] {
  return refused && result.stop?.reason === "complete" ?
      { reason: "refusal", raw: "refusal" }
    : result.stop
}

function refusalDelta(wire: WireRecord, refusals: Map<string, string>): string {
  const key = `${number(wire.output_index) ?? 0}:${number(wire.content_index) ?? 0}`
  const prefix = refusals.get(key) ?? ""
  const snapshot = asString(wire.refusal) ?? ""
  const delta =
    wire.type === "response.refusal.done" ?
      snapshot.startsWith(prefix) ?
        snapshot.slice(prefix.length)
      : ""
    : (asString(wire.delta) ?? "")
  refusals.set(key, prefix + delta)
  return delta
}

function* completeOutputItem(
  wire: WireRecord,
  nextIndex: number,
  state: ResponseStreamState,
): Generator<StreamEvent, number> {
  const {
    started,
    completedReasoning,
    populated,
    imageIndices,
    source,
    reasoningIndices,
  } = state
  const item = asRecord(wire.item)
  const imageId = asString(item?.id)
  const index =
    (item?.type === "reasoning" ?
      findReasoningIndex(
        { ...item, output_index: wire.output_index },
        started,
        reasoningIndices,
        completedReasoning,
      )
    : item?.type === "function_call" ? state.output.liveIndex(item)
    : undefined)
    ?? number(wire.output_index)
    ?? (imageId ? imageIndices.get(imageId) : undefined)
    ?? nextIndex
  const next = Math.max(nextIndex, index + 1)
  if (item?.type === "image_generation_call") {
    yield* imageResultEvents(item, index, populated, imageIndices)
    return next
  }
  if (item?.type === "reasoning") {
    yield* completeReasoningText(completedReasoning.get(index), index, item)
    if (
      !started.has(index)
      && !completedReasoning.has(index)
      && (getResponsesReasoningText(item) || asString(item.encrypted_content))
    ) {
      const sealed = sealedReasoningFromItem(item, source)
      const part: IRPart = {
        type: "thinking",
        text: "",
        source,
        ...(sealed && { sealed }),
      }
      const partId = asString(item.id) ?? `thinking_${index}`
      started.set(index, { id: partId, part, itemId: asString(item.id) })
      yield { type: "part_start", partId, index, part }
    }
    // An inferred local index must not suppress a different terminal output item.
    // completeTerminalParts marks the real wire index after matching identity.
  }
  yield* finishResponsePart(
    started,
    index,
    item,
    completedReasoning,
    reasoningIndices,
  )
  return next
}

/** Decode Responses SSE one event at a time; no full-stream buffering. */
export async function* decodeResponsesStream(
  stream: AsyncIterable<CopilotStreamEventLike>,
  model: string,
  options: { issuer?: string } = {},
): AsyncIterable<StreamEvent> {
  const source = {
    wire: "responses" as const,
    model,
    ...(options.issuer && { issuer: options.issuer }),
  }
  const started = new Map<number, StreamPart>()
  const completedReasoning = new Map<number, StreamPart>()
  const output = new ResponsesOutput()
  // Retain completed IDs too: repeated unindexed done must resolve to the same part.
  const reasoningIndices = new Map<string, number>()
  const populated = new Set<number>()
  const imageIndices = new Map<string, number>()
  const state: ResponseStreamState = {
    started,
    completedReasoning,
    populated,
    imageIndices,
    source,
    reasoningIndices,
    output,
  }
  const refusals = new Map<string, string>()
  let refused = false
  let messageStarted = false
  let nextIndex = 0
  let nextReasoningIndex = -1
  let responseId = ""
  function* handleDelta(
    wire: WireRecord,
    type: string,
    reasoningDelta: boolean,
  ): Generator<StreamEvent> {
    const index =
      (reasoningDelta ?
        findReasoningIndex(wire, started, reasoningIndices, completedReasoning)
      : undefined)
      ?? number(wire.output_index)
      ?? (reasoningDelta ? nextReasoningIndex-- : 0)
    nextIndex = Math.max(nextIndex, index + 1)
    let current = started.get(index)
    if (
      !current
      && [
        "response.output_text.delta",
        "response.refusal.delta",
        "response.refusal.done",
      ].includes(type)
    ) {
      const partId = `text_${index}`
      const part: IRPart = { type: "text", text: "" }
      current = { id: partId, part }
      started.set(index, current)
      yield { type: "part_start", partId, index, part }
    }
    if (reasoningDelta && completedReasoning.has(index)) return
    if (!current && reasoningDelta) {
      const itemId = asString(wire.item_id)
      const partId = itemId ?? `thinking_${index}`
      const part: IRPart = { type: "thinking", text: "", source }
      current = { id: partId, part, ...(itemId && { itemId }) }
      if (itemId) reasoningIndices.set(itemId, index)
      started.set(index, current)
      yield { type: "part_start", partId, index, part }
    }
    if (!current) return
    if (reasoningDelta && !current.itemId) {
      current.itemId = asString(wire.item_id)
      if (current.itemId) reasoningIndices.set(current.itemId, index)
    }
    const refusal =
      type === "response.refusal.delta" || type === "response.refusal.done"
    const delta = refusal ? refusalDelta(wire, refusals) : asString(wire.delta)
    if (refusal) refused = true
    if (!delta) return
    if (reasoningDelta) {
      const thought = (current.thought ??= new ResponseThought())
      if (!thought.append(type, delta)) return
    } else populated.add(index)
    const deltaEvent: StreamEvent & { type: "part_delta" } = {
      type: "part_delta",
      partId: current.id,
      index,
      delta:
        type === "response.function_call_arguments.delta" ?
          { type: "tool_arguments", text: delta }
        : reasoningDelta ? { type: "thinking", text: delta }
        : { type: "text", text: delta },
    }
    if (current.part.type !== "text")
      current.part = updatePart(current.part, deltaEvent)
    yield deltaEvent
  }
  for await (const raw of stream) {
    if (raw.data === "[DONE]") break
    const wire = parse(raw.data)
    if (!wire) continue
    const type = asString(wire.type) ?? ""
    if (type === "error" || type === "response.failed") {
      yield* decodeFailure(wire)
      return
    }
    if (type === "response.created" || type === "response.in_progress") {
      const response = responseFromRecord(wire.response)
      if (response && !messageStarted) {
        responseId = response.id
        messageStarted = true
        yield {
          type: "message_start",
          id: response.id,
          model: response.model,
          source,
          createdAt: response.created_at,
        }
      }
      continue
    }
    const wireResponseId = asString(wire.response_id)
    if (wireResponseId) responseId = wireResponseId
    const terminalResponse =
      type === "response.completed" || type === "response.incomplete" ?
        responseFromRecord(wire.response)
      : undefined
    if (terminalResponse) responseId = terminalResponse.id
    if (!messageStarted) {
      messageStarted = true
      yield {
        type: "message_start",
        id: responseId || "resp_unknown",
        model: terminalResponse?.model ?? model,
        source,
        createdAt: terminalResponse?.created_at,
      }
    }
    if (type === "response.output_item.added") {
      const item = asRecord(wire.item)
      const index = number(wire.output_index) ?? nextIndex++
      nextIndex = Math.max(nextIndex, index + 1)
      if (!item) continue
      if (item.type === "image_generation_call") {
        const id = asString(item.id)
        if (id) imageIndices.set(id, index)
        continue // Only final bytes are portable; do not forward previews.
      }
      const part = decodeAddedPart(item, index, source)
      if (!part) continue
      const partId = asString(item.id) ?? `${part.type}_${index}`
      started.set(index, { id: partId, part, itemId: asString(item.id) })
      if (part.type === "thinking" && asString(item.id))
        reasoningIndices.set(partId, index)
      if (part.type === "tool_call") output.start(item, index)
      yield { type: "part_start", partId, index, part }
      continue
    }
    const reasoningDelta = reasoningChannel(type) !== undefined
    if (RESPONSES_DELTA_TYPES.has(type)) {
      yield* handleDelta(wire, type, reasoningDelta)
      continue
    }
    if (type === "response.function_call_arguments.done") {
      const index = number(wire.output_index) ?? 0
      yield* completeToolArguments(
        started.get(index),
        index,
        asString(wire.arguments),
      )
      continue
    }
    if (type === "response.output_item.done") {
      output.observe(wire)
      nextIndex = yield* completeOutputItem(wire, nextIndex, state)
      continue
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const response = responseFromRecord(wire.response)
      if (response) {
        response.output = output.finish(
          response.output,
        ) as unknown as ResponsesResponse["output"]
        const result = decodeResponsesResult(response)
        yield* completeTerminalParts(response, state)
        // Recover items that appeared only in the terminal response object.
        yield* terminalMissingEvents(
          response,
          populated,
          nextIndex,
          imageIndices,
          source,
        )
        if (result.usage) yield { type: "usage", usage: result.usage }
        yield {
          type: "message_end",
          stop: refusalStop(result, refused),
          status: result.status,
        }
      } else {
        yield {
          type: "message_end",
          stop: { reason: "unknown" },
          status: type === "response.incomplete" ? "incomplete" : "completed",
        }
      }
      return
    }
  }
  if (messageStarted)
    yield {
      type: "message_end",
      stop: { reason: "incomplete", raw: "upstream_stream_ended" },
      status: "incomplete",
    }
}

function event(type: string, fields: WireRecord): CopilotStreamEventLike {
  return { data: JSON.stringify({ type, ...fields }) }
}

function updatePart(
  part: IRPart,
  delta: StreamEvent & { type: "part_delta" },
): IRPart {
  if (part.type === "text" && delta.delta.type === "text")
    return { ...part, text: part.text + delta.delta.text }
  if (part.type === "thinking" && delta.delta.type === "thinking")
    return { ...part, text: part.text + delta.delta.text }
  if (part.type === "thinking" && delta.delta.type === "sealed")
    return { ...part, sealed: delta.delta.sealed }
  if (part.type === "tool_call" && delta.delta.type === "tool_arguments")
    return { ...part, arguments: part.arguments + delta.delta.text }
  return part
}

/**
 * The wire item id a part will carry for its whole life: streamed
 * added/delta/done events and the terminal `response.completed` snapshot
 * must name one item, so this mirrors `responseItem`'s derivation in
 * `encodeResponsesResult` exactly. Falling back to the IR partId here would
 * hand the client `messages_0` while streaming and `msg_<resp>_0` in the
 * terminal frame — two identities for one item, which breaks id-keyed
 * reconciliation (transcripts, strict clients, next-turn dedupe).
 *
 * The terminal snapshot is built per part from the same derivation
 * (`terminalOutput` below), so adjacent text parts stay separate items in
 * both the stream and the terminal frame; tool identity additionally rides
 * `call_id`, which both sides keep.
 */
function partWireItemId(
  part: IRPart,
  partId: string,
  responseId: string,
  index: number,
): string {
  if (part.type === "thinking") {
    // The sealed payload carries the upstream id, but at part_start the seal
    // has usually not arrived yet. For a Responses decode the event partId
    // already is that upstream id (the terminal snapshot derives the same id
    // from the seal), so keep it; a chat/messages partId is a synthetic
    // coordinate, so mint the id the terminal will derive instead.
    if (part.sealed?.by === "responses" && part.source.wire === "responses") {
      const payload = asRecord(part.sealed.payload)
      const sealedId = asString(payload?.id)
      if (sealedId) return sealedId
    }
    if (part.source.wire === "responses") return part.id ?? partId
    return part.id ?? `rs_${responseId}_${index}`
  }
  if (part.type === "image") return part.id ?? `img_${responseId}_${index}`
  if (part.type === "text") return `msg_${responseId}_${index}`
  if (part.type === "server_tool_use") return part.id ?? partId
  if (part.type === "tool_call") {
    if (part.responsesType === "custom") return `ctc_${responseId}_${index}`
    if (part.responsesType === "tool_search")
      return `tsc_${responseId}_${index}`
    return `fc_${responseId}_${index}`
  }
  return partId
}

/** The initial Responses item, before content or argument deltas arrive. */
function addedItem(part: IRPart, partId: string): WireRecord | undefined {
  switch (part.type) {
    case "text":
      return { type: "message", id: partId, role: "assistant", content: [] }
    case "image":
      return {
        ...responsesImageCall(part, partId),
        result: null,
        status: "in_progress",
      }
    case "thinking":
      return { type: "reasoning", id: partId, summary: [] }
    case "tool_call": {
      const call = { id: partId, call_id: part.id }
      if (part.responsesType === "tool_search")
        return {
          ...call,
          type: "tool_search_call",
          execution: "client",
          status: "in_progress",
          arguments: {},
        }
      const named = {
        ...call,
        name: part.originalName ?? part.name,
        ...(part.namespace ? { namespace: part.namespace } : {}),
      }
      return part.responsesType === "custom" ?
          { ...named, type: "custom_tool_call", input: "" }
        : { ...named, type: "function_call", arguments: part.arguments }
    }
    default:
      return undefined
  }
}

interface ResponsesSearchCallState {
  pending?: { index: number; partId: string }
}

function responsesFlushPendingSearchCall(
  parts: Map<number, IRPart>,
  responseId: string,
  search: ResponsesSearchCallState,
): CopilotStreamEventLike | undefined {
  const pending = search.pending
  if (!pending) return undefined
  search.pending = undefined
  const part = parts.get(pending.index)
  if (part?.type !== "server_tool_use") return undefined
  return event("response.output_item.done", {
    response_id: responseId,
    output_index: pending.index,
    item: webSearchCallItem(part, pending.partId),
  })
}

function* responsesPartStartEvents(input: {
  current: Extract<StreamEvent, { type: "part_start" }>
  request?: RequestIR | ResponsesPayload
  parts: Map<number, IRPart>
  itemIds: Map<string, string>
  responseId: string
  search: ResponsesSearchCallState
}): Generator<CopilotStreamEventLike> {
  const { current, request, parts, itemIds, responseId, search } = input
  // A search's sources arrive as a separate `web_search_result` part right
  // after the call, but Responses reports both in one item — so the call's
  // `output_item.done` is deferred until the result has been merged in.
  const pendingDone = responsesFlushPendingSearchCall(parts, responseId, search)
  if (pendingDone) yield pendingDone
  const part = restoreResponsesToolNamespace(current.part, request)
  if (
    part.type === "thinking"
    && part.sealed
    && part.sealed.by !== "responses"
    && !part.text
    && !part.signature
  )
    return
  parts.set(
    current.index,
    part.type === "image" ? { ...part, id: part.id ?? current.partId } : part,
  )
  if (part.type === "server_tool_use") {
    yield event("response.output_item.added", {
      response_id: responseId,
      output_index: current.index,
      item: webSearchCallItem(part, current.partId),
    })
    search.pending = { index: current.index, partId: current.partId }
    return
  }
  if (part.type === "web_search_result") {
    // Merged into the stashed call when its `done` event flushes.
    const pending = search.pending
    const stashed = pending ? parts.get(pending.index) : undefined
    if (
      stashed
      && pending
      && stashed.type === "server_tool_use"
      && stashed.id === part.toolUseId
    ) {
      parts.set(pending.index, {
        ...stashed,
        input: JSON.stringify(
          webSearchCallItem(stashed, pending.partId, part.results).action,
        ),
      })
    }
    return
  }
  const itemId = partWireItemId(part, current.partId, responseId, current.index)
  itemIds.set(current.partId, itemId)
  const item = addedItem(part, itemId)
  if (item)
    yield event("response.output_item.added", {
      response_id: responseId,
      output_index: current.index,
      item,
    })
}

/**
 * The terminal snapshot as the same items the stream announced — one item
 * per part, lifecycle ids, search results folded into the call — because
 * `encodeResponsesResult` over all parts merges adjacent text and
 * re-derives indexes: a two-block messages turn would stream `first` and
 * `second` as separate items, then complete with one merged `firstsecond`
 * under a shifted id, and the next turn's transcript would replay a history
 * the client never saw in that shape.
 */
function buildResponsesTerminalOutput(input: {
  parts: Map<number, IRPart>
  finalizedItems: Map<number, Record<string, unknown>>
  indexToPartId: Map<number, string>
  itemIds: Map<string, string>
  responseId: string
  model: string
  source: ResultIR["source"]
  request?: RequestIR | ResponsesPayload
}): Array<Record<string, unknown>> {
  const {
    parts,
    finalizedItems,
    indexToPartId,
    itemIds,
    responseId,
    model,
    source,
    request,
  } = input
  const resultsByCallId = new Map<string, Array<IRWebSearchResult>>()
  for (const part of parts.values())
    if (part.type === "web_search_result")
      resultsByCallId.set(part.toolUseId, part.results)
  const output: Array<Record<string, unknown>> = []
  for (const [index, part] of [...parts.entries()].sort(([a], [b]) => a - b)) {
    if (part.type === "web_search_result") continue
    const partId = indexToPartId.get(index) ?? part.id ?? `item_${index}`
    if (part.type === "server_tool_use") {
      // Re-derive from the (possibly result-merged) part: the streamed
      // `done` fired before the results were folded in.
      output.push(
        webSearchCallItem(
          part,
          partId,
          part.id ? resultsByCallId.get(part.id) : undefined,
        ),
      )
      continue
    }
    // Reuse the item the client already saw as `output_item.done` — same
    // object, same lifecycle id, no second parse of the arguments.
    const done = finalizedItems.get(index)
    if (done) {
      output.push(done)
      continue
    }
    const item = encodeResponsesResult(
      { id: responseId, model, source, parts: [part] },
      request,
    ).output?.[0]
    if (item) output.push({ ...item, id: itemIds.get(partId) ?? partId })
  }
  return output
}

/** Encode IR events incrementally, retaining the final Responses snapshot. */
export async function* encodeResponsesStream(
  stream: AsyncIterable<StreamEvent>,
  request?: RequestIR | ResponsesPayload,
  translatedResponseId?: string,
): AsyncIterable<CopilotStreamEventLike> {
  const parts = new Map<number, IRPart>()
  const customInputs = new Map<number, CustomToolInputDecoder>()
  // Minted so a turn whose upstream names no id still gets one of its own;
  // every event of the turn then carries it.
  const mintedId = translatedResponseId ?? `resp_${randomUUID()}`
  let responseId = mintedId
  let model = request?.model ?? "unknown"
  let source: ResultIR["source"] = { wire: "responses" }
  let createdAt: number | undefined
  let usage: IRUsage | undefined
  let started = false
  const search: ResponsesSearchCallState = {}
  const itemIds = new Map<string, string>()
  const indexToPartId = new Map<number, string>()
  const finalizedItems = new Map<number, Record<string, unknown>>()
  const terminalOutput = (): Array<Record<string, unknown>> =>
    buildResponsesTerminalOutput({
      parts,
      finalizedItems,
      indexToPartId,
      itemIds,
      responseId,
      model,
      source,
      request,
    })
  const customInputDelta = (
    index: number,
    partId: string,
    input: string,
  ): CopilotStreamEventLike | undefined => {
    const sent = customInputs.get(index)?.value ?? ""
    if (!input.startsWith(sent))
      throw new Error("Custom tool input changed after being streamed")
    if (input.length === sent.length) return undefined
    return event("response.custom_tool_call_input.delta", {
      response_id: responseId,
      output_index: index,
      item_id: partId,
      delta: input.slice(sent.length),
    })
  }
  const start = (): CopilotStreamEventLike =>
    event("response.created", {
      response: {
        id: responseId,
        object: "response",
        model,
        status: "in_progress",
        output: [],
        created_at: createdAt ?? Math.floor(Date.now() / 1000),
      },
    })
  const failure = (
    error: Extract<StreamEvent, { type: "error" }>["error"],
  ): CopilotStreamEventLike =>
    usage ?
      event("response.failed", {
        response: {
          ...encodeResponsesResult(
            {
              id: responseId,
              model,
              source,
              parts: [],
              usage,
              status: "failed",
            },
            request,
          ),
          error,
        },
      })
    : event("error", { error })
  try {
    for await (const current of stream) {
      if (current.type === "error") {
        yield failure(current.error)
        return
      }
      if (current.type === "message_start") {
        if (!started && !translatedResponseId)
          responseId = current.id || mintedId
        model = current.model
        source = current.source
        createdAt = current.createdAt
        if (!started) {
          started = true
          yield start()
        }
        continue
      }
      if (!started) {
        started = true
        yield start()
      }
      if (current.type === "heartbeat") {
        yield event("response.in_progress", {
          response: {
            id: responseId,
            object: "response",
            model,
            status: "in_progress",
            output: [],
            created_at: createdAt ?? Math.floor(Date.now() / 1000),
          },
        })
        continue
      }
      if (current.type === "part_start") {
        indexToPartId.set(current.index, current.partId)
        yield* responsesPartStartEvents({
          current,
          request,
          parts,
          itemIds,
          responseId,
          search,
        })
        continue
      }
      if (current.type === "part_delta") {
        const part = parts.get(current.index)
        if (part) parts.set(current.index, updatePart(part, current))
        const itemId = itemIds.get(current.partId) ?? current.partId
        if (current.delta.type === "text")
          yield event("response.output_text.delta", {
            response_id: responseId,
            item_id: itemId,
            output_index: current.index,
            content_index: 0,
            delta: current.delta.text,
          })
        else if (current.delta.type === "thinking")
          yield event("response.reasoning_summary_text.delta", {
            response_id: responseId,
            item_id: itemId,
            output_index: current.index,
            summary_index: 0,
            delta: current.delta.text,
          })
        else if (
          current.delta.type === "tool_arguments"
          && part?.type === "tool_call"
          && part.responsesType === "custom"
        ) {
          let decoder = customInputs.get(current.index)
          let incoming = current.delta.text
          if (!decoder) {
            decoder = new CustomToolInputDecoder()
            customInputs.set(current.index, decoder)
            incoming = part.arguments + incoming
          }
          const delta = decoder.push(incoming)
          if (delta)
            yield event("response.custom_tool_call_input.delta", {
              response_id: responseId,
              output_index: current.index,
              item_id: itemId,
              delta,
            })
        } else if (
          current.delta.type === "tool_arguments"
          // Tool search has no argument delta event; its object goes in done.
          && !(part?.type === "tool_call" && part.responsesType)
        )
          yield event("response.function_call_arguments.delta", {
            response_id: responseId,
            output_index: current.index,
            item_id: itemId,
            delta: current.delta.text,
          })
        continue
      }
      if (current.type === "part_end") {
        // A search call's `done` waits for its result part (see above).
        if (search.pending && search.pending.index === current.index) continue
        let part = parts.get(current.index)
        if (part?.type === "tool_call" && part.responsesType === "custom") {
          const decoder = customInputs.get(current.index)
          const parsedInput = customToolInput(part.arguments)
          // A truncated or malformed upstream argument can no longer be parsed
          // as the JSON wrapper; keep the prefix already streamed to the client
          // instead of throwing after partial deltas were sent.
          const finalInput =
            (
              decoder
              && decoder.value.length > 0
              && !parsedInput.startsWith(decoder.value)
            ) ?
              decoder.value
            : parsedInput
          if (finalInput !== parsedInput) {
            part = { ...part, arguments: customToolArguments(finalInput) }
            parts.set(current.index, part)
          }
          const itemId = itemIds.get(current.partId) ?? current.partId
          const delta = customInputDelta(current.index, itemId, finalInput)
          if (delta) yield delta
          yield event("response.custom_tool_call_input.done", {
            response_id: responseId,
            output_index: current.index,
            item_id: itemId,
            input: finalInput,
          })
          customInputs.delete(current.index)
        }
        const item =
          part ?
            encodeResponsesResult({
              id: responseId,
              model,
              source,
              parts: [part],
            }).output?.[0]
          : undefined
        if (item) {
          const doneItem = {
            ...item,
            id: itemIds.get(current.partId) ?? current.partId,
          }
          // The terminal snapshot reuses this exact item, so the client and
          // the next-turn transcript see one item per part either way. The
          // lifecycle id map is kept for the same reason (bounded by parts).
          finalizedItems.set(current.index, doneItem)
          yield event("response.output_item.done", {
            response_id: responseId,
            output_index: current.index,
            item: doneItem,
          })
        }
        continue
      }
      if (current.type === "usage") {
        usage = mergeUsage(usage, current.usage)
        continue
      }
      if (current.type === "message_end") {
        const pendingDone = responsesFlushPendingSearchCall(
          parts,
          responseId,
          search,
        )
        if (pendingDone) yield pendingDone
        const result: ResultIR = {
          id: responseId,
          model,
          source,
          parts: [...parts.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, part]) => part),
          usage,
          stop: current.stop,
          status: current.status,
          createdAt,
        }
        const response = encodeResponsesResult(result, request)
        yield event(`response.${response.status ?? "completed"}`, {
          response: { ...response, output: terminalOutput() },
        })
        return
      }
    }
  } catch (error) {
    yield failure({
      type: "api_error",
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }
  if (started) {
    const result: ResultIR = {
      id: responseId,
      model,
      source,
      parts: [...parts.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, part]) => part),
      usage,
      stop: { reason: "incomplete", raw: "upstream_stream_ended" },
      status: "incomplete",
      createdAt,
    }
    yield event("response.incomplete", {
      response: {
        ...encodeResponsesResult(result, request),
        output: terminalOutput(),
      },
    })
  }
}
