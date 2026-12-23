import type {
  AnthropicAssistantContentBlock,
  AnthropicImageBlock,
  AnthropicMessagesPayload,
  AnthropicServerTool,
  AnthropicTextBlock,
  AnthropicTool,
  AnthropicUserContentBlock,
  AnthropicWebSearchToolResultBlock,
} from "~/services/protocols/anthropic/types"
import type {
  IRImagePart,
  IRPart,
  IRThinkingPart,
  DecodeLoss,
  IRTurn,
  RequestIR,
} from "~/services/ir/types"

import { decodeMessagesContent } from "~/services/ir/codecs/messages-chat/messages-content"
import { webSearchResultBlock } from "~/services/ir/codecs/messages-chat/web-search"
import { sealedReplayable } from "~/services/ir/opaque-provenance"

import { sanitizeId } from "~/lib/id-sanitizer"
import { readAnthropicServiceTier } from "~/lib/service-tier"

export {
  chatReplayableSignature,
  chatRequestsWebSearch,
  decodeChatRequest,
  encodeChatRequest,
  imageFromChat,
  imageToChat,
} from "./chat-request"

/**
 * Anthropic rejects empty content arrays and whitespace-only text blocks, so
 * turns that would encode empty get this non-whitespace placeholder instead
 * (see docs/protocol-translation-pitfalls.md §2.2). Exported for the
 * tokenizer drift guard (`tests/tokenizer.test.ts`).
 */
export const EMPTY_TEXT_PLACEHOLDER = "(no content)"
const MAX_TOKENS_DEFAULT = 64_000
const IMAGE_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
])

/**
 * Encodes an IR image as an Anthropic image block, or `undefined` when the
 * Messages wire cannot represent it (non-http(s) URL schemes such as `blob:`,
 * base64 media types outside Anthropic's accepted set). Unrepresentable
 * images are dropped rather than rejecting the whole request — a chat client
 * replaying a turn with e.g. a browser-local `blob:` image would otherwise
 * have its request fail.
 */
function imageToMessages(part: IRImagePart): AnthropicImageBlock | undefined {
  if (part.source.type === "url") {
    if (!/^https?:\/\//i.test(part.source.url)) return undefined
    return { type: "image", source: { type: "url", url: part.source.url } }
  }
  if (!IMAGE_MEDIA_TYPES.has(part.source.mediaType)) return undefined
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: part.source.mediaType as
        | "image/jpeg"
        | "image/png"
        | "image/gif"
        | "image/webp",
      data: part.source.data,
    },
  }
}

export function decodeMessagesRequest(
  payload: AnthropicMessagesPayload,
  options: { issuer?: string } = {},
): RequestIR {
  const instructions =
    payload.system === undefined ?
      []
    : [
        {
          role: "system" as const,
          parts:
            typeof payload.system === "string" ?
              [{ type: "text" as const, text: payload.system }]
            : payload.system.map((part) => ({
                type: "text" as const,
                text: part.text,
                ...(part.cache_control && { cacheControl: part.cache_control }),
              })),
        },
      ]
  const losses: Array<DecodeLoss> = []
  const turns: Array<IRTurn> = payload.messages.map((message, index) => ({
    role: message.role,
    parts: decodeMessagesContent(message.content, {
      role: message.role,
      path: `messages[${index}].content`,
      losses,
      ...(options.issuer && { issuer: options.issuer }),
    }),
    source: { wire: "messages" },
  }))
  const thinking = payload.thinking
  const effort =
    payload.reasoning_effort ?? payload.output_config?.effort ?? undefined
  const serverTools = (payload.tools ?? []).filter(
    (tool): tool is AnthropicServerTool => !("input_schema" in tool),
  )
  const functionTools = (payload.tools ?? []).filter(
    (tool): tool is AnthropicTool => "input_schema" in tool,
  )
  const searchTool = serverTools.find((tool) => tool.name === "web_search")
  for (const [index, tool] of (payload.tools ?? []).entries()) {
    if ("input_schema" in tool || tool.name === "web_search") continue
    losses.push({
      path: `tools[${index}]`,
      feature: `${tool.type}_tool`,
      action: "drop",
      reason: "hosted tool cannot be offered to a translated target",
    })
  }
  return {
    model: payload.model,
    source: { wire: "messages" },
    instructions,
    turns,
    ...(losses.length ? { decodeLosses: losses } : {}),
    ...(functionTools.length > 0 && {
      tools: functionTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema,
      })),
    }),
    ...(payload.tool_choice && {
      toolChoice:
        payload.tool_choice.type === "tool" && payload.tool_choice.name ?
          { type: "tool" as const, name: payload.tool_choice.name }
        : {
            type:
              payload.tool_choice.type === "any" ? ("required" as const)
              : payload.tool_choice.type === "none" ? ("none" as const)
              : ("auto" as const),
          },
    }),
    generation: {
      maxOutputTokens: payload.max_tokens,
      ...(typeof payload.tool_choice?.disable_parallel_tool_use
        === "boolean" && {
        parallelToolCalls: !payload.tool_choice.disable_parallel_tool_use,
      }),
      ...(payload.output_config?.format && {
        textFormat: {
          type: "json_schema" as const,
          jsonSchema: { schema: payload.output_config.format.schema },
        },
      }),
      temperature: payload.temperature,
      topP: payload.top_p,
      topK: payload.top_k,
      stopSequences: payload.stop_sequences,
      user: payload.metadata?.user_id,
      serviceTier: payload.service_tier,
      ...(searchTool && {
        webSearch: true,
        webSearchOptions: {
          wireType: searchTool.type,
          ...(searchTool.max_uses !== undefined && {
            maxUses: searchTool.max_uses,
          }),
          ...(searchTool.allowed_domains && {
            allowedDomains: searchTool.allowed_domains,
          }),
          ...(searchTool.blocked_domains && {
            blockedDomains: searchTool.blocked_domains,
          }),
        },
      }),
      // Messages can specify an effort independently of the thinking block.
      ...((thinking || effort !== undefined) && {
        reasoning: {
          mode: thinking?.type,
          ...(thinking?.type === "enabled" && {
            budgetTokens: thinking.budget_tokens,
          }),
          ...(thinking
            && thinking.type !== "disabled" && { display: thinking.display }),
          effort,
        },
      }),
    },
  }
}

