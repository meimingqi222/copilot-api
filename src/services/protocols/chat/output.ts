import type { ChatCompletionChunk } from "~/services/protocols/chat/types"

export function hasChatChunkOutput(chunk: ChatCompletionChunk): boolean {
  if (!chunk.choices?.length) return false
  for (const choice of chunk.choices) {
    const delta = choice.delta as Record<string, unknown> | undefined
    if (!delta) continue
    if (
      hasNonEmptyChatValue(delta["content"])
      || hasNonEmptyChatValue(delta["reasoning"])
      || hasNonEmptyChatValue(delta["reasoning_content"])
      || hasNonEmptyChatValue(delta["reasoning_text"])
      || hasNonEmptyChatValue(delta["reasoning_details"])
      || hasNonEmptyChatValue(delta["thinking"])
      || hasNonEmptyChatValue(delta["refusal"])
      || hasToolCallOutput(delta["tool_calls"])
      || hasFunctionCallOutput(delta["function_call"])
    ) {
      return true
    }
  }
  return false
}

function hasNonEmptyChatValue(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0
  if (Array.isArray(value)) {
    return value.some((part) => hasNonEmptyChatValue(part))
  }
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    hasNonEmptyChatValue(record.text)
    || hasNonEmptyChatValue(record.content)
    || hasNonEmptyChatValue(record.thinking)
    || hasNonEmptyChatValue(record.reasoning)
    || hasNonEmptyChatValue(record.summary)
    || hasNonEmptyChatValue(record.data)
  )
}

function hasToolCallOutput(value: unknown): boolean {
  return (
    Array.isArray(value) && value.some((call) => hasFunctionCallOutput(call))
  )
}

function hasFunctionCallOutput(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const call = value as Record<string, unknown>
  const fn =
    call.function && typeof call.function === "object" ?
      (call.function as Record<string, unknown>)
    : call
  return (
    hasNonEmptyChatValue(call.id)
    || hasNonEmptyChatValue(fn.name)
    || hasNonEmptyChatValue(fn.arguments)
  )
}
