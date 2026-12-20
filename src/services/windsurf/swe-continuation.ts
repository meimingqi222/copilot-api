import type { AnthropicMessagesPayload } from "~/services/protocols/anthropic/types"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"
import type { ChatStreamFrame } from "~/services/windsurf/response-parsers"

type Usage = NonNullable<ChatStreamFrame["usage"]>

// STOP_PATTERN also ends ordinary answers. Require an active tool loop and
// an explicit, unfinished action announcement, not just trailing punctuation.
const action =
  /^(?:(?:收尾前|接下来|现在|最后|然后|再|我|先|快速|继续|转向|顺便|让我)*(?:扫一遍|看看|看一下|看\s|查一下|检查一下|验证一下|实测|运行一下|搜索一下|读取|执行一下|对比一下|排查一下)|(?:let me|i['’]ll|i will|now i['’]ll) (?:check|inspect|run|read|search|verify|test|scan)\b)/i

export interface SweTurn {
  payload: ChatCompletionsPayload
  messagesPayload?: AnthropicMessagesPayload
  previous?: { requestId: string; created: number; usage: Usage }
  next?: SweTurn
}

export function planSweContinuation(
  turn: SweTurn,
  reply: {
    requestId: string
    created: number
    text: string
    usage?: Usage
    finishReason: string
    stopPatternOnly: boolean
    sawEndStream: boolean
  },
) {
  const { payload, messagesPayload } = turn
  const { text, usage } = reply
  if (
    !reply.sawEndStream
    || !reply.stopPatternOnly
    || reply.finishReason !== "stop"
    || payload.messages.at(-1)?.role !== "tool"
    || !payload.tools?.length
    || payload.tools.some((tool) =>
      tool.function.name.startsWith("__structured_output"),
    )
    || (payload.tool_choice ?? "auto") !== "auto"
    || (messagesPayload?.tool_choice?.type ?? "auto") !== "auto"
    || payload.stop?.length
    || messagesPayload?.stop_sequences?.length
    || text.length > 300
    || /[\r\n]/.test(text.trim())
    || /确认|授权|批准|同意|permission|approval|confirm/i.test(text)
  )
    return
  const last = text
    .trim()
    .split(/[。！？!?]/)
    .at(-1)!
    .trim()
  if (!/[:：]$/.test(last) || !action.test(last)) return
  const limit = payload.max_tokens ?? payload.max_completion_tokens ?? 64000
  if (!usage?.completion_tokens || usage.completion_tokens >= limit) return
  const remaining = limit - usage.completion_tokens
  const assistant = { role: "assistant", content: text } as const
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
    },
    messagesPayload: messagesPayload && {
      ...messagesPayload,
      messages: [...messagesPayload.messages, assistant, resume],
      max_tokens: remaining,
    },
    previous: { requestId: reply.requestId, created: reply.created, usage },
  }
}

export function sumSweUsage(first: Usage, second?: Usage): Usage {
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
