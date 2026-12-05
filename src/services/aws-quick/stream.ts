// Quick turn events → Chat Completions chunks, after magpie-aws-quick's
// lib/handler.mjs (MIT, see MAGPIE-AWS-QUICK-LICENSE).
import { randomUUID } from "node:crypto"

import type {
  ChatCompletionChunk,
  CopilotStreamEvent,
} from "~/services/protocols/chat/types"
import { QuickError, type QuickEvent } from "~/services/aws-quick/socket"
import type { QuickReply, QuickThreadEntry } from "~/services/aws-quick/threads"
import {
  argumentProblems,
  createHonestJsonParser,
  createSourcesStripper,
  type ParsedCall,
} from "~/services/aws-quick/tools"

type Usage = NonNullable<ChatCompletionChunk["usage"]>
type Delta = ChatCompletionChunk["choices"][number]["delta"]

/** No client has this tool: a placeholder call for a request that never ran. */
export const INVALID_CALL_TOOL = "aws_quick_invalid_tool_call"

const USAGE_LIMIT_SENTENCES = [
  "you've reached your usage limit. check your profile for details.",
  "you have reached your usage limit. check your profile for details.",
]
const normalized = (text: string): string =>
  text
    .trimStart()
    .toLowerCase()
    .replaceAll(/[‘’]/g, "'")
    .replaceAll(/\s+/g, " ")

/**
 * Quota exhaustion can arrive as an ordinary reply that is nothing but this
 * sentence; passed through, the client sees a nonsense answer mid-task.
 */
function isUsageLimitReply(text: string): boolean {
  const value = normalized(text).trimEnd()
  return (
    value.length <= 140
    && /^you(?:'ve| have) reached your usage limit\.\s*check your profile for details\.?$/.test(
      value,
    )
  )
}

function isUsageLimitPrefix(text: string): boolean {
  const value = normalized(text)
  return (
    !value
    || (value.length <= 80
      && USAGE_LIMIT_SENTENCES.some((sentence) => sentence.startsWith(value)))
  )
}

const usageLimitError = () =>
  new QuickError(429, "Amazon Quick usage limit reached")

function usageOf(payload: Record<string, unknown>): Usage | undefined {
  const n = (value: unknown) =>
    Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0
  const input = n(payload.input_tokens)
  const cached = n(payload.cache_read_tokens)
  const written = n(payload.cache_write_tokens)
  const completion = n(payload.output_tokens)
  if (!input && !cached && !written && !completion) return undefined
  // Quick reports non-cached input, cache reads and writes separately.
  const prompt = input + cached + written
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached && { prompt_tokens_details: { cached_tokens: cached } }),
  }
}

export interface QuickClientTool {
  name: string
  parameters?: unknown
}

/** What a finished turn leaves for the next turn on its thread. */
export interface QuickTurnResult
  extends QuickReply,
    Pick<QuickThreadEntry, "salvageCalls" | "droppedCall" | "argErrors"> {}

interface QuickChunksOptions {
  model: string
  tools: ReadonlyArray<QuickClientTool>
  /** Shown once after a turn that produced output (truncation notice). */
  endNote?: string
  /** Called once a turn that produced text or calls has fully streamed. */
  onComplete?: (result: QuickTurnResult) => void
}

const newCallId = () => `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`

/**
 * Re-emit one Quick turn as chat.completion.chunk events. Text streams as it
 * arrives; with client tools a need_tool block is held only until it closes.
 * Quick's model sometimes calls a client tool through its own native
 * function calling (tool_start → tool_arguments); Quick has no such tool, so
 * it would fail and the model would rewrite everything as text. Those calls
 * are salvaged as tool_calls and the turn is stopped right after.
 */
