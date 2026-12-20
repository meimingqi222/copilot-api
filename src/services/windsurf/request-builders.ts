import { createHash } from "node:crypto"

import type {
  ChatCompletionsPayload,
  ContentPart,
  Message,
  Tool,
} from "~/services/protocols/chat/types"
import { normalizeCompatRoles } from "~/services/protocols/openai-compat-payload"

import {
  extractReasoningBlockText,
  extractReasoningPartsText,
  extractReasoningTextAlias,
  extractSignatureAlias,
} from "~/lib/thinking"

import {
  sanitizeWindsurfSystemPrompt,
  sanitizeWindsurfToolDescription,
} from "./content-policy-sanitizer"
import { buildWindsurfClientMetadata } from "./metadata"
import { ProtobufEncoder, encodeConnectRequest } from "./protobuf"
import { nextWindsurfSessionTurnIndex } from "./session-turn"
import {
  getWindsurfSignatureType,
  getWindsurfGeminiThought,
  getWindsurfRememberedThinking,
} from "~/services/windsurf/thinking-signatures"
import type { AnthropicMessagesPayload } from "~/services/protocols/anthropic/types"
import { normalizeWindsurfToolSchema } from "~/services/windsurf/tool-schema"
import {
  orderWindsurfPrompts,
  windsurfInstruction,
  windsurfMessagesPrompts,
  type WindsurfPrompt,
} from "~/services/windsurf/messages-prompts"

// ── Enum constants (aligned with oh-my-pi generated protobuf) ──────────────────

const ChatMessageSource = {
  UNSPECIFIED: 0,
  USER: 1,
  SYSTEM: 2,
  UNKNOWN: 3,
  TOOL: 4,
  SYSTEM_PROMPT: 5,
} as const

const ChatMessageRequestType = {
  UNSPECIFIED: 0,
  GENERAL: 1,
  CONTEXT_CHECK: 2,
  PLAN: 3,
  COMMAND: 4,
  CASCADE: 5,
  EVAL: 6,
  WINDSURF_REVIEW: 7,
  VIBE_AND_REPLACE: 8,
  DEEPWIKI: 9,
} as const

const ConversationalPlannerMode = {
  UNSPECIFIED: 0,
  DEFAULT: 1,
  READ_ONLY: 2,
  NO_TOOL: 3,
  EXPLORE: 4,
  PLANNING: 5,
  AUTO: 6,
} as const

const CacheControlType = {
  UNSPECIFIED: 0,
  EPHEMERAL: 1,
} as const

const DEFAULT_WINDSURF_SYSTEM_PROMPT =
  "You are Cascade, a powerful coding assistant."

// ── Deterministic message ids (mirrors oh-my-pi) ───────────────────────────────

