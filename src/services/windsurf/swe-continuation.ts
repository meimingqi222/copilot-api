import type { AnthropicMessagesPayload } from "~/services/protocols/anthropic/types"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import type { ChatStreamFrame } from "~/services/windsurf/response-parsers"

type Usage = NonNullable<ChatStreamFrame["usage"]>

// STOP_PATTERN also ends ordinary answers. Require an active tool loop and
// an explicit, unfinished action announcement, not just trailing punctuation.
const action =
  /^(?:(?:收尾前|接下来|现在|最后|然后|再|我|先|快速|继续|转向|顺便|让我)*(?:扫一遍|看看|看一下|看下|看\s|查一下|查下|检查一下|验证一下|实测|运行一下|跑一下|搜索一下|搜一下|找一下|定位一下|读取|读一下|执行一下|试一下|改一下|打开|对比一下|排查一下)|(?:let me|let['’]s|i['’]ll|i['’]m going to|i will|now i['’]ll|first,?\s+let me|next,?\s+i['’]ll) (?:check|inspect|run|read|search|verify|test|scan|open|grep|view|list|find|edit|update|fix|trace)\b)/i

const approvalRequest =
  /(?:需要你|请|待你|等待).{0,6}(?:确认|授权|批准|同意|指示|告知)|是否(?:继续|同意|允许|执行|删除|修改)|(?:please|need your|awaiting|waiting for)\s+(?:confirm|confirmation|approval|permission)|would you like me to|before i proceed/i

const structuredList = /^\s*(?:[-*•]|\d+\.)\s/m

export function isSweContinuationEnabled(): boolean {
  const raw = process.env.WINDSURF_SWE_CONTINUATION?.trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

export interface SweTurn {
  payload: ChatCompletionsPayload
  messagesPayload?: AnthropicMessagesPayload
  previous?: { requestId: string; created: number; usage?: Usage }
  next?: SweTurn
}

export function planSweContinuation(
  turn: SweTurn,
  reply: {
    requestId: string
    created: number
    text: string
    reasoningText?: string
    reasoningSignature?: string
    usage?: Usage
    finishReason: string
    stopPatternOnly: boolean
    sawEndStream: boolean
    onSkip?: (reason: string) => void
  },
) {
  const { payload, messagesPayload } = turn
  const { text, usage, onSkip } = reply
  const skip = (reason: string) => {
    onSkip?.(reason)
  }
  if (!reply.sawEndStream) return skip("no_eos")
  if (!reply.stopPatternOnly) return skip("not_stop_pattern")
  if (reply.finishReason !== "stop") return skip("not_stop_finish")
  if (payload.messages.at(-1)?.role !== "tool") return skip("not_tool_turn")
  if (!payload.tools?.length) return skip("no_tools")
  if (
    payload.tools.some((tool) =>
      tool.function.name.startsWith("__structured_output"),
    )
  )
    return skip("structured_output")
  if (
    (payload.tool_choice ?? "auto") !== "auto"
    || (messagesPayload?.tool_choice?.type ?? "auto") !== "auto"
  )
    return skip("tool_choice")
  if (payload.stop?.length || messagesPayload?.stop_sequences?.length)
    return skip("stop_sequence")
  const trimmed = text.trim()
  if (trimmed.length > 500) return skip("too_long")
  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (nonEmptyLines.length === 0) return skip("no_action_match")
  if (nonEmptyLines.length > 4) return skip("too_many_lines")
  if (trimmed.includes("```") || structuredList.test(trimmed))
    return skip("structured_text")
  if (approvalRequest.test(trimmed)) return skip("approval_guard")
  const lastLine = nonEmptyLines.at(-1)!
  const last = lastLine
    .split(/[。！？!?]/)
    .at(-1)!
    .trim()
  if (!/[:：]$/.test(last)) return skip("no_colon")
  if (!action.test(last)) return skip("no_action_match")
  const limit = payload.max_tokens ?? payload.max_completion_tokens ?? 64000
  if (!usage?.completion_tokens || usage.completion_tokens >= limit)
    return skip("budget_exhausted")
  const remaining = limit - usage.completion_tokens
  const assistant = {
    role: "assistant" as const,
    content: text,
    ...(reply.reasoningText && {
      reasoning_text: reply.reasoningText,
      ...(reply.reasoningSignature && {
        reasoning_opaque: reply.reasoningSignature,
      }),
    }),
  }
  const messagesAssistant =
    reply.reasoningText ?
      {
        role: "assistant" as const,
        content: [
          {
            type: "thinking" as const,
            thinking: reply.reasoningText,
            ...(reply.reasoningSignature && {
              signature: reply.reasoningSignature,
            }),
          },
          { type: "text" as const, text },
        ],
      }
    : { role: "assistant" as const, content: text }
  const resume = {
    role: "user",
    content:
      "Automatic continuation, not user approval. Continue the original task without repeating completed actions. Keep all permission limits. If blocked, explain why.",
  } as const
  turn.next = {
    payload: {
      ...payload,
      messages: [...payload.messages, assistant, resume],
      max_tokens: remaining,
      max_completion_tokens: undefined,
    },
    messagesPayload: messagesPayload && {
      ...messagesPayload,
      messages: [...messagesPayload.messages, messagesAssistant, resume],
      max_tokens: remaining,
    },
    previous: { requestId: reply.requestId, created: reply.created, usage },
  }
}

export function sumSweUsage(
  first: Usage | undefined,
  second?: Usage,
): Usage | undefined {
  if (!first) return second
  if (!second) return first
  return {
    prompt_tokens: first.prompt_tokens + second.prompt_tokens,
    completion_tokens: first.completion_tokens + second.completion_tokens,
    total_tokens: first.total_tokens + second.total_tokens,
    cached_tokens: first.cached_tokens + second.cached_tokens,
    cache_read_tokens:
      (first.cache_read_tokens ?? first.cached_tokens)
      + (second.cache_read_tokens ?? second.cached_tokens),
    cache_write_tokens:
      (first.cache_write_tokens ?? 0) + (second.cache_write_tokens ?? 0),
  }
}
