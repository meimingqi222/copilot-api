import type { ProtobufNode } from "./protobuf"

import { parseMessage } from "./protobuf"

// ── Types ─────────────────────────────────────────────────────────────────────

type ChatStreamDelta =
  | { kind: "content"; text: string }
  | { kind: "reasoning_text"; text: string }
  | { kind: "reasoning_signature"; text: string }
  | { kind: "reasoning_signature_type"; text: string }
  | { kind: "tool_call_init"; callId: string; toolName: string }
  | { kind: "tool_call_args"; args: string; callId?: string }

export interface ChatStreamFrame {
  deltas: Array<ChatStreamDelta>
  /** text generation finished (a terminal field 5 stop reason arrived) */
  textDone: boolean
  /** tool call generation finished (field 5 = varint 10) */
  toolCallsDone: boolean
  /** raw upstream StopReason enum from field 5, when present */
  stopReason?: number
  /** upstream stop reason mapped from field 5 */
  finishReason?: "stop" | "length" | "content_filter"
  rawUsage?: WindsurfRawUsageSignals
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    cached_tokens: number
    cache_write_tokens?: number
    cache_read_tokens?: number
  }
}

// ── Frame text decoder ────────────────────────────────────────────────────────

// Shared decoders: constructing a TextDecoder per delta (~per token) adds
// measurable churn on long streams. "utf-8" is the canonical spelling Bun
// accepts without a ts-expect-error.
// oxlint-disable-next-line unicorn/text-encoding-identifier-case -- Bun 类型只接受 "utf-8"
const STRICT_FRAME_DECODER = new TextDecoder("utf-8", { fatal: true })
const LENIENT_FRAME_DECODER = new TextDecoder()

function decodeFrameText(raw: Uint8Array): string | undefined {
  try {
    return STRICT_FRAME_DECODER.decode(raw)
  } catch {
    return undefined
  }
}

// ── Float32 helper ────────────────────────────────────────────────────────────

// Shared scratch avoids a DataView allocation per usage value. Only field[28]
// usage frames reach here (rare), but the helper is still hot when they do.
const FLOAT_SCRATCH = new ArrayBuffer(4)
const FLOAT_VIEW = new DataView(FLOAT_SCRATCH)

function parseFloat32(raw: Uint8Array): number {
  if (raw.byteLength === 4) {
    FLOAT_VIEW.setUint8(0, raw[0] ?? 0)
    FLOAT_VIEW.setUint8(1, raw[1] ?? 0)
    FLOAT_VIEW.setUint8(2, raw[2] ?? 0)
    FLOAT_VIEW.setUint8(3, raw[3] ?? 0)
    return FLOAT_VIEW.getFloat32(0, true)
  }
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getFloat32(
    0,
    true,
  )
}

// ── Usage metadata parsers ────────────────────────────────────────────────────

function parseUsageFromMeta(
  nodes: Array<ProtobufNode>,
): ChatStreamFrame["usage"] | undefined {
  // ModelUsageStats (`GetChatMessageResponse.usage = field 7`), matching the
  // upstream exa.codeium_common_pb.ModelUsageStats definition:
  //   field[2] = input_tokens         (EXCLUDES cache, like field[28])
  //   field[3] = output_tokens
  //   field[4] = cache_write_tokens
  //   field[5] = cache_read_tokens
  //
  // The 2026-06-27 "align with real captures" commit remapped these to
  // 1/2/3 and dropped 4/5 on the false premise that field[28] supersedes
  // field[7]. field[28] is ResponseDimensionGroup (an unrelated message), so
  // that change silently discarded the real cache counters and depressed every
  // reported cache-hit rate. Keep the authoritative mapping.
  let inputTokens = 0
  let completionTokens = 0
  let cacheWriteTokens: number | undefined
  let cacheReadTokens: number | undefined
  for (const node of nodes) {
    if (node.wire !== 0 || node.varint === undefined) continue
    if (node.field === 2) inputTokens = node.varint
    else if (node.field === 3) completionTokens = node.varint
    else if (node.field === 4) cacheWriteTokens = node.varint
    else if (node.field === 5) cacheReadTokens = node.varint
  }
  if (
    inputTokens === 0
    && completionTokens === 0
    && cacheReadTokens === undefined
    && cacheWriteTokens === undefined
  ) {
    return undefined
  }
  // Windsurf's input_tokens excludes cache; expose OpenAI semantics where
  // prompt_tokens includes it (same conversion as mergeField28Usage).
  const cacheRead = cacheReadTokens ?? 0
  const cacheWrite = cacheWriteTokens ?? 0
  const promptTokens = inputTokens + cacheRead + cacheWrite
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    cached_tokens: cacheRead,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
  }
}

