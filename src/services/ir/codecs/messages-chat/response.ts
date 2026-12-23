import { cacheCreationFor1h } from "~/lib/cache-usage"
import { decodeUsageMetadata, encodeUsageMetadata } from "~/services/ir/usage"
import type {
  ChatCompletionResponse,
  ContentPart,
} from "~/services/protocols/chat/types"
import type { AnthropicResponse } from "~/services/protocols/anthropic/types"
import type {
  IRPart,
  IRStop,
  IRThinkingPart,
  ResultIR,
} from "~/services/ir/types"

import { sanitizeId } from "~/lib/id-sanitizer"
import { LocalPayloadUnsupportedError } from "~/lib/error"
import { MESSAGES_IMAGE_OUTPUT_ERROR } from "~/services/ir/image-generation"
import {
  imageFromChat,
  imageToChat,
  chatReplayableSignature,
} from "~/services/ir/codecs/messages-chat/request"
import { webSearchResultBlock } from "~/services/ir/codecs/messages-chat/web-search"
import {
  extractReasoningBlockText,
  extractReasoningTextAlias,
  extractSignatureAlias,
} from "~/lib/thinking"
import {
  rememberSealedOrigin,
  rememberSignatureOrigin,
  withSealedIssuer,
} from "~/services/ir/opaque-provenance"
import { chatReasoningBlocksFromDetails } from "~/services/ir/codecs/messages-chat/chat-reasoning"
import {
  anthropicUsageToOpenAI,
  openAIUsageToAnthropic,
} from "~/lib/usage-translation"

function stopFromChat(
  reason: ChatCompletionResponse["choices"][number]["finish_reason"] | null,
): IRStop {
  if (reason === null) return { reason: "unknown" }
  switch (reason) {
    case "length":
      return { reason: "max_tokens", raw: reason }
    case "tool_calls":
      return { reason: "tool_calls", raw: reason }
    case "content_filter":
      return { reason: "refusal", raw: reason }
    default:
      return { reason: "complete", raw: reason }
  }
}

function stopFromMessages(reason: AnthropicResponse["stop_reason"]): IRStop {
  switch (reason) {
    case "max_tokens":
      return { reason: "max_tokens", raw: reason }
    case "tool_use":
      return { reason: "tool_calls", raw: reason }
    case "stop_sequence":
      return { reason: "stop_sequence", raw: reason }
    case "pause_turn":
      return { reason: "pause", raw: reason }
    case "refusal":
      return { reason: "refusal", raw: reason }
    case "end_turn":
      return { reason: "complete", raw: reason }
    default:
      return { reason: "unknown" }
  }
}

function chatFinishReason(
  stop?: IRStop,
): ChatCompletionResponse["choices"][number]["finish_reason"] {
  if (stop?.reason === "max_tokens") return "length"
  if (stop?.reason === "tool_calls") return "tool_calls"
  if (stop?.reason === "refusal" && stop.raw === "content_filter")
    return "content_filter"
  return "stop"
}

function messagesStopReason(stop?: IRStop): AnthropicResponse["stop_reason"] {
  if (stop?.reason === "max_tokens") return "max_tokens"
  if (stop?.reason === "tool_calls") return "tool_use"
  if (stop?.reason === "stop_sequence" && stop.raw === "stop_sequence")
    return "stop_sequence"
  if (stop?.reason === "pause" && stop.raw === "pause_turn") return "pause_turn"
  if (stop?.reason === "refusal" && stop.raw === "refusal") return "refusal"
  return "end_turn"
}