/**
 * Anthropic `tool_use.input` must be an object, so malformed arguments (the
 * usual cause: a response truncated by the token limit mid-JSON) have no
 * faithful representation and become `{}` — the request must still go
 * through, matching `encodeMessagesResponse` on the response side.
 */
function parseArguments(value: string): Record<string, unknown> {
  if (!value.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  } catch {
    /* Truncated tool JSON has no valid object representation. */
  }
  return {}
}

function asMessagesContent(
  parts: Array<IRPart>,
): string | Array<AnthropicTextBlock | AnthropicImageBlock> {
  const content: Array<AnthropicTextBlock | AnthropicImageBlock> = []
  for (const part of parts) {
    if (part.type === "file")
      throw new Error("File content cannot be represented by Messages")
    if (part.type === "text")
      content.push({
        type: "text",
        text: part.text,
        ...(part.cacheControl && { cache_control: part.cacheControl }),
      })
    if (part.type === "image") {
      const image = imageToMessages(part)
      if (image) content.push(image)
    }
  }
  return (
      content.length === 1
        && content[0].type === "text"
        && !content[0].cache_control
    ) ?
      content[0].text
    : content
}

/**
 * Anthropic's own search tool spellings (`web_search_20250305`). Responses'
 * `web_search` / `web_search_preview` must not leak in here.
 */
const ANTHROPIC_SEARCH_TOOL = /^web_search_\d{8}$/

function anthropicSearchWireType(
  value: string | undefined,
): string | undefined {
  return value && ANTHROPIC_SEARCH_TOOL.test(value) ? value : undefined
}

/** Server-tool declaration reconstructed from `generation.webSearch*`. */
function webSearchToolDeclaration(
  ir: RequestIR,
): AnthropicServerTool | undefined {
  if (!ir.generation?.webSearch) return undefined
  const options = ir.generation.webSearchOptions
  return {
    type: anthropicSearchWireType(options?.wireType) ?? "web_search_20250305",
    name: "web_search",
    ...(options?.maxUses !== undefined && { max_uses: options.maxUses }),
    ...(options?.allowedDomains && { allowed_domains: options.allowedDomains }),
    ...(options?.blockedDomains && {
      blocked_domains: options.blockedDomains,
    }),
  }
}

/**
 * Builds the content of a Messages user turn from IR parts.
 *
 * A plain text turn folds back to the string form (the common wire shape a
 * chat client sends); a turn that carried image parts keeps the block-array
 * form even after unrepresentable images are dropped. Tool results pending
 * from preceding Chat `tool` messages merge into the same turn (results
 * first); empty text contributes nothing to a merged tool-result turn.
 */