interface Field28TokenUsage {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
}

// field[28] "Token Usage" section contains three named metrics:
//   - "input_tokens"         (float32, real prompt size)
//   - "output_tokens"        (float32, real completion size)
//   - "cached_input_tokens"  (float32, KV cache hits)
// Earlier code only extracted cached_input_tokens and discarded the other
// two, which is why prompt_tokens showed as 0 for models that report usage
// exclusively via field[28] (e.g. Claude Haiku via Windsurf, and GLM-5-2
// when field[7] prompt_tokens is 0).
function findTokenUsageFromField28(
  sections: Array<ProtobufNode>,
): Field28TokenUsage {
  const result: Field28TokenUsage = {}
  for (const section of sections) {
    if (section.field !== 2 || !section.sub) continue

    const nameNode = section.sub.find((n) => n.field === 5)
    if (!nameNode?.raw) continue
    const name = LENIENT_FRAME_DECODER.decode(nameNode.raw)

    const valueBlock = section.sub.find((n) => n.field === 4)?.sub
    if (!valueBlock) continue
    const valueField = valueBlock.find((n) => n.field === 2 && n.wire === 5)
    if (!valueField?.raw) continue

    const value = parseFloat32(valueField.raw)
    switch (name) {
      case "input_tokens": {
        result.inputTokens = value
        break
      }
      case "output_tokens": {
        result.outputTokens = value
        break
      }
      case "cached_input_tokens": {
        result.cachedInputTokens = value
        break
      }
      default: {
        break
      }
    }
  }
  return result
}

function parseTokenUsageFromField28(
  nodes: Array<ProtobufNode>,
): Field28TokenUsage | undefined {
  for (const node of nodes) {
    if (node.field !== 28 || !node.sub) continue

    const title = node.sub.find((n) => n.field === 1)
    if (!title?.raw) continue
    const titleStr = LENIENT_FRAME_DECODER.decode(title.raw)
    if (!titleStr.includes("Token Usage")) continue

    return findTokenUsageFromField28(node.sub)
  }
  return undefined
}

// field[28] carries the authoritative full usage (input/output/cached).
// Windsurf semantics: input_tokens EXCLUDES cached_input_tokens (unlike
// OpenAI where prompt_tokens includes cached_tokens). Convert to OpenAI
// semantics here so downstream code (handler.ts prompt-cached subtraction,
// dashboard totalTokens) works correctly:
//   prompt_tokens (OpenAI) = input_tokens + cached_input_tokens
//   total_tokens           = prompt_tokens + completion_tokens (includes cache)
function mergeField28Usage(
  usage: ChatStreamFrame["usage"] | undefined,
  tokenUsage: Field28TokenUsage,
): ChatStreamFrame["usage"] | undefined {
  const inputTokens = Math.round(tokenUsage.inputTokens ?? 0)
  const outputTokens = Math.round(tokenUsage.outputTokens ?? 0)
  const cachedTokens = Math.round(tokenUsage.cachedInputTokens ?? 0)

  // Only apply if we got at least one meaningful value or input_tokens was present
  const hasValue =
    inputTokens > 0
    || outputTokens > 0
    || cachedTokens > 0
    || tokenUsage.inputTokens !== undefined
  if (!hasValue) return usage

  // OpenAI-semantic prompt_tokens = non-cached input + cached input
  const promptTokensOpenAI = inputTokens + cachedTokens

  if (!usage) {
    return {
      prompt_tokens: promptTokensOpenAI,
      completion_tokens: outputTokens,
      total_tokens: promptTokensOpenAI + outputTokens,
      cached_tokens: cachedTokens,
      cache_read_tokens: cachedTokens,
    }
  }

  if (tokenUsage.inputTokens !== undefined) {
    usage.prompt_tokens = promptTokensOpenAI
  }
  if (tokenUsage.outputTokens !== undefined) {
    usage.completion_tokens = outputTokens
  }
  if (tokenUsage.cachedInputTokens !== undefined) {
    usage.cached_tokens = Math.max(usage.cached_tokens, cachedTokens)
    usage.cache_read_tokens = Math.max(
      usage.cache_read_tokens ?? 0,
      cachedTokens,
    )
  }
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
  return usage
}

