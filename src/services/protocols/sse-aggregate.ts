/**
 * OpenAI 兼容 SSE 聚合工具。
 *
 * 部分上游（CodeBuddy、LobsterAI 等）后端**只支持流式**，即便客户端请求
 * `stream: false` 也会返回 SSE。适配器统一强制 `stream: true` 上游，再在
 * 客户端要非流式时把整条流聚合成一个 `ChatCompletionResponse`。
 *
 * 从 codebuddy-native.ts 提取，供多个适配器共用（行为保持不变）。
 */

import { randomUUID } from "node:crypto"

import type {
  ChatCompletionReasoningDetail,
  ChatCompletionResponse,
  ContentPart,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import type { IRPart, ResultIR, StreamEvent } from "~/services/ir/types"

import { normalizeMessagesStream } from "~/services/protocols/anthropic/normalize-stream"
import { HTTPError } from "~/lib/error"
import {
  extractReasoningBlockText,
  extractReasoningPartsText,
  extractReasoningTextAlias,
} from "~/lib/thinking"
import { mergeUsage } from "~/services/ir/usage"

interface AggregatedToolCall {
  index: number
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

interface AggregatedChoice {
  index: number
  content: string
  /** Non-text content parts (image_url / file) that arrived as an array. */
  contentParts: Array<ContentPart>
  reasoning_content: string
  reasoning_details: Array<ChatCompletionReasoningDetail>
  role: "assistant"
  tool_calls: Map<number, AggregatedToolCall>
  finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null
}

export interface SseChunk {
  id?: string
  created?: number
  model?: string
  choices?: Array<{
    index: number
    delta?: {
      content?: string | Array<ContentPart> | null
      reasoning_content?: string | null
      // Upstreams disagree on the reasoning spelling (Windsurf
      // `reasoning_text`, OpenRouter `reasoning`, …). The aggregator funnels
      // every spelling through the shared alias chain so a non-streaming
      // client never silently loses the thinking when the upstream does not
      // use `reasoning_content`.
      reasoning_text?: string | null
      reasoning?: string | null
      thinking?: string | null
      reasoning_details?: Array<ChatCompletionReasoningDetail> | null
      images?: Array<Extract<ContentPart, { type: "image_url" }>>
      role?: string
      tool_calls?: Array<{
        index: number
        id?: string
        type?: "function"
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: ChatCompletionResponse["usage"]
}

/** 把单个 tool_call delta 合并到按 index 索引的聚合 Map 中。 */
function mergeToolCallDelta(
  toolCalls: Map<number, AggregatedToolCall>,
  tc: NonNullable<
    NonNullable<NonNullable<SseChunk["choices"]>[number]["delta"]>["tool_calls"]
  >[number],
): void {
  const tcIdx = tc.index
  if (!Number.isSafeInteger(tcIdx) || tcIdx < 0) return
  let existing = toolCalls.get(tcIdx)
  if (!existing) {
    existing = {
      index: tcIdx,
      id: tc.id ?? "",
      type: "function",
      function: { name: "", arguments: "" },
    }
    toolCalls.set(tcIdx, existing)
  }
  // name 每个 index 只出现一次是 OpenAI 官方流形态；上游若在每个分片重复
  // 带 name，+= 会拼成 "BashBash"（workbuddy2api issue #82 同款坑）。
  // 覆盖语义对「重复同名」与「首片带名」都正确。
  if (tc.function?.name) existing.function.name = tc.function.name
  if (tc.function?.arguments)
    existing.function.arguments += tc.function.arguments
}

/**
 * 按上游 index 排序并输出紧凑数组。Map 避免异常的大 index 创建超长稀疏
 * 数组并在最终聚合时触发超大线性扫描。
 */
function compactToolCalls(
  toolCalls: Map<number, AggregatedToolCall>,
): Array<AggregatedToolCall> | undefined {
  const compacted = Array.from(toolCalls.values()).sort(
    (left, right) => left.index - right.index,
  )
  return compacted.length > 0 ? compacted : undefined
}

/**
 * 判定工具参数字符串是否因流截断而残缺（区别于「该工具本就无参数」）：
 * 空串/纯空白是合法无参工具；能解析（任何合法 JSON）不判截断；
 * 非空但解析失败才是截断。
 */
function isTruncatedArguments(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === "") return false
  try {
    JSON.parse(trimmed)
    return false
  } catch {
    return true
  }
}

/**
 * 流被截断（finish_reason=="length" 或上游 EOF 未发 [DONE]）时，tool_call
 * 的 arguments 可能只剩半截 JSON，脏参数会让客户端解析卡死会话。
 * 丢弃残缺调用而非补成 {} 伪造合法外观。
 */
function dropTruncatedToolCalls(
  calls: Array<AggregatedToolCall>,
): Array<AggregatedToolCall> {
  return calls.filter((call) => !isTruncatedArguments(call.function.arguments))
}

/**
 * OpenAI 非流式 usage 必含 total_tokens。上游末帧可能只发
 * prompt_tokens + completion_tokens，补齐 total 供严格 schema 客户端使用；
 * 单边有值或已有 total 时不臆造。
 */
function ensureUsageTotal(
  usage: NonNullable<ChatCompletionResponse["usage"]>,
): NonNullable<ChatCompletionResponse["usage"]> {
  if (usage.total_tokens != null) return usage
  const { prompt_tokens: pt, completion_tokens: ct } = usage
  if (typeof pt !== "number" || typeof ct !== "number") return usage
  return { ...usage, total_tokens: pt + ct }
}

/** Flatten typed content parts, keeping visible parts that a string cannot hold. */
function mergeContentDelta(
  agg: AggregatedChoice,
  content: NonNullable<
    NonNullable<NonNullable<SseChunk["choices"]>[number]["delta"]>["content"]
  >,
): void {
  if (typeof content === "string") {
    agg.content += content
    return
  }
  for (const raw of content) {
    if (raw.type === "text" || raw.type === "output_text") {
      const text = typeof raw.text === "string" ? raw.text : ""
      agg.content += text
      continue
    }
    if (raw.type === "reasoning" || raw.type === "thinking") continue
    agg.contentParts.push(raw)
  }
}

/** Append `reasoning_details` blocks without collapsing their signatures. */
function mergeReasoningDetails(
  agg: AggregatedChoice,
  details: Array<ChatCompletionReasoningDetail> | null | undefined,
): void {
  for (const detail of details ?? []) {
    const text = extractReasoningBlockText(detail)
    const previous = agg.reasoning_details.at(-1)
    // A provider that repeats the same signed block per frame must not grow
    // the array; an identical block is a snapshot of the one already kept.
    if (
      previous
      && detail.signature
      && previous.signature === detail.signature
      && extractReasoningBlockText(previous) === text
    )
      continue
    agg.reasoning_details.push(detail)
  }
}

/** 把单个 choice delta 合并到聚合 choices map 中。 */
function mergeChoiceDelta(
  choices: Map<number, AggregatedChoice>,
  choice: NonNullable<SseChunk["choices"]>[number],
): void {
  const idx = choice.index
  let agg = choices.get(idx)
  if (!agg) {
    agg = {
      index: idx,
      content: "",
      contentParts: [],
      reasoning_content: "",
      reasoning_details: [],
      role: "assistant",
      tool_calls: new Map(),
      finish_reason: null,
    }
    choices.set(idx, agg)
  }
  const delta = choice.delta
  if (delta?.content) mergeContentDelta(agg, delta.content)
  for (const image of delta?.images ?? []) agg.contentParts.push(image)
  // Must match `routes/chat-completions/normalize.ts` exactly: canonical
  // `reasoning_content` wins over the aliases, and an empty string under
  // either spelling falls through to the one that holds the text. Reading the
  // alias chain first (which leads with `reasoning_text`) would make the
  // non-streaming aggregation disagree with the streaming path whenever an
  // upstream emits both spellings non-empty.
  const reasoning =
    delta
    && (delta.reasoning_content
      || extractReasoningTextAlias(delta)
      || extractReasoningPartsText(delta.content))
  if (reasoning) agg.reasoning_content += reasoning
  // A typed content part can carry its own signature (OpenRouter/Mistral
  // shaped chunks); keep it as a reasoning_details block beside the text.
  if (Array.isArray(delta?.content)) {
    const signed = delta.content.flatMap((part) =>
      (
        (part.type === "reasoning" || part.type === "thinking")
        && part.signature
      ) ?
        [
          {
            type: "reasoning.text",
            text: extractReasoningBlockText(part) ?? "",
            signature: part.signature,
          },
        ]
      : [],
    )
    if (signed.length > 0)
      mergeReasoningDetails(agg, signed as Array<ChatCompletionReasoningDetail>)
  }
  mergeReasoningDetails(agg, delta?.reasoning_details)
  if (delta?.tool_calls?.length) {
    for (const tc of delta.tool_calls) mergeToolCallDelta(agg.tool_calls, tc)
  }
  if (choice.finish_reason) {
    agg.finish_reason =
      choice.finish_reason as AggregatedChoice["finish_reason"]
  }
}

/**
 * 把 SSE 流聚合为单个 `ChatCompletionResponse`。
 * `model` 用于结果中的 model 字段（上游 chunk 的 model 可能缺失）。
 */
export function aggregateSseToResponse(
  stream: AsyncIterable<CopilotStreamEvent>,
  model: string,
): Promise<ChatCompletionResponse> {
  return new Promise((resolve, reject) => {
    const choices = new Map<number, AggregatedChoice>()
    let id = ""
    let created = 0
    let usage: ChatCompletionResponse["usage"]
    let sawDone = false
    ;(async () => {
      for await (const event of stream) {
        if (event.data === "[DONE]") {
          sawDone = true
          continue
        }
        if (!event.data) continue
        let chunk: SseChunk
        try {
          chunk = JSON.parse(event.data) as SseChunk
        } catch {
          continue // 忽略无法解析的 chunk
        }
        if (chunk.id) id = chunk.id
        if (chunk.created) created = chunk.created
        if (chunk.usage) usage = chunk.usage
        if (!chunk.choices) continue
        for (const choice of chunk.choices) mergeChoiceDelta(choices, choice)
      }

      const choiceList = Array.from(choices.values()).sort(
        (a, b) => a.index - b.index,
      )
      resolve({
        id: id || randomUUID(),
        object: "chat.completion",
        created: created || Math.floor(Date.now() / 1000),
        model,
        choices: choiceList.map((c) => {
          // 流被截断（length 或 EOF 无 [DONE]）时丢弃残缺 arguments 的调用。
          const truncated = c.finish_reason === "length" || !sawDone
          let toolCalls = compactToolCalls(c.tool_calls)
          if (truncated && toolCalls) {
            toolCalls = dropTruncatedToolCalls(toolCalls)
            if (toolCalls.length === 0) toolCalls = undefined
          }
          const visibleContent =
            c.contentParts.length === 0 ?
              c.content || null
            : [
                ...(c.content ?
                  [{ type: "text" as const, text: c.content }]
                : []),
                ...c.contentParts,
              ]
          return {
            index: c.index,
            message: {
              role: c.role,
              content: visibleContent,
              ...(c.reasoning_content && {
                reasoning_content: c.reasoning_content,
              }),
              ...(c.reasoning_details.length > 0 && {
                reasoning_details: c.reasoning_details,
              }),
              tool_calls: toolCalls,
            },
            logprobs: null,
            finish_reason: c.finish_reason ?? "stop",
          }
        }),
        usage: usage ? ensureUsageTotal(usage) : usage,
      })
    })().catch(reject)
  })
}

/** Aggregate a translated non-streaming reply without flattening its block order. */
export async function aggregateTranslatedStream(
  stream: AsyncIterable<StreamEvent>,
): Promise<ResultIR> {
  let result: ResultIR | undefined
  const parts = new Map<string, IRPart>()
  let usage: ResultIR["usage"]
  for await (const event of stream) {
    if (event.type === "message_start") {
      result = {
        id: event.id,
        model: event.model,
        source: event.source,
        createdAt: event.createdAt,
        parts: [],
      }
    } else if (event.type === "part_start") {
      const part = { ...event.part }
      parts.set(event.partId, part)
      result?.parts.push(part)
    } else if (event.type === "part_delta") {
      const part = parts.get(event.partId)
      const delta = event.delta
      if (
        (delta.type === "text" && part?.type === "text")
        || (delta.type === "thinking" && part?.type === "thinking")
      ) {
        part.text += delta.text
      } else if (delta.type === "signature") {
        if (part?.type === "thinking") {
          part.signature = (part.signature ?? "") + delta.text
          if (delta.issuer && !part.source.issuer)
            part.source = { ...part.source, issuer: delta.issuer }
        } else if (
          (part?.type === "text" || part?.type === "tool_call")
          && delta.by
        ) {
          const previous = part.signature
          const issuer = delta.issuer ?? previous?.issuer
          part.signature = {
            value: (previous?.value ?? "") + delta.text,
            by: previous?.by ?? delta.by,
            ...(issuer && { issuer }),
          }
        }
      } else if (delta.type === "sealed" && part?.type === "thinking") {
        part.sealed = delta.sealed
      } else if (delta.type === "tool_arguments") {
        if (part?.type === "tool_call") part.arguments += delta.text
        else if (part?.type === "server_tool_use") part.input += delta.text
      }
    } else if (event.type === "part_end") {
      const part = parts.get(event.partId)
      if (part?.type === "thinking" && part.signature)
        part.signedText = part.text
    } else if (event.type === "usage") {
      usage = mergeUsage(usage, event.usage)
    } else if (event.type === "message_end" && result) {
      result.stop = event.stop
      result.status = event.status
    } else if (event.type === "error") {
      const error = new HTTPError(
        event.error.message,
        new Response(null, { status: event.error.status ?? 502 }),
        JSON.stringify({ error: event.error }),
      )
      error.reportedUsage = usage
      throw error
    }
  }
  if (!result) throw new Error("Upstream stream ended without a message")
  // Match flat Chat aggregation: never invent {} for a truncated tool call.
  if (
    result.source.wire === "chat"
    && (result.stop?.reason === "max_tokens" || result.status === "incomplete")
  )
    result.parts = result.parts.filter(
      (part) =>
        part.type !== "tool_call" || !isTruncatedArguments(part.arguments),
    )
  result.usage = usage
  return result
}

interface AnthropicAgg {
  id?: string
  model?: string
  content: Array<Record<string, unknown>>
  stopReason?: string | null
  usage?: Record<string, unknown>
}

/**
 * 把 Anthropic Messages 流事件汇总成一个 Messages 响应（非流式客户端）。
 *
 * 供强制上游流式的 Messages 适配器（zed-native、river-native）共用：
 * 上游只给 SSE，客户端要非流式时在这里折叠回整包。
 */
export async function aggregateAnthropicStream(
  events: AsyncIterable<{ data?: string }>,
  model: string,
  fallbackId?: string,
): Promise<Record<string, unknown>> {
  const agg: AnthropicAgg = { content: [] }
  const blocks = new Map<number, Record<string, unknown>>()
  for await (const { data } of normalizeMessagesStream(events)) {
    if (!data) continue
    let ev: Record<string, unknown>
    try {
      ev = JSON.parse(data) as Record<string, unknown>
    } catch {
      continue
    }
    const type = ev.type
    if (type === "error") {
      // 与 detectAnthropicStreamError 对齐：流式路径靠它拦下 error 帧，
      // 非流式折叠若跳过这里，客户端会收到一条静默的空消息。
      const error = ev.error as
        | { message?: unknown; type?: unknown }
        | undefined
      const message =
        typeof error?.message === "string" ? error.message
        : typeof error?.type === "string" ? error.type
        : "upstream streaming error"
      throw new HTTPError(message, new Response(null, { status: 500 }), data)
    }
    if (type === "message_start") {
      const message = ev.message as Record<string, unknown> | undefined
      agg.id = typeof message?.id === "string" ? message.id : undefined
      agg.model = typeof message?.model === "string" ? message.model : undefined
      agg.usage = message?.usage as Record<string, unknown> | undefined
    } else if (type === "content_block_start") {
      const index = typeof ev.index === "number" ? ev.index : blocks.size
      blocks.set(index, { ...(ev.content_block as Record<string, unknown>) })
    } else if (type === "content_block_delta") {
      const index = typeof ev.index === "number" ? ev.index : 0
      const block = blocks.get(index)
      if (!block || !block.type) continue
      const delta = (ev.delta as Record<string, unknown>) ?? {}
      if (typeof delta.text === "string") {
        block.text = `${(block.text as string) ?? ""}${delta.text}`
      } else if (typeof delta.thinking === "string") {
        block.thinking = `${(block.thinking as string) ?? ""}${delta.thinking}`
      } else if (typeof delta.partial_json === "string") {
        const prefix = typeof block.input === "string" ? block.input : ""
        block.input = prefix + delta.partial_json
      } else if (typeof delta.signature === "string") {
        // 签名只在单个 signature_delta 里整段下发，不是增量文本，故直接赋值。
        // 漏掉它会让 stream:false 的 thinking 块不带签名。
        block.signature = delta.signature
      }
    } else if (type === "message_delta") {
      const delta = ev.delta as Record<string, unknown> | undefined
      if (delta && "stop_reason" in delta) {
        agg.stopReason = delta.stop_reason as string | null
      }
      if (ev.usage) agg.usage = { ...agg.usage, ...(ev.usage as object) }
    }
  }
  for (const [index, block] of [...blocks.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    void index
    if (typeof block.input === "string") {
      try {
        block.input = block.input === "" ? {} : JSON.parse(block.input)
      } catch {
        throw new HTTPError(
          "Invalid Messages tool arguments",
          new Response(null, { status: 502 }),
        )
      }
    }
    agg.content.push(block)
  }
  return {
    id: agg.id ?? fallbackId ?? `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: agg.model ?? model,
    content: agg.content,
    stop_reason: agg.stopReason ?? "end_turn",
    stop_sequence: null,
    usage: agg.usage ?? { input_tokens: 0, output_tokens: 0 },
  }
}