function userTurnContent(
  parts: Array<IRPart>,
  pendingResults: Array<AnthropicUserContentBlock>,
): string | Array<AnthropicUserContentBlock> {
  const blocks: Array<
    AnthropicTextBlock | AnthropicImageBlock | AnthropicWebSearchToolResultBlock
  > = []
  let carriedImages = false
  for (const part of parts) {
    if (part.type === "text") {
      blocks.push({
        type: "text",
        text: part.text,
        ...(part.cacheControl && { cache_control: part.cacheControl }),
      })
    } else if (part.type === "image") {
      carriedImages = true
      const image = imageToMessages(part)
      if (image) blocks.push(image)
    } else if (part.type === "web_search_result") {
      blocks.push(webSearchResultBlock(part))
    }
  }
  const foldableText =
    !carriedImages
    && blocks.length === 1
    && blocks[0].type === "text"
    && !blocks[0].cache_control
    && pendingResults.length === 0
  if (foldableText) {
    return (
      (blocks[0] as AnthropicTextBlock).text || [
        { type: "text", text: EMPTY_TEXT_PLACEHOLDER },
      ]
    )
  }
  const merged =
    pendingResults.length > 0 ?
      [
        ...pendingResults,
        ...blocks.filter(
          (block) => !(block.type === "text" && block.text === ""),
        ),
      ]
    : blocks
  return merged.length > 0 ?
      merged
    : [{ type: "text", text: EMPTY_TEXT_PLACEHOLDER }]
}

/** Strict signature replay and readable-history replay are distinct contracts. */
function thinkingToMessages(
  part: IRThinkingPart,
  options: { issuer?: string; replayReasoningText?: boolean },
): AnthropicAssistantContentBlock | undefined {
  if (
    part.sealed?.by === "messages"
    && part.source.wire === "messages"
    && !options.replayReasoningText
    && sealedReplayable(part.sealed, "messages", options.issuer)
  ) {
    const payload = part.sealed.payload
    if (
      payload.type === "redacted_thinking"
      && typeof payload.data === "string"
      && payload.data
    )
      return { type: "redacted_thinking", data: payload.data }
  }
  if (options.replayReasoningText) {
    return part.text ? { type: "thinking", thinking: part.text } : undefined
  }
  if (
    part.source.wire !== "gemini"
    && part.signature
    && part.signedText === part.text
    && (!part.source.issuer
      || !options.issuer
      || part.source.issuer === options.issuer)
  )
    return { type: "thinking", thinking: part.text, signature: part.signature }
  return undefined
}

function messagesToolResultBlocks(
  parts: Array<IRPart>,
): Array<AnthropicUserContentBlock> {
  const blocks: Array<AnthropicUserContentBlock> = []
  for (const part of parts)
    if (part.type === "tool_result")
      blocks.push({
        type: "tool_result",
        tool_use_id: sanitizeId(part.callId),
        content: asMessagesContent(part.content),
        ...(part.isError === true && { is_error: true }),
      })
  return blocks
}