// ── Tool call delta parsing ───────────────────────────────────────────────────

function parseToolCallDelta(sub: Array<ProtobufNode>): Array<ChatStreamDelta> {
  const deltas: Array<ChatStreamDelta> = []
  const f1 = sub.find((n) => n.field === 1 && n.wire === 2)
  const f2 = sub.find((n) => n.field === 2 && n.wire === 2)
  const f3 = sub.find((n) => n.field === 3 && n.wire === 2)
  const callId = f1?.raw ? decodeFrameText(f1.raw) : undefined
  const toolName = f2?.raw ? decodeFrameText(f2.raw) : undefined

  if (callId && toolName) {
    deltas.push({ kind: "tool_call_init", callId, toolName })
  }
  if (f3?.raw) {
    const args = decodeFrameText(f3.raw)
    if (args) deltas.push({ kind: "tool_call_args", args, callId })
  }

  return deltas
}

// ── Full frame parser ─────────────────────────────────────────────────────────

export function parseChatStreamFrame(frame: Uint8Array): ChatStreamFrame {
  // Response text fields can be large strings, not nested protobuf messages.
  // Parse only the top level here and descend explicitly for known message
  // fields to avoid building an object tree for arbitrary text bytes.
  const nodes = parseMessage(frame, 0, 0)
  const deltas: Array<ChatStreamDelta> = []
  let textDone = false
  let toolCallsDone = false
  let stopReason: number | undefined
  let finishReason: ChatStreamFrame["finishReason"]
  let rawUsage: WindsurfRawUsageSignals | undefined
  let usage: ChatStreamFrame["usage"] | undefined

  for (const node of nodes) {
    if (node.field === 3 && node.wire === 2 && node.raw) {
      const text = decodeFrameText(node.raw)
      if (text) deltas.push({ kind: "content", text })
      continue
    }

    if (node.field === 9 && node.wire === 2 && node.raw) {
      const text = decodeFrameText(node.raw)
      if (text) deltas.push({ kind: "reasoning_text", text })
      continue
    }

    if (node.field === 10 && node.wire === 2 && node.raw) {
      const signature = decodeFrameText(node.raw)
      if (signature) {
        deltas.push({ kind: "reasoning_signature", text: signature })
      }
      continue
    }

    if (node.field === 21 && node.wire === 2 && node.raw) {
      const text = decodeFrameText(node.raw)
      if (text) deltas.push({ kind: "reasoning_signature_type", text })
      continue
    }

    if (node.field === 6 && node.wire === 2 && node.raw) {
      const sub = parseMessage(node.raw, 0, 0)
      deltas.push(...parseToolCallDelta(sub))
      continue
    }

    if (node.field === 5 && node.wire === 0) {
      const reason = node.varint ?? 0
      stopReason = reason
      // exa.codeium_common_pb.StopReason (pinned by oh-my-pi's Devin proto):
      // only 2/4/6/7/8/12 are genuine model stops. 1/3/5/9 truncate the answer
      // and must not be reported as a normal stop; 10 ends a tool call; 11 is
      // a content filter; 13 is an upstream error surfaced by the consumer.
      switch (reason) {
        case 0: // STOP_REASON_UNSPECIFIED
        case 2: // STOP_REASON_STOP_PATTERN
        case 4: // STOP_REASON_MIN_LOG_PROB
        case 6: // STOP_REASON_EXIT_SCOPE
        case 7: // STOP_REASON_NONFINITE_LOGIT_OR_PROB
        case 8: // STOP_REASON_FIRST_NON_WHITESPACE_LINE
        case 12: {
          // STOP_REASON_NON_INSERTION
          textDone = true
          finishReason = "stop"
          break
        }
        case 1: // STOP_REASON_INCOMPLETE
        case 3: // STOP_REASON_MAX_TOKENS
        case 5: // STOP_REASON_MAX_NEWLINES
        case 9: {
          // STOP_REASON_PARTIAL
          textDone = true
          finishReason = "length"
          break
        }
        case 10: {
          // STOP_REASON_FUNCTION_CALL
          toolCallsDone = true
          break
        }
        case 11: {
          // STOP_REASON_CONTENT_FILTER
          textDone = true
          finishReason = "content_filter"
          break
        }
        case 13: // STOP_REASON_ERROR
        default: {
          break
        }
      }
      continue
    }

    if (node.field === 7 && node.wire === 2 && node.raw) {
      const field7Nodes = parseMessage(node.raw, 0, 0)
      const field7 = readField7Varints(field7Nodes)
      if (field7) {
        rawUsage = mergeRawUsageSignals(rawUsage, { field7 })
      }
      const metaUsage = parseUsageFromMeta(field7Nodes)
      if (metaUsage) {
        if (usage) {
          // Merge, never discard: field[7] carries the cache counters and the
          // old spread-then-restore threw them away whenever another usage
          // frame (e.g. field[28]) had already created `usage`.
          const prevCached = usage.cached_tokens
          const prevCacheRead = usage.cache_read_tokens
          const prevCacheWrite = usage.cache_write_tokens
          usage = { ...usage, ...metaUsage }
          usage.cached_tokens = Math.max(prevCached, metaUsage.cached_tokens)
          usage.cache_read_tokens = Math.max(
            prevCacheRead ?? 0,
            metaUsage.cache_read_tokens ?? 0,
          )
          if (
            prevCacheWrite !== undefined
            || metaUsage.cache_write_tokens !== undefined
          ) {
            usage.cache_write_tokens = Math.max(
              prevCacheWrite ?? 0,
              metaUsage.cache_write_tokens ?? 0,
            )
          }
          usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
        } else {
          usage = metaUsage
        }
      }
      continue
    }

    if (node.field === 33 && node.wire === 0 && node.varint !== undefined) {
      rawUsage = mergeRawUsageSignals(rawUsage, { field33: node.varint })
      // field[33] = KV cache hits (large value, e.g. 50654). This IS the real
      // cache_read_tokens. Must set it on creation, otherwise cross-frame merge
      // in create-chat-completions.ts would only see `cached_tokens` and lose
      // the value when chunk-builders.ts prefers `cache_read_tokens`.
      if (!usage) {
        usage = {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          cached_tokens: node.varint,
          cache_read_tokens: node.varint,
        }
      } else {
        usage.cache_read_tokens = (usage.cache_read_tokens ?? 0) + node.varint
        usage.cached_tokens = Math.max(usage.cached_tokens, node.varint)
      }
      continue
    }

    if (node.field === 28 && node.wire === 2 && node.raw) {
      const field28Nodes = parseMessage(node.raw, 0, 6)
      const tokenUsage = parseTokenUsageFromField28([
        { field: 28, wire: 2, sub: field28Nodes },
      ])
      if (tokenUsage) {
        rawUsage = mergeRawUsageSignals(rawUsage, {
          field28: {
            inputTokens: tokenUsage.inputTokens,
            outputTokens: tokenUsage.outputTokens,
            cachedInputTokens: tokenUsage.cachedInputTokens,
          },
        })
        usage = mergeField28Usage(usage, tokenUsage)
      }
    }
  }

  return {
    deltas,
    textDone,
    toolCallsDone,
    ...(stopReason !== undefined && { stopReason }),
    finishReason,
    rawUsage,
    usage,
  }
}