function reasoningFromChat(
  message: ChatCompletionResponse["choices"][number]["message"],
  options: { issuer?: string } = {},
): Array<IRThinkingPart> {
  const parts: Array<IRThinkingPart> = []
  const source = {
    wire: "chat" as const,
    ...(options.issuer && { issuer: options.issuer }),
  }
  const append = (text: string | undefined, signature?: string): void => {
    if (
      !text
      || parts.some(
        (part) => part.text === text && part.signature === signature,
      )
    )
      return
    if (signature) rememberSignatureOrigin(signature, "chat", options.issuer)
    parts.push({
      type: "thinking",
      text,
      ...(signature && { signature, signedText: text }),
      source,
    })
  }
  const content = message.content
  if (Array.isArray(content))
    for (const part of content) {
      if (part.type === "reasoning" || part.type === "thinking")
        append(
          extractReasoningBlockText(part),
          part.signature ?? extractSignatureAlias(message),
        )
    }
  const alias = extractReasoningTextAlias(message)
  const blocks = chatReasoningBlocksFromDetails(
    message.reasoning_details,
    alias,
    extractSignatureAlias(message),
    options,
  )
  const contentText = parts.map((part) => part.text).join("")
  for (const block of blocks) {
    if (block.sealed) {
      parts.push({ type: "thinking", text: "", sealed: block.sealed, source })
      continue
    }
    if (!block.text) {
      if (block.signature)
        parts.push({
          type: "thinking",
          text: "",
          signature: block.signature,
          signedText: "",
          source,
        })
      continue
    }
    if (parts.length > 0 && contentText === block.text) continue
    append(block.text, block.signature)
  }
  return parts
}

export function decodeChatResponse(
  response: ChatCompletionResponse,
  options: { issuer?: string } = {},
): ResultIR {
  const choice = response.choices[0]
  if (!choice)
    throw new Error(
      `Unexpected empty choices in OpenAI response (id: ${response.id})`,
    )
  const message = choice.message
  const parts: Array<IRPart> = []
  const reasoning = reasoningFromChat(message, options)
  if (typeof message.content === "string") {
    parts.push(...reasoning, { type: "text", text: message.content })
  } else if (Array.isArray(message.content)) {
    for (const item of message.content) {
      if (item.type === "text" || item.type === "output_text")
        parts.push({ type: "text", text: item.text })
      if (item.type === "image_url")
        parts.push(imageFromChat(item.image_url.url, item.image_url.detail))
      if (item.type === "reasoning" || item.type === "thinking") {
        const text = extractReasoningBlockText(item)
        const found = reasoning.find(
          (part) => part.text === text && part.signature === item.signature,
        )
        if (found) parts.push(found)
      }
    }
    for (const item of reasoning) if (!parts.includes(item)) parts.unshift(item)
  } else {
    parts.push(...reasoning)
  }
  for (const image of message.images ?? [])
    parts.push(imageFromChat(image.image_url.url, image.image_url.detail))
  // OpenAI's refusal is the model declining in words; like the Responses
  // codec, it has no separate IR block and becomes text.
  const refusal = (message as { refusal?: unknown }).refusal
  if (typeof refusal === "string" && refusal) {
    parts.push({ type: "text", text: refusal })
  }
  for (const call of message.tool_calls ?? [])
    parts.push({
      type: "tool_call",
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    })
  const usage = response.usage
  return {
    id: response.id,
    model: response.model,
    source: {
      wire: "chat",
      ...(options.issuer && { issuer: options.issuer }),
    },
    parts,
    stop: stopFromChat(choice.finish_reason),
    createdAt: response.created,
    ...(usage && {
      usage: {
        source: "reported",
        ...decodeUsageMetadata(usage),
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
        cacheReadTokens: usage.prompt_tokens_details?.cached_tokens,
        cacheWriteTokens:
          usage.prompt_tokens_details?.cache_creation_input_tokens,
        cacheWrite1hTokens:
          usage.prompt_tokens_details?.cache_creation
            ?.ephemeral_1h_input_tokens,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
      },
    }),
  }
}

/** Anthropic requires an object here; truncated JSON degrades to `{}`. */
function parseToolInput(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  } catch {
    /* Truncated tool JSON has no valid object representation. */
  }
  return {}
}