export async function* quickChunks(
  events: AsyncIterable<QuickEvent>,
  options: QuickChunksOptions,
): AsyncGenerator<CopilotStreamEvent> {
  const { model, tools } = options
  const id = `chatcmpl-quick-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  let started = false
  const write = (
    delta: Delta,
    finish: ChatCompletionChunk["choices"][number]["finish_reason"] = null,
  ): CopilotStreamEvent => {
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [
        {
          index: 0,
          delta: started ? delta : { role: "assistant", ...delta },
          finish_reason: finish,
          logprobs: null,
        },
      ],
    }
    started = true
    return { data: JSON.stringify(chunk) }
  }
  const exact = new Map(tools.map((t) => [t.name, t.name]))
  const lower = new Map(tools.map((t) => [t.name.toLowerCase(), t.name]))
  const schemas = new Map(tools.map((t) => [t.name, t.parameters]))
  // Quick sometimes answers with its own spelling (read vs Read).
  const clientName = (name: string): string | undefined =>
    exact.get(name) ?? lower.get(name.toLowerCase())

  const parser = tools.length ? createHonestJsonParser() : undefined
  const sources = createSourcesStripper()
  const result: QuickTurnResult = { text: "", calls: [] }
  const argErrors: Array<string> = []
  const salvageCalls: NonNullable<QuickTurnResult["salvageCalls"]> = []
  let usage: Usage | undefined

  const note = (text: string) => write({ content: `\n\n> ${text}` })
  const emitCall = function* (name: string, args: string) {
    const callId = newCallId()
    const index = result.calls.length
    result.calls.push({ id: callId, name })
    yield write({
      tool_calls: [
        {
          index,
          id: callId,
          type: "function" as const,
          function: { name, arguments: args },
        },
      ],
    })
  }
  const emitParsed = function* (text: string, calls: Array<ParsedCall>) {
    const visible = text ? sources.push(text) : ""
    if (visible) {
      result.text += visible
      yield write({ content: visible })
    }
    for (const call of calls) {
      const name = clientName(call.name) ?? call.name
      const problems = argumentProblems(schemas.get(name), call.arguments)
      if (problems.length) {
        argErrors.push(`${name}: ${problems.join(", ")}`)
        yield note(
          `[quick] ${name} 的参数不符合 schema(${problems.join(", ")}),已在下一轮提示模型纠正`,
        )
      }
      yield* emitCall(name, JSON.stringify(call.arguments))
    }
  }
  const feed = function* (text: string) {
    if (parser) {
      const parsed = parser.push(text)
      yield* emitParsed(parsed.text, parsed.calls)
    } else yield* emitParsed(text, [])
  }

  // Hold the first text while it could still be the usage-limit sentence.
  let probing = true
  let probe = ""
  let sawDelta = false
  const salvagedIds = new Set<string>()
  const pendingNative = new Set<string>()
  for await (const event of events) {
    const p = event.payload
    const toolId = typeof p.tool_id === "string" ? p.tool_id : ""
    if (event.type === "text_delta" && typeof p.delta === "string") {
      sawDelta = true
      let text = p.delta
      if (probing) {
        probe += text
        if (probe.length <= 160 && isUsageLimitPrefix(probe)) continue
        probing = false
        text = probe
        probe = ""
      }
      yield* feed(text)
    } else if (event.type === "thinking_delta" && typeof p.delta === "string") {
      yield write({ reasoning_content: p.delta })
    } else if (event.type === "tool_start" && typeof p.tool_name === "string") {
      if (clientName(p.tool_name)) {
        if (toolId) pendingNative.add(toolId)
      } else if (p.tool_name) {
        // Quick's own server-side tools; show them so long turns don't look dead.
        yield write({ reasoning_content: `\n[Quick: ${p.tool_name}]\n` })
      }
    } else if (event.type === "tool_arguments") {
      pendingNative.delete(toolId)
      const name =
        typeof p.tool_name === "string" ? clientName(p.tool_name) : undefined
      const args = p.arguments
      if (
        name
        && !(toolId && salvagedIds.has(toolId))
        && args
        && typeof args === "object"
      ) {
        if (toolId) salvagedIds.add(toolId)
        salvageCalls.push({ name, arguments: JSON.stringify(args) })
        yield* emitCall(name, JSON.stringify(args))
      }
    } else if (event.type === "tool_result" && salvagedIds.has(toolId)) {
      // Stop before Quick's "Unknown tool" rewrite step, unless sibling
      // calls of the same step are still streaming their arguments.
      if (!pendingNative.size) break
    } else if (event.type === "turn_usage") {
      const next = usageOf(p)
      // Each agentic step re-reads the thread: keep the latest prompt, sum output.
      if (next)
        usage = {
          ...next,
          completion_tokens:
            (usage?.completion_tokens ?? 0) + next.completion_tokens,
          total_tokens:
            next.prompt_tokens
            + (usage?.completion_tokens ?? 0)
            + next.completion_tokens,
        }
      if (salvageCalls.length) break
    } else if (
      event.type === "message_complete"
      && !sawDelta
      && typeof p.text === "string"
      && p.text
    ) {
      // Deltas can be dropped; the complete payload carries the full text.
      if (isUsageLimitReply(p.text)) throw usageLimitError()
      sawDelta = true
      probing = false
      yield* feed(p.text)
    }
  }
  if (probing && probe) {
    if (isUsageLimitReply(probe)) throw usageLimitError()
    yield* feed(probe)
  }

  let dropped: QuickTurnResult["droppedCall"]
  if (parser) {
    const tail = parser.end()
    yield* emitParsed(tail.text, tail.calls)
    if (tail.dropped) {
      const name =
        tail.droppedName ?
          (clientName(tail.droppedName) ?? tail.droppedName)
        : ""
      dropped = { reason: tail.dropped, name }
      yield note(
        tail.dropped === "unterminated" ?
          "[quick] 你上一轮的最后一个工具调用写到一半时输出被截断了，这次调用没有执行。请直接重新发出这个工具调用：按既定的调用格式完整写完再结束回复。不要引用、解释或质疑本条提示，也不要复述调用格式的字面写法，直接发调用即可。"
        : "[quick] 你上一轮的工具调用参数不是合法 JSON，这次调用没有执行。请重新发出这个调用，把参数写完整、合法的 JSON。不要引用或解释本条提示。",
      )
      // A turn without a call makes agent clients stop and wait for the
      // user. A call to a tool nobody has keeps the loop going: the client
      // answers with an error result and the next turn says what to resend.
      if (!result.calls.length)
        yield* emitCall(
          INVALID_CALL_TOOL,
          JSON.stringify({ tool: name, reason: tail.dropped }),
        )
    }
  }
  const rest = sources.end()
  if (rest) {
    result.text += rest
    yield write({ content: rest })
  }

  const produced = Boolean(result.text || result.calls.length)
  if (produced && options.endNote) yield note(options.endNote)
  // Recorded before the closing chunks: a consumer may stop reading at
  // [DONE]. An empty turn must not pin its thread; a retry starts fresh.
  if (produced)
    options.onComplete?.({
      ...result,
      ...(salvageCalls.length && { salvageCalls }),
      ...(dropped && { droppedCall: dropped }),
      ...(argErrors.length && { argErrors: argErrors.slice(0, 3) }),
    })
  yield write({}, result.calls.length ? "tool_calls" : "stop")
  if (usage) {
    yield {
      data: JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [],
        usage,
      }),
    }
  }
  yield { data: "[DONE]" }
}