export function encodeMessagesRequest(
  ir: RequestIR,
  options: {
    stream?: boolean
    issuer?: string
    replayReasoningText?: boolean
    preserveReasoningEffort?: boolean
  } = {},
): AnthropicMessagesPayload {
  const systemParts = ir.instructions.flatMap(
    (instruction) => instruction.parts,
  )
  const systemText = systemParts.map((part) => part.text).join("\n\n")
  const system: AnthropicMessagesPayload["system"] =
    systemParts.some((part) => part.cacheControl) ?
      systemParts.map((part) => ({
        type: "text",
        text: part.text,
        ...(part.cacheControl && { cache_control: part.cacheControl }),
      }))
    : systemText
  const messages: AnthropicMessagesPayload["messages"] = []
  let pendingResults: Array<AnthropicUserContentBlock> = []
  const flush = (): void => {
    if (pendingResults.length > 0) {
      messages.push({ role: "user", content: pendingResults })
      pendingResults = []
    }
  }
  for (const turn of ir.turns) {
    if (turn.role === "tool") {
      pendingResults.push(...messagesToolResultBlocks(turn.parts))
      continue
    }
    if (turn.role === "user") {
      // A user turn may carry tool results (Gemini's `functionResponse` shape);
      // Messages puts them in the same user content array, results first.
      const results = messagesToolResultBlocks(turn.parts)
      if (results.length > 0) {
        pendingResults.push(...results)
        const rest = turn.parts.filter((part) => part.type !== "tool_result")
        if (rest.length === 0) continue
        messages.push({
          role: "user",
          content: userTurnContent(rest, pendingResults),
        })
        pendingResults = []
        continue
      }
      messages.push({
        role: "user",
        content: userTurnContent(turn.parts, pendingResults),
      })
      pendingResults = []
      continue
    }
    flush()
    const content: Array<AnthropicAssistantContentBlock> = []
    for (const part of turn.parts.filter(
      (part) => part.type !== "text" || part.text.trim(),
    )) {
      if (part.type === "image" || part.type === "file")
        throw new Error("Assistant media cannot be represented by Messages")
      if (part.type === "thinking") {
        const thinking = thinkingToMessages(part, options)
        if (thinking) content.push(thinking)
      }
      if (part.type === "text") content.push({ type: "text", text: part.text })
      if (part.type === "tool_call")
        content.push({
          type: "tool_use",
          id: sanitizeId(part.id),
          name: part.name,
          input: parseArguments(part.arguments),
        })
      if (part.type === "server_tool_use")
        content.push({
          type: "server_tool_use",
          id: sanitizeId(part.id),
          name: part.name,
          input: parseArguments(part.input),
        })
    }
    const last = messages.at(-1)
    if (last?.role === "assistant") {
      const previous =
        typeof last.content === "string" ?
          [{ type: "text" as const, text: last.content }]
        : last.content
      const existingIds = new Set(
        previous
          .filter((block) => block.type === "tool_use")
          .map((block) => block.id),
      )
      const appended = content.filter(
        (block) => block.type !== "tool_use" || !existingIds.has(block.id),
      )
      const meaningfulPrevious =
        (
          previous.length === 1
          && previous[0]?.type === "text"
          && previous[0].text === EMPTY_TEXT_PLACEHOLDER
        ) ?
          []
        : previous
      last.content =
        [...meaningfulPrevious, ...appended].length > 0 ?
          [...meaningfulPrevious, ...appended]
        : [{ type: "text", text: EMPTY_TEXT_PLACEHOLDER }]
    } else {
      messages.push({
        role: "assistant",
        content:
          content.length > 0 ?
            content
          : [{ type: "text", text: EMPTY_TEXT_PLACEHOLDER }],
      })
    }
  }
  flush()
  const generation = ir.generation
  const searchTool = webSearchToolDeclaration(ir)
  const effort = generation?.reasoning?.effort
  const claudeEffort: "low" | "medium" | "high" | "xhigh" | "max" | undefined =
    effort === "minimal" || effort === "low" ? "low"
    : effort === "medium" ? "medium"
    : effort === "high" ? "high"
    : effort === "xhigh" || effort === "max" ?
      options.preserveReasoningEffort ?
        effort
      : "high"
    : undefined
  return {
    model: ir.model,
    messages,
    max_tokens: generation?.maxOutputTokens ?? MAX_TOKENS_DEFAULT,
    service_tier: readAnthropicServiceTier(generation?.serviceTier),
    ...(systemText && { system }),
    ...(generation?.stopSequences && {
      stop_sequences: generation.stopSequences,
    }),
    ...(options.stream !== undefined && { stream: options.stream }),
    ...messagesSamplingFields(generation),
    ...(generation?.user && { metadata: { user_id: generation.user } }),
    ...(ir.tools?.length || searchTool ?
      {
        tools: [
          ...(searchTool ? [searchTool] : []),
          ...(ir.tools ?? []).map((tool) => ({
            name: tool.name,
            ...(tool.description && { description: tool.description }),
            input_schema: tool.parameters,
          })),
        ],
      }
    : {}),
    ...(ir.toolChoice && {
      tool_choice: {
        ...(ir.toolChoice.type === "tool" ?
          { type: "tool" as const, name: ir.toolChoice.name }
        : {
            type:
              ir.toolChoice.type === "required" ? ("any" as const)
              : ir.toolChoice.type === "none" ? ("none" as const)
              : ("auto" as const),
          }),
        // Anthropic has no request-level parallel switch; `false` means one
        // call per turn, which is exactly this flag on the chosen mode.
        ...(generation?.parallelToolCalls === false && {
          disable_parallel_tool_use: true,
        }),
      },
    }),
    ...(claudeEffort && { thinking: { type: "adaptive" as const } }),
    ...messagesOutputConfig(generation, claudeEffort),
  }
}

function messagesSamplingFields(
  generation: RequestIR["generation"],
): Pick<AnthropicMessagesPayload, "temperature" | "top_p" | "top_k"> {
  return {
    ...(generation?.temperature !== undefined && {
      temperature: generation.temperature,
    }),
    ...(generation?.topP !== undefined && { top_p: generation.topP }),
    ...(generation?.topK !== undefined && { top_k: generation.topK }),
  }
}

function messagesOutputConfig(
  generation: RequestIR["generation"],
  effort?: "low" | "medium" | "high" | "xhigh" | "max",
): Pick<AnthropicMessagesPayload, "output_config"> {
  const textFormat = generation?.textFormat
  if (!effort && textFormat?.type !== "json_schema") return {}
  return {
    output_config: {
      ...(effort && { effort }),
      ...(textFormat?.type === "json_schema" && {
        format: {
          type: "json_schema",
          schema: (textFormat.jsonSchema.schema
            ?? textFormat.jsonSchema) as Record<string, unknown>,
        },
      }),
    },
  }
}