function deterministicUuid(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex")
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `${["8", "9", "a", "b"][Number.parseInt(hash.slice(16, 17), 16) % 4]}${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join("-")
}

// ── Message content serialisation ────────────────────────────────────────────

function extractImageBase64(url: string): string | undefined {
  const match = url.match(/^data:[^;]+;base64,(.+)$/)
  return match?.[1]
}

function extractImageMimeType(url: string): string | undefined {
  const base64 = extractImageBase64(url)
  if (!base64) return undefined
  const bytes = Buffer.from(base64.slice(0, 32), "base64")
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png"
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg"
  if (/^GIF8[79]a/.test(bytes.toString("ascii", 0, 6))) return "image/gif"
  if (
    bytes.toString("ascii", 0, 4) === "RIFF"
    && bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp"
  return undefined
}

function serializeMessageContent(content: Message["content"]): {
  text: string
  images: Array<{ base64: string; mimeType: string }>
} {
  if (typeof content === "string") return { text: content, images: [] }

  const parts = content ?? []
  let text = ""
  const images: Array<{ base64: string; mimeType: string }> = []

  for (const item of parts) {
    switch (item.type) {
      case "text":
      case "output_text": {
        text += item.text
        break
      }
      case "image_url": {
        const base64 = extractImageBase64(item.image_url.url)
        if (base64) {
          images.push({
            base64,
            mimeType: extractImageMimeType(item.image_url.url) ?? "image/png",
          })
        }
        break
      }
      case "reasoning":
      case "thinking": {
        // reasoning/thinking parts are handled separately for assistant messages
        break
      }
      default: {
        break
      }
    }
  }
  return { text, images }
}

// ── Request-side message builders ─────────────────────────────────────────────

/**
 * Rough upper bound on the encoded request, used only to pre-size the encoder
 * so it does not double its way up (which leaves the final buffer at up to 2x
 * the payload with two copies briefly live). Cheap and approximate on purpose:
 * `String.length` under-counts multi-byte text, and growth still covers a miss.
 */
function estimateRequestBytes(payload: ChatCompletionsPayload): number {
  let bytes = 4096 // metadata, config, tool choice, cache options, ids
  for (const message of payload.messages) {
    bytes += 128 // per-turn ids, enums, framing
    const { content } = message
    if (typeof content === "string") {
      bytes += content.length
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part.type === "text" || part.type === "output_text") {
          bytes += part.text.length
        } else if (part.type === "image_url") {
          bytes += part.image_url.url.length
        }
      }
    }
    // Only what `resolveAssistantReasoning` would actually pick, so the estimate
    // tracks what gets written rather than summing every spelling — including
    // its content-part fallback, which is where a long chain of thought lands
    // when the client replays reasoning as parts rather than a top-level field.
    const reasoningAlias = extractReasoningTextAlias(message)
    if (reasoningAlias === undefined) {
      // Length only; `extractReasoningPartsText` would concatenate the parts
      // into a throwaway copy of the whole chain of thought just to measure it.
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part.type !== "reasoning" && part.type !== "thinking") continue
          bytes += (extractReasoningBlockText(part) ?? "").length
        }
      }
    } else {
      bytes += reasoningAlias.length
    }
    for (const tc of message.tool_calls ?? []) {
      bytes += tc.function.arguments.length + tc.function.name.length + 64
    }
  }
  for (const tool of payload.tools ?? []) {
    // Cheap approximation on purpose: the real schema is stringified once in
    // buildToolDef. Stringifying here too would double that cost per tool per
    // request just to size a hint growth already covers when missed.
    bytes +=
      tool.function.name.length + (tool.function.description?.length ?? 0) + 512
  }
  return bytes
}

/**
 * Non-blank test that does not allocate. `text.trim()` copies the whole string
 * just to check emptiness, which on a long conversation means one throwaway
 * copy of every message body.
 */
const NON_WHITESPACE = /\S/
function hasText(value: string): boolean {
  return NON_WHITESPACE.test(value)
}

function writeImages(
  prompt: ProtobufEncoder,
  images: Array<{ base64: string; mimeType: string }>,
): void {
  for (const image of images) {
    prompt.writeNested(10, (img) => {
      img.writeString(1, image.base64)
      img.writeString(2, image.mimeType)
    })
  }
}

/**
 * Appends one ChatMessagePrompt to `request` in place, returning false when the
 * message carries nothing worth sending.
 *
 * Writes straight into the request buffer rather than building a per-turn
 * encoder: on a long agent history the child encoders were the dominant
 * allocation, since every turn's bytes were built once and then copied again
 * into the parent.
 */
function writeChatMessagePrompt(
  request: ProtobufEncoder,
  opts: {
    message: WindsurfPrompt
    index: number
    cascadeId: string
    requestModel: string
  },
): boolean {
  const { message, index, cascadeId, requestModel } = opts

  if (message.role === "user") {
    const { text, images } = serializeMessageContent(message.content)
    if (!hasText(text) && images.length === 0) return false

    request.writeNested(3, (prompt) => {
      prompt.writeString(
        1,
        deterministicUuid(`${cascadeId}\0${index}\0${message.role}`),
      )
      prompt.writeVarint(2, ChatMessageSource.USER)
      if (text) prompt.writeString(3, text)
      writeImages(prompt, images)
      if (message.cache) prompt.writeMessage(8, buildSystemPromptCacheOptions())
    })
    return true
  }

  if (message.role === "assistant") {
    const content = serializeMessageContent(message.content)
    const toolCalls = message.tool_calls ?? []
    const reasoningText = resolveAssistantReasoning(message)
    const geminiSignature = getWindsurfGeminiThought(
      cascadeId,
      requestModel,
      toolCalls.map((call) => call.id),
      content.text,
    )
    const clientSignature = resolveAssistantSignature(message, reasoningText)
    const rememberedThinking =
      requestModel && !geminiSignature && !clientSignature && reasoningText ?
        getWindsurfRememberedThinking(cascadeId, requestModel, reasoningText)
      : undefined
    const reasoningSignature =
      geminiSignature ?? clientSignature ?? rememberedThinking?.signature
    // `reasoningSignature` is only ever set alongside `reasoningText`, so it
    // cannot on its own keep an otherwise empty turn alive.
    if (!hasText(content.text) && !reasoningText && toolCalls.length === 0) {
      return false
    }

    request.writeNested(3, (prompt) => {
      prompt.writeString(
        1,
        deterministicUuid(`${cascadeId}\0${index}\0assistant`),
      )
      prompt.writeVarint(2, ChatMessageSource.SYSTEM)
      if (content.text) prompt.writeString(3, content.text)

      for (const tc of toolCalls) {
        prompt.writeNested(6, (tcMsg) => {
          tcMsg.writeString(1, tc.id)
          tcMsg.writeString(2, tc.function.name)
          tcMsg.writeString(3, tc.function.arguments)
        })
      }

      if (reasoningText) {
        prompt.writeString(11, reasoningText)
      }
      if (reasoningSignature) {
        prompt.writeString(12, reasoningSignature)
        const signatureType =
          geminiSignature ? "gemini" : (
            rememberedThinking?.type
            || getWindsurfSignatureType(reasoningSignature)
          )
        prompt.writeString(18, signatureType)
        if (signatureType === "gemini" || rememberedThinking)
          prompt.writeString(22, requestModel)
      }
      if (message.cache) prompt.writeMessage(8, buildSystemPromptCacheOptions())
    })
    return true
  }

  if (message.role === "tool") {
    const { text, images } = serializeMessageContent(message.content)
    const toolCallId = message.tool_call_id
    if ((!hasText(text) && images.length === 0) || !toolCallId) {
      return false
    }

    request.writeNested(3, (prompt) => {
      prompt.writeString(
        1,
        deterministicUuid(`${cascadeId}\0${index}\0tool\0${toolCallId}`),
      )
      prompt.writeVarint(2, ChatMessageSource.TOOL)
      if (text) prompt.writeString(3, text)
      prompt.writeString(7, toolCallId)
      writeImages(prompt, images)
      if (message.cache) prompt.writeMessage(8, buildSystemPromptCacheOptions())
    })
    return true
  }

  return false
}

/** Each signed block needs its own prompt; an aggregate signature signs none of them. */
function splitAssistantThinking(message: Message): Array<Message> {
  if (message.role !== "assistant") return [message]
  let parts: Array<ContentPart> | undefined
  if (
    Array.isArray(message.content)
    && message.content.some(
      (part) => part.type === "reasoning" || part.type === "thinking",
    )
  )
    parts = message.content
  else if ((message.reasoning_details?.length ?? 0) > 1) {
    const details = message.reasoning_details!.map((detail) => ({
      type: "reasoning" as const,
      text: extractReasoningBlockText(detail) ?? "",
      ...(detail.signature ? { signature: detail.signature } : {}),
    }))
    const text = extractReasoningTextAlias(message)
    const joined = details.map((part) => part.text ?? "").join("")
    const spaced = details.map((part) => part.text ?? "").join("\n\n")
    if (text && text !== joined && text !== spaced) return [message]
    parts = [
      ...details,
      { type: "text", text: serializeMessageContent(message.content).text },
    ]
  }
  if (!parts) return [message]
  const singleThinking =
    parts.filter(
      (part) => part.type === "reasoning" || part.type === "thinking",
    ).length === 1
  const prompts: Array<Message> = []
  for (const part of parts) {
    if (part.type === "reasoning" || part.type === "thinking") {
      const text = extractReasoningBlockText(part)
      if (text) {
        const signature =
          part.signature
          ?? (singleThinking ?
            resolveAssistantSignature(message, text)
          : undefined)
        prompts.push({
          role: "assistant",
          content: null,
          reasoning_text: text,
          ...(signature ? { signature } : {}),
        })
      }
    } else if (part.type === "text" || part.type === "output_text") {
      if (!part.text) continue
      const previous = prompts.at(-1)
      if (previous) previous.content = `${previous.content ?? ""}${part.text}`
      else prompts.push({ role: "assistant", content: part.text })
    }
  }
  if (message.tool_calls?.length) {
    if (!prompts.length) prompts.push({ role: "assistant", content: null })
    prompts.at(-1)!.tool_calls = message.tool_calls
  }
  return prompts
}

function resolveAssistantReasoning(message: Message): string {
  // Falls through to the parts when the message carries no top-level
  // reasoning — including when it carries only an empty one, which
  // `extractReasoningTextAlias` reports as absent.
  return (
    extractReasoningTextAlias(message)
    ?? extractReasoningPartsText(message.content)
  )
}

/**
 * Signature covering the whole of `reasoningText`, or undefined.
 *
 * Each prompt carries one text/signature pair; separately signed blocks are
 * split before this point. Reject ambiguous aggregate aliases when an unsplit
 * message still contains independently signed segments.
 */
function resolveAssistantSignature(
  message: Message,
  reasoningText: string,
): string | undefined {
  // Nothing to sign — never emit a signature-only assistant prompt.
  if (!reasoningText) return undefined

  // Top-level signature, trusted only when it provably pairs with the whole of
  // `reasoningText`. Two conditions, both required:
  //  1. `reasoningText` is exactly the message's top-level reasoning text —
  //     otherwise the signature has no paired text and would be signing the
  //     concatenation of content parts instead.
  //  2. The message carries no independently-signed segments (`reasoning_details`
  //     entries or reasoning/thinking content parts) — those indicate the
  //     reasoning was assembled from several signed blocks, so no single
  //     top-level signature can be shown to cover the concatenation.
  const topLevel = extractSignatureAlias(message)
  if (topLevel && reasoningText === extractReasoningTextAlias(message)) {
    const hasSignedSegments =
      (message.reasoning_details?.some((detail) => detail.signature) ?? false)
      || (Array.isArray(message.content)
        && message.content.some(
          (part) =>
            (part.type === "reasoning" || part.type === "thinking")
            && part.signature,
        ))
    if (!hasSignedSegments) {
      return topLevel
    }
  }

  const detailSignature = message.reasoning_details?.find(
    (detail) => detail.text === reasoningText && detail.signature,
  )?.signature
  if (detailSignature) return detailSignature

  if (!Array.isArray(message.content)) return undefined
  for (const part of message.content) {
    if (part.type !== "reasoning" && part.type !== "thinking") continue
    if (!part.signature) continue
    const partText = extractReasoningBlockText(part) ?? ""
    if (partText === reasoningText) return part.signature
  }
  return undefined
}

export function resolveSystemPrompt(payload: ChatCompletionsPayload): string {
  const firstTurn = payload.messages.findIndex(
    (message) => message.role !== "system",
  )
  const texts = payload.messages
    .slice(0, firstTurn < 0 ? undefined : firstTurn)
    .map((m) => windsurfInstruction(serializeMessageContent(m.content).text))
    .filter((text) => hasText(text))
  const joined = texts.join("\n\n") || DEFAULT_WINDSURF_SYSTEM_PROMPT
  return sanitizeWindsurfSystemPrompt(joined)
}

// ── Tool-definition builder ────────────────────────────────────────────────────

function buildToolDef(tool: Tool, requestModel: string): ProtobufEncoder {
  const t = new ProtobufEncoder()
  t.writeString(1, tool.function.name)
  t.writeString(2, tool.function.description || tool.function.name)
  t.writeString(
    3,
    JSON.stringify(
      normalizeWindsurfToolSchema(tool.function.parameters, requestModel),
    ),
  )
  t.writeBool(12, tool.function.strict ?? false)
  return t
}

// ── Configuration block (oh-my-pi CompletionConfiguration) ─────────────────────

function buildConfiguration(payload: ChatCompletionsPayload): ProtobufEncoder {
  // Native devin-cli (3000.6.2–3000.11.3 captures) sends temperature 1,
  // top_p 0.95, top_k 40, max_newlines 400 and no stop patterns on every
  // model; Devin serves each model tuned for those. Synthetic `<|user|>`-style
  // stops could cut legitimate output, so only the client's own are sent.
  const stopPatterns =
    typeof payload.stop === "string" ? [payload.stop] : (payload.stop ?? [])

  // SWE rejects a zero temperature or top_p with invalid_argument; use
  // near-greedy sampling instead.
  const temperature =
    payload.temperature === 0 ? 0.000001 : (payload.temperature ?? 1)
  const topP = payload.top_p === 0 ? 0.000001 : (payload.top_p ?? 0.95)
  const cfg = new ProtobufEncoder()
  cfg.writeVarint(1, 1) // num_completions
  cfg.writeVarint(
    2,
    payload.max_tokens ?? payload.max_completion_tokens ?? 64000,
  )
  cfg.writeVarint(3, 400) // max_newlines
  cfg.writeDouble(5, temperature) // temperature
  cfg.writeVarint(7, 40) // top_k
  cfg.writeDouble(8, topP) // top_p
  for (const pattern of stopPatterns) {
    cfg.writeString(9, pattern)
  }
  return cfg
}

function buildToolChoice(payload: ChatCompletionsPayload): ProtobufEncoder {
  const choice = new ProtobufEncoder()
  if (typeof payload.tool_choice === "object" && payload.tool_choice) {
    choice.writeString(2, payload.tool_choice.function.name)
  } else {
    choice.writeString(1, payload.tool_choice ?? "auto")
  }
  return choice
}

function buildSystemPromptCacheOptions(): ProtobufEncoder {
  const opts = new ProtobufEncoder()
  opts.writeVarint(1, CacheControlType.EPHEMERAL)
  return opts
}

/**
 * Thread session metadata (field 15), matching native devin-cli / CPA
 * `BuildDevinGetChatMessageRequest`:
 * - f15.1: sessionId (stable cascadeId, prompt-cache key)
 * - f15.2: turnIndex, per-session monotonic ordinal, omitted when 0
 * - f15.3: 4 (fixed)
 * - f15.4: 14, emitted on user-turn boundaries
 */
function buildThreadSessionMetadata(
  payload: ChatCompletionsPayload,
  cascadeId: string,
  usedTurnIndex: number,
): ProtobufEncoder {
  const f15 = new ProtobufEncoder()
  f15.writeString(1, cascadeId)
  // An explicit turn index reuses the first attempt's ordinal across
  // same-turn retries; callers that omit it must advance the counter first.
  if (usedTurnIndex > 0) {
    f15.writeVarint(2, usedTurnIndex)
  }
  f15.writeVarint(3, 4)
  if (isUserTurnBoundary(payload, usedTurnIndex)) {
    f15.writeVarint(4, 14)
  }
  return f15
}

/**
 * Native devin-cli emits f15.4=14 on user-turn boundaries: last turn is user
 * and (first turn, or previous turn is not user).
 */
function isUserTurnBoundary(
  payload: ChatCompletionsPayload,
  turnIndex: number,
): boolean {
  const roles: Array<string> = []
  for (const message of payload.messages) {
    switch (message.role) {
      case "system": {
        continue
      }
      case "user": {
        // Skip empty turns the same way writeChatMessagePrompt does.
        const { text, images } = serializeMessageContent(message.content)
        if (!hasText(text) && images.length === 0) continue
        roles.push("user")
        break
      }
      case "assistant": {
        const content = serializeMessageContent(message.content)
        const toolCalls = message.tool_calls ?? []
        const reasoningText = resolveAssistantReasoning(message)
        if (
          !hasText(content.text)
          && !reasoningText
          && toolCalls.length === 0
        ) {
          continue
        }
        roles.push("assistant")
        break
      }
      case "tool": {
        const { text, images } = serializeMessageContent(message.content)
        if ((!hasText(text) && images.length === 0) || !message.tool_call_id) {
          continue
        }
        roles.push("tool")
        break
      }
      default: {
        break
      }
    }
  }
  if (roles.length === 0 || roles.at(-1) !== "user") return false
  if (turnIndex === 0) return true
  if (roles.length < 2) return true
  return roles.at(-2) !== "user"
}

// ── Full request builder ───────────────────────────────────────────────────────

export async function buildRequest(opts: {
  payload: ChatCompletionsPayload
  messagesPayload?: AnthropicMessagesPayload
  unsigned?: boolean
  apiKey: string
  requestModel: string
  /** The model's catalog `supports_parallel_tool_calls`; field 11 is its negation. */
  parallelToolCalls?: boolean
  /** Stable cascade_id (field 16) - reuse across turns for prompt cache. */
  cascadeId: string
  /** Stable per-conversation prompt_id (field 17). */
  promptId?: string
  /**
   * Explicit per-session turn ordinal (field 15.2). When omitted, the
   * per-session counter advances. Pass the first attempt's index to reuse
   * it across same-turn retries instead of consuming a new ordinal.
   */
  turnIndex?: number
  /**
   * Short-lived userJwt from the GetUserJwt exchange, carried in
   * Metadata.user_jwt (field 21). Real Windsurf sends it on every chat
   * request (oh-my-pi devin.ts line 514); omitting it is detectable.
   */
  userJwt?: string
  signal?: AbortSignal
  onEncoded?: (metrics: {
    protobufBytes: number
    wireBytes: number
    turnIndex: number
    signedThinking: boolean
    estimatedTokens: number
  }) => void
}): Promise<Uint8Array> {
  opts.signal?.throwIfAborted()
  const {
    payload: originalPayload,
    apiKey,
    requestModel,
    cascadeId,
    promptId,
    turnIndex,
    userJwt,
  } = opts
  // Share strict-backend role normalization without mutating caller history.
  const payload = {
    ...originalPayload,
    messages: originalPayload.messages.map((message) => ({ ...message })),
  }
  normalizeCompatRoles(payload.messages)
  const request = new ProtobufEncoder(estimateRequestBytes(payload))

  request.writeMessage(1, buildWindsurfClientMetadata(apiKey, userJwt))
  const nativeTools: Array<Tool> | undefined = opts.messagesPayload?.tools
    ?.filter((tool) => "input_schema" in tool)
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema,
      },
    }))
  const tools =
    (
      payload.tool_choice === "none"
      || opts.messagesPayload?.tool_choice?.type === "none"
    ) ?
      []
    : (nativeTools ?? payload.tools?.filter(Boolean) ?? [])
  const described: Array<string> = []
  const definitions = tools.map((tool) => {
    const { name, description } = tool.function
    if (!description) return tool
    const clean = sanitizeWindsurfToolDescription(name, description).trim()
    // Keep ordinary SWE descriptions on the tool as in Devin. Oversized
    // definitions still need the full prompt copy to avoid the 7000-char cap.
    if (/^swe-\d/i.test(requestModel) && clean.length <= 7000)
      return { ...tool, function: { ...tool.function, description: clean } }
    described.push(`<tool name="${name}">\n${clean}\n</tool>`)
    return {
      ...tool,
      function: {
        ...tool.function,
        description: `Described under <tool name="${name}"> in <tool_descriptions>, in the instructions.`,
      },
    }
  })
  const toolInstructions =
    described.length ?
      `<tool_descriptions>\n${described.join("\n")}\n</tool_descriptions>`
    : ""
  let prompts: Array<WindsurfPrompt>
  let systemPromptText: string
  if (opts.messagesPayload) {
    const native = windsurfMessagesPrompts(opts.messagesPayload)
    prompts = orderWindsurfPrompts(native.messages)
    systemPromptText =
      native.instructions
        .map((message) => serializeMessageContent(message.content).text)
        .filter(hasText)
        .join("\n\n") || DEFAULT_WINDSURF_SYSTEM_PROMPT
  } else {
    systemPromptText = resolveSystemPrompt(payload)
    const firstTurn = payload.messages.findIndex(
      (message) => message.role !== "system",
    )
    prompts = orderWindsurfPrompts(
      firstTurn < 0 ?
        []
      : payload.messages.slice(firstTurn).flatMap(splitAssistantThinking),
    )
  }
  // GetChatMessageRequest.prompt (field 2) is the single system prompt slot;
  // the native CLI and oh-my-pi put every instruction there. System blocks
  // must never ride the conversation as USER prompts (that changes the turn
  // framing the model sees).
  const promptField = [toolInstructions, systemPromptText]
    .filter(Boolean)
    .join("\n\n")
  request.writeString(2, promptField)
  if (opts.unsigned) prompts = prompts.map(withoutWindsurfSignature)
  let signedThinking = false
  let estimatedTokens = 0
  for (const [index, message] of prompts.entries()) {
    const { text, images } = serializeMessageContent(message.content)
    estimatedTokens +=
      Math.ceil(
        (Buffer.byteLength(text)
          + Buffer.byteLength(resolveAssistantReasoning(message)))
          / 4,
      )
      + images.length * 1600
    for (const call of message.tool_calls ?? [])
      estimatedTokens += Math.ceil(
        Buffer.byteLength(call.function.name + call.function.arguments) / 4,
      )
    const reasoning = resolveAssistantReasoning(message)
    signedThinking ||= Boolean(
      resolveAssistantSignature(message, reasoning)
        || (!opts.unsigned
          && (getWindsurfGeminiThought(
            cascadeId,
            requestModel,
            (message.tool_calls ?? []).map((call) => call.id),
            text,
          )
            || (reasoning
              && getWindsurfRememberedThinking(
                cascadeId,
                requestModel,
                reasoning,
              )))),
    )
    writeChatMessagePrompt(request, {
      message,
      index,
      cascadeId,
      requestModel: opts.unsigned ? "" : requestModel,
    })
  }

  request.writeVarint(7, ChatMessageRequestType.CASCADE)
  request.writeMessage(8, buildConfiguration(payload))

  for (const tool of definitions) {
    const definition = buildToolDef(tool, requestModel)
    request.writeMessage(10, definition)
    estimatedTokens += Math.ceil(definition.toUint8Array().byteLength / 4)
  }
  estimatedTokens += Math.ceil(Buffer.byteLength(promptField) / 4)

  request.writeBool(11, !opts.parallelToolCalls) // disable_parallel_tool_calls
  request.writeMessage(12, buildToolChoice(payload))
  request.writeMessage(13, buildSystemPromptCacheOptions())
  // Resolve here (not inside the helper) so the reported index is exactly
  // the one placed on the wire.
  const usedTurnIndex = turnIndex ?? nextWindsurfSessionTurnIndex(cascadeId)
  request.writeMessage(
    15,
    buildThreadSessionMetadata(payload, cascadeId, usedTurnIndex),
  )
  request.writeString(16, cascadeId)
  if (promptId) {
    request.writeString(17, promptId)
  }
  request.writeVarint(20, ConversationalPlannerMode.DEFAULT)
  request.writeString(21, requestModel)
  // Field 22 (session_id / execution_id): intentionally omitted.
  // CPA's BuildDevinGetChatMessageRequest never writes it; KV-cache affinity
  // rides on stable f15.1 (session) + f16 (cascade). A per-request random
  // UUID here overrode that affinity upstream and zeroed prompt-cache hits.

  // Small bodies stay plain; large histories compress off the event loop.
  const protobuf = request.toUint8Array()
  const framed = await encodeConnectRequest(protobuf, opts.signal)
  opts.onEncoded?.({
    protobufBytes: protobuf.byteLength,
    wireBytes: framed.byteLength,
    turnIndex: usedTurnIndex,
    signedThinking,
    estimatedTokens,
  })
  return framed
}

function withoutWindsurfSignature(message: WindsurfPrompt): WindsurfPrompt {
  if (message.role !== "assistant") return message
  // Retrying unsigned drops the rejected reasoning too, never pairing an old
  // signature with edited text or loosening replay integrity for other requests.
  return {
    ...message,
    reasoning_text: undefined,
    reasoning_content: undefined,
    reasoning: undefined,
    reasoning_details: undefined,
    signature: undefined,
    reasoning_signature: undefined,
    thinking_signature: undefined,
    reasoning_opaque: undefined,
    content:
      Array.isArray(message.content) ?
        message.content.filter(
          (part) => part.type !== "thinking" && part.type !== "reasoning",
        )
      : message.content,
  }
}
