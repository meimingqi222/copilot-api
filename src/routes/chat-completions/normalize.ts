import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  ContentPart,
} from "~/services/protocols/chat/types"

import {
  extractReasoningBlockText,
  extractReasoningPartsText,
  extractReasoningTextAlias,
} from "~/lib/thinking"

type ReasoningContentPart = Extract<
  ContentPart,
  { type: "reasoning" | "thinking" }
>

function isReasoningPart(part: ContentPart): part is ReasoningContentPart {
  return part.type === "reasoning" || part.type === "thinking"
}

/** Flatten a typed content array after its reasoning parts are extracted. */
function visibleContent(
  content: Array<ContentPart>,
): string | Array<ContentPart> | null {
  const visible = content.filter((part) => !isReasoningPart(part))
  if (
    visible.every((part) => part.type === "text" || part.type === "output_text")
  )
    return (
      visible
        .map((part) =>
          part.type === "text" || part.type === "output_text" ? part.text : "",
        )
        .join("") || null
    )
  return visible
}

function reasoningDetailsFor(parts: Array<ReasoningContentPart>): Array<{
  type: "reasoning.text"
  text: string
  signature?: string
}> {
  return parts.map((part) => ({
    type: "reasoning.text" as const,
    text: extractReasoningBlockText(part) ?? "",
    ...(part.signature ? { signature: part.signature } : {}),
  }))
}

/**
 * Normalizes a streaming ChatCompletionChunk so that non-standard reasoning
 * field aliases used by the upstream Copilot API are mapped to the standard
 * OpenAI `reasoning_content` field that OpenAI-compatible clients expect.
 *
 * The Copilot upstream returns `reasoning_text` (and optionally
 * `reasoning_opaque` for the Anthropic signature) rather than the standard
 * `reasoning_content` field used by DeepSeek, OpenRouter, etc. This function
 * fills in `reasoning_content` when it is absent so that standard clients
 * (e.g. the fantasy openai-compat provider used by crush) can display
 * thinking content correctly.
 */
export function normalizeChunk(
  chunk: ChatCompletionChunk,
): ChatCompletionChunk {
  if (!chunk.choices?.length) {
    return chunk
  }

  const normalizedChoices = chunk.choices.map((choice) => {
    const { delta } = choice
    const reasoningParts =
      Array.isArray(delta.content) ? delta.content.filter(isReasoningPart) : []
    // Whether an alias *key* is present, not whether it carries text: an
    // explicit `""`/`null` still has to be stripped after the canonical field
    // is filled (its value is absent, so `extractReasoningTextAlias` skips it).
    const hasReasoningAliasKey =
      delta.reasoning_text !== undefined
      || delta.reasoning !== undefined
      || delta.thinking !== undefined
    // Map the first non-null alias to reasoning_content, then drop the source
    // alias fields: they now hold the identical text, and a client that reads
    // every reasoning-like field would render the thinking twice. Canonical
    // `reasoning_content` wins over the aliases, matching
    // `extractReasoningTextAlias`'s consumers and `sse-aggregate`.
    // Content-part reasoning (Mistral ThinkChunk, Windsurf-style reasoning
    // parts) is read only when no top-level spelling carries text.
    const reasoningContent =
      delta.reasoning_content
      || extractReasoningTextAlias(delta)
      || extractReasoningPartsText(delta.content)
      || undefined
    if (reasoningContent === undefined && reasoningParts.length === 0) {
      return choice
    }
    if (
      !hasReasoningAliasKey
      && delta.reasoning_content === reasoningContent
      && reasoningParts.length === 0
    ) {
      return choice
    }
    const nextDelta = {
      ...delta,
      ...(reasoningContent !== undefined && {
        reasoning_content: reasoningContent,
      }),
    }
    if (reasoningParts.length > 0 && Array.isArray(delta.content)) {
      nextDelta.content = visibleContent(delta.content)
      if (
        !delta.reasoning_details?.length
        && (reasoningParts.length > 1
          || reasoningParts.some((part) => part.signature))
      )
        nextDelta.reasoning_details = reasoningDetailsFor(reasoningParts)
    }
    delete nextDelta.reasoning_text
    delete nextDelta.reasoning
    delete nextDelta.thinking
    return {
      ...choice,
      delta: nextDelta,
    }
  })

  return (
      normalizedChoices.every(
        (choice, index) => choice === chunk.choices[index],
      )
    ) ?
      chunk
    : { ...chunk, choices: normalizedChoices }
}

/**
 * Normalizes a non-streaming ChatCompletionResponse so that non-standard
 * reasoning field aliases are mapped to the standard `reasoning_content` field.
 */
export function normalizeResponse(
  response: ChatCompletionResponse,
): ChatCompletionResponse {
  if (response.choices.length === 0) {
    return response
  }

  const normalizedChoices = response.choices.map((choice) => {
    const { message } = choice
    const reasoningParts =
      Array.isArray(message.content) ?
        message.content.filter(isReasoningPart)
      : []
    // Same alias-key check as `normalizeChunk` — see the comment there.
    const hasReasoningAliasKey =
      message.reasoning_text !== undefined
      || message.reasoning !== undefined
      || message.thinking !== undefined
    const reasoningContent =
      message.reasoning_content
      || extractReasoningTextAlias(message)
      || extractReasoningPartsText(message.content)
      || undefined
    if (reasoningContent === undefined && reasoningParts.length === 0) {
      return choice
    }
    if (
      !hasReasoningAliasKey
      && message.reasoning_content === reasoningContent
      && reasoningParts.length === 0
    ) {
      return choice
    }
    // Same dedup as `normalizeChunk`: the source alias now duplicates
    // reasoning_content verbatim.
    const nextMessage = { ...message, reasoning_content: reasoningContent }
    // Keep ordered blocks inside the translation pipeline, not in Chat's visible content.
    if (reasoningParts.length > 0 && Array.isArray(message.content)) {
      nextMessage.content = visibleContent(message.content)
      if (
        !message.reasoning_details?.length
        && (reasoningParts.length > 1
          || reasoningParts.some((part) => part.signature))
      )
        nextMessage.reasoning_details = reasoningDetailsFor(reasoningParts)
    }
    delete nextMessage.reasoning_text
    delete nextMessage.reasoning
    delete nextMessage.thinking
    return {
      ...choice,
      message: nextMessage,
    }
  })

  return (
      normalizedChoices.every(
        (choice, index) => choice === response.choices[index],
      )
    ) ?
      response
    : { ...response, choices: normalizedChoices }
}