// ── Raw usage signals (cache debug) ───────────────────────────────────────────

export interface WindsurfRawUsageSignals {
  field7?: { f1?: number; f2?: number; f3?: number }
  field33?: number
  field28?: {
    inputTokens?: number
    outputTokens?: number
    cachedInputTokens?: number
  }
}

function readField7Varints(
  sub: Array<ProtobufNode>,
): WindsurfRawUsageSignals["field7"] | undefined {
  const out: NonNullable<WindsurfRawUsageSignals["field7"]> = {}
  for (const node of sub) {
    if (node.wire !== 0 || node.varint === undefined) continue
    if (node.field === 1) out.f1 = node.varint
    if (node.field === 2) out.f2 = node.varint
    if (node.field === 3) out.f3 = node.varint
  }
  if (out.f1 === undefined && out.f2 === undefined && out.f3 === undefined) {
    return undefined
  }
  return out
}

/** Extract unmerged protobuf usage fields for cache diagnostics. */
export function extractRawUsageSignals(
  frame: Uint8Array,
): WindsurfRawUsageSignals | undefined {
  const nodes = parseMessage(frame, 0, 0)
  const signals: WindsurfRawUsageSignals = {}
  let hasSignal = false

  for (const node of nodes) {
    if (node.field === 7 && node.wire === 2 && node.raw) {
      const field7 = readField7Varints(parseMessage(node.raw, 0, 0))
      if (field7) {
        signals.field7 = field7
        hasSignal = true
      }
    }
    if (node.field === 33 && node.wire === 0 && node.varint !== undefined) {
      signals.field33 = node.varint
      hasSignal = true
    }
    if (node.field === 28 && node.wire === 2 && node.raw) {
      const field28Nodes = parseMessage(node.raw, 0, 6)
      const tokenUsage = parseTokenUsageFromField28([
        { field: 28, wire: 2, sub: field28Nodes },
      ])
      if (tokenUsage) {
        signals.field28 = {
          inputTokens: tokenUsage.inputTokens,
          outputTokens: tokenUsage.outputTokens,
          cachedInputTokens: tokenUsage.cachedInputTokens,
        }
        hasSignal = true
      }
    }
  }

  return hasSignal ? signals : undefined
}