export function encodeMessagesResponse(ir: ResultIR): AnthropicResponse {
  const content: AnthropicResponse["content"] = []
  for (const part of ir.parts) {
    if (part.type === "thinking") {
      if (
        part.sealed?.by === "messages"
        && part.source.wire === "messages"
        && part.sealed.payload.type === "redacted_thinking"
        && typeof part.sealed.payload.data === "string"
        && part.sealed.payload.data
      ) {
        content.push({
          type: "redacted_thinking",
          data: part.sealed.payload.data,
        })
        continue
      }
      if (part.sealed && !part.text && !part.signature) continue
      content.push({
        type: "thinking",
        thinking: part.text,
        ...(part.source.wire !== "gemini"
          && part.signedText === part.text
          && part.signature && { signature: part.signature }),
      })
    } else if (part.type === "text")
      content.push({ type: "text", text: part.text })
    else if (part.type === "image") {
      throw new LocalPayloadUnsupportedError(MESSAGES_IMAGE_OUTPUT_ERROR)
    } else if (part.type === "server_tool_use")
      content.push({
        type: "server_tool_use",
        id: sanitizeId(part.id),
        name: part.name,
        input: parseToolInput(part.input),
      })
    else if (part.type === "web_search_result")
      content.push(webSearchResultBlock(part))
    else if (part.type === "tool_call") {
      content.push({
        type: "tool_use",
        id: sanitizeId(part.id),
        name: part.name,
        input: parseToolInput(part.arguments),
      })
    }
  }
  const usage = openAIUsageToAnthropic({
    ...encodeUsageMetadata(ir.usage),
    prompt_tokens: ir.usage?.inputTokens ?? 0,
    completion_tokens: ir.usage?.outputTokens ?? 0,
    prompt_tokens_details: {
      cached_tokens: ir.usage?.cacheReadTokens,
      cache_creation_input_tokens: ir.usage?.cacheWriteTokens,
      cache_creation: cacheCreationFor1h(
        ir.usage?.cacheWriteTokens,
        ir.usage?.cacheWrite1hTokens,
      ),
    },
  })
  return {
    id: ir.id,
    type: "message",
    role: "assistant",
    model: ir.model,
    content,
    stop_reason: messagesStopReason(ir.stop),
    stop_sequence: null,
    usage,
  }
}