export function mergeRawUsageSignals(
  prev: WindsurfRawUsageSignals | undefined,
  next: WindsurfRawUsageSignals,
): WindsurfRawUsageSignals {
  if (!prev) return { ...next }

  const merged: WindsurfRawUsageSignals = { ...prev }

  if (next.field7) {
    merged.field7 = { ...merged.field7, ...next.field7 }
  }
  if (next.field33 !== undefined) {
    merged.field33 = Math.max(merged.field33 ?? 0, next.field33)
  }
  if (next.field28) {
    merged.field28 = { ...merged.field28, ...next.field28 }
    if (
      next.field28.cachedInputTokens !== undefined
      && merged.field28.cachedInputTokens !== undefined
    ) {
      merged.field28.cachedInputTokens = Math.max(
        merged.field28.cachedInputTokens,
        next.field28.cachedInputTokens,
      )
    }
  }

  return merged
}

// ── Error frame detection ─────────────────────────────────────────────────────

function isWindsurfJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09
}

interface WindsurfFrameErrorParts {
  code?: string
  message: string
  combined: string
}

/**
 * Single-decode error parser. Normal content frames are protobuf binary whose
 * first byte is a field tag (e.g. 0x1A), never `{`, so the leading-byte check
 * returns before any copy/decode. Previously every frame paid a
 * `Buffer.from(frame).toString()` just to discover it was not JSON.
 */
export function parseWindsurfFrameErrorParts(
  frame: Uint8Array,
): WindsurfFrameErrorParts | undefined {
  let start = 0
  while (start < frame.length && isWindsurfJsonWhitespace(frame[start] ?? 0)) {
    start += 1
  }
  if (start >= frame.length || frame[start] !== 0x7b) return undefined
  // Byte 0x7B always decodes to `{` and `trim` never strips it, so a
  // `startsWith("{")` re-check after decoding would be redundant.
  let text: string
  try {
    text = LENIENT_FRAME_DECODER.decode(
      start === 0 ? frame : frame.subarray(start),
    ).trim()
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: string; message?: string }
    }
    if (!parsed.error) return undefined
    const combined =
      parsed.error.code ?
        `${parsed.error.code}: ${parsed.error.message ?? "unknown error"}`
      : parsed.error.message
    if (!combined) return undefined
    return {
      ...(parsed.error.code ? { code: parsed.error.code } : {}),
      message: parsed.error.message ?? combined,
      combined,
    }
  } catch {
    return undefined
  }
}