export function decodeMessagesResponse(
  response: AnthropicResponse,
  options: { issuer?: string } = {},
): ResultIR {
  const source = {
    wire: "messages" as const,
    ...(options.issuer && { issuer: options.issuer }),
  }
  const parts: Array<IRPart> = response.content.flatMap(
    (block): Array<IRPart> => {
      if (block.type === "text") return [{ type: "text", text: block.text }]
      if (block.type === "thinking") {
        if (block.signature)
          rememberSignatureOrigin(block.signature, "messages", options.issuer)
        return [
          {
            type: "thinking",
            text: block.thinking,
            ...(block.signature && {
              signature: block.signature,
              signedText: block.thinking,
            }),
            source,
          },
        ]
      }
      if (block.type === "redacted_thinking") {
        if (typeof block.data !== "string" || !block.data) return []
        const sealed = withSealedIssuer({
          by: "messages",
          ...(options.issuer && { issuer: options.issuer }),
          payload: { ...block },
        })
        rememberSealedOrigin(sealed)
        return [{ type: "thinking", text: "", sealed, source }]
      }
      if (block.type === "server_tool_use")
        return [
          {
            type: "server_tool_use",
            id: block.id,
            name: block.name,
            input: JSON.stringify(block.input),
          },
        ]
      if (block.type === "web_search_tool_result")
        return [
          {
            type: "web_search_result",
            toolUseId: block.tool_use_id,
            results: block.content.map((result) => ({
              url: result.url,
              ...(result.title && { title: result.title }),
              ...(result.page_age && { pageAge: result.page_age }),
              ...(result.encrypted_content && {
                encryptedContent: result.encrypted_content,
              }),
            })),
          },
        ]
      if (block.type === "tool_use")
        return [
          {
            type: "tool_call",
            id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        ]
      // Opaque or newer blocks (redacted_thinking, future types) have no IR
      // equivalent; drop them instead of fabricating an invalid tool_call.
      return []
    },
  )
  const usage = response.usage
  return {
    id: response.id,
    model: response.model,
    source,
    parts,
    stop: stopFromMessages(response.stop_reason),
    usage: {
      source: "reported",
      ...decodeUsageMetadata(usage),
      inputTokens:
        usage.input_tokens
        + (usage.cache_read_input_tokens ?? 0)
        + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens,
      cacheWrite1hTokens: usage.cache_creation?.ephemeral_1h_input_tokens,
    },
  }
}

export function encodeChatResponse(ir: ResultIR): ChatCompletionResponse {
  const text = ir.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
  const images = ir.parts
    .filter((part) => part.type === "image")
    .map(imageToChat)
  const thinking = ir.parts.filter((part) => part.type === "thinking")
  const hasThinkingAfterText = ir.parts.some(
    (part, index) =>
      part.type === "thinking"
      && (part.text || part.signature)
      && ir.parts.slice(0, index).some((previous) => previous.type === "text"),
  )
  const ordered: Array<ContentPart> = ir.parts.flatMap(
    (part): Array<ContentPart> => {
      if (part.type === "text") return [{ type: "text", text: part.text }]
      if (part.type === "thinking") {
        const signed = chatReplayableSignature(part)
        if (!part.text && !signed) return []
        return [
          {
            type: "reasoning",
            text: part.text,
            ...(signed && { signature: signed }),
          },
        ]
      }
      return []
    },
  )
  const reasoningDetails: Array<Record<string, unknown>> = []
  for (const part of thinking) {
    const signed = chatReplayableSignature(part)
    if (part.sealed?.by === "chat" && part.source.wire === "chat") {
      reasoningDetails.push(part.sealed.payload)
      if (part.text || signed)
        reasoningDetails.push({
          type: "reasoning.text",
          text: part.text,
          ...(signed && { signature: signed }),
        })
      continue
    }
    if (!part.text && !signed) continue
    reasoningDetails.push({
      type: "reasoning.text",
      text: part.text,
      ...(signed && { signature: signed }),
    })
  }
  const reasoningContent = thinking.map((part) => part.text).join("")
  const includeDetails =
    reasoningDetails.length > 1
    || thinking.some((part) => part.sealed?.by === "chat")
  const signedThinking = thinking.filter((part) =>
    chatReplayableSignature(part),
  )
  const topSignature =
    signedThinking.length === 1 && reasoningDetails.length <= 1 ?
      chatReplayableSignature(signedThinking[0]!)
    : undefined
  const usage = anthropicUsageToOpenAI({
    ...encodeUsageMetadata(ir.usage),
    input_tokens: Math.max(
      0,
      (ir.usage?.inputTokens ?? 0)
        - (ir.usage?.cacheReadTokens ?? 0)
        - (ir.usage?.cacheWriteTokens ?? 0),
    ),
    output_tokens: ir.usage?.outputTokens ?? 0,
    cache_read_input_tokens: ir.usage?.cacheReadTokens,
    cache_creation_input_tokens: ir.usage?.cacheWriteTokens,
    cache_creation: cacheCreationFor1h(
      ir.usage?.cacheWriteTokens,
      ir.usage?.cacheWrite1hTokens,
    ),
  })
  return {
    id: ir.id,
    object: "chat.completion",
    created: ir.createdAt ?? Math.floor(Date.now() / 1000),
    model: ir.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: hasThinkingAfterText ? ordered : text || null,
          ...(images.length > 0 && { images }),
          ...(reasoningContent && { reasoning_content: reasoningContent }),
          ...(includeDetails && {
            reasoning_details:
              reasoningDetails as ChatCompletionResponse["choices"][number]["message"]["reasoning_details"],
          }),
          ...(topSignature && { signature: topSignature }),
          ...(ir.parts.some((part) => part.type === "tool_call") && {
            tool_calls: ir.parts
              .filter((part) => part.type === "tool_call")
              .map((part) => ({
                type: "function" as const,
                id: sanitizeId(part.id),
                function: { name: part.name, arguments: part.arguments },
              })),
          }),
        },
        finish_reason: chatFinishReason(ir.stop),
        logprobs: null,
      },
    ],
    usage: {
      ...encodeUsageMetadata(ir.usage),
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
      ...(usage.prompt_tokens_details && {
        prompt_tokens_details: usage.prompt_tokens_details,
      }),
    },
  }
}
