/**
 * Chat Completions ↔ Gemini App's single user message.
 *
 * ProcessQuery takes one user text per turn and keeps no history (temporary
 * chat), so every turn replays the whole conversation as one prompt. It has
 * no client function channel either: tools are declared in the prompt and
 * the model asks for one in a ```tool_call fence holding
 * `{"name": …, "arguments": {…}}`. The wording follows gemini-app2api (MIT,
 * see GEMINI-APP2API-LICENSE), whose instructions keep the model from trying
 * its own internal tool channel.
 */

import { createHash, randomUUID } from "node:crypto"

import { HTTPError, LocalPayloadUnsupportedError } from "~/lib/error"
import type {
  ChatCompletionsPayload,
  Message,
} from "~/services/protocols/chat/types"
import { detectCompatImageMimeType } from "~/services/protocols/openai-compat-payload"

import { decodeGeminiAppImage, MAX_IMAGE_BYTES } from "./image"
import {
  compileGeminiAppToolPolicy,
  GeminiAppToolProtocolError,
  isPlainRecord,
  normalizeGeminiAppResponseFormat,
  parseBoundedJson,
  stripGeminiAppToolAnnotations,
  TOOL_LIMITS,
  validateGeminiAppToolArguments,
  type GeminiAppToolPolicy,
} from "./tool-protocol"

const PROMPT_MAX_BYTES = 4 * 1024 * 1024
const MAX_ATTACHMENTS = 256
const MAX_TOTAL_ATTACHMENT_BYTES = 256 * 1024 * 1024

type Tools = NonNullable<ChatCompletionsPayload["tools"]>

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

/** An image part's bytes, named after its place in the conversation. */
export interface GeminiAppImage {
  name: string
  mimeType: string
  data: Buffer
  digest: string
}

/**
 * Collects the images a prompt refers to. Numbering is conversation-wide, so
 * a continued turn starts after the images the conversation already holds.
 */
interface ImageSink {
  first: number
  images: Array<GeminiAppImage>
  /** Decoded bytes of the attachments collected by this sink. */
  bytes: number
}

type ImagePart = Extract<
  Exclude<Message["content"], string | null>[number],
  { type: "image_url" }
>

/** Parts are decoded once per request, however many times they are read. */
const decoded = new WeakMap<ImagePart, Omit<GeminiAppImage, "name">>()

function decodeImage(part: ImagePart): Omit<GeminiAppImage, "name"> {
  const known = decoded.get(part)
  if (known) return known
  const url = part.image_url.url
  const marker = url.indexOf(";base64,")
  if (!url.startsWith("data:") || marker < 0) {
    throw new LocalPayloadUnsupportedError(
      "Gemini App could not read an image that is not a base64 data URL",
    )
  }
  const raw = Buffer.from(url.slice(marker + 8), "base64")
  if (!raw.length || raw.length > MAX_IMAGE_BYTES) {
    throw new LocalPayloadUnsupportedError(
      "Gemini App takes images up to 20 MB",
    )
  }
  // Clients mislabel images (a JPEG sent as image/png); the bytes decide.
  let mimeType =
    detectCompatImageMimeType(raw) ?? url.slice(5, marker).toLowerCase()
  if (mimeType === "image/jpg") mimeType = "image/jpeg"
  if (!IMAGE_EXTENSIONS[mimeType]) {
    throw new LocalPayloadUnsupportedError(
      `Gemini App takes PNG, JPEG, WebP or GIF images, not ${mimeType || "unknown"}`,
    )
  }
  const imageBytes = decodeGeminiAppImage(raw, mimeType)
  const image = {
    mimeType,
    data: imageBytes.data,
    digest: createHash("sha256").update(imageBytes.data).digest("hex"),
  }
  decoded.set(part, image)
  return image
}

type FilePart = Extract<
  Exclude<Message["content"], string | null>[number],
  { type: "file" }
>

const decodedFiles = new WeakMap<FilePart, Omit<GeminiAppImage, "name">>()

/** A PDF as the App takes it: uploaded like an image, attached as a document. */
function decodeDocument(part: FilePart): Omit<GeminiAppImage, "name"> {
  const known = decodedFiles.get(part)
  if (known) return known
  const match = /^data:application\/pdf;base64,/i.exec(part.file.file_data)
  if (!match) {
    throw new LocalPayloadUnsupportedError(
      "Gemini App takes files only as base64 PDF data URLs",
    )
  }
  const data = Buffer.from(part.file.file_data.slice(match[0].length), "base64")
  if (data.length > MAX_IMAGE_BYTES) {
    throw new LocalPayloadUnsupportedError("Gemini App takes PDFs up to 20 MB")
  }
  const head = data.subarray(0, 1024).toString("latin1")
  const tail = data.subarray(-4096).toString("latin1")
  if (!/%PDF-[12]\.\d/.test(head) || !tail.includes("%%EOF")) {
    throw new LocalPayloadUnsupportedError(
      "Gemini App received an unreadable PDF",
    )
  }
  const file = {
    mimeType: "application/pdf",
    data,
    digest: createHash("sha256").update(data).digest("hex"),
  }
  decodedFiles.set(part, file)
  return file
}

/**
 * The message as prompt text. Each image or PDF becomes a line naming the
 * attachment that carries it; without `sink` (system text) they are refused.
 */
export function messageText(message: Message, sink?: ImageSink): string {
  const { content } = message
  if (typeof content === "string") return content
  if (!content) return ""
  return content
    .map((part) => {
      if (part.type === "image_url") {
        if (!sink) {
          throw new LocalPayloadUnsupportedError(
            "Gemini App takes images only in conversation messages",
          )
        }
        const image = decodeImage(part)
        const n = sink.first + sink.images.length + 1
        if (n > MAX_ATTACHMENTS)
          throw new LocalPayloadUnsupportedError(
            "Gemini App takes at most 256 attachments",
          )
        if (sink.bytes + image.data.length > MAX_TOTAL_ATTACHMENT_BYTES)
          throw new LocalPayloadUnsupportedError(
            "Gemini App attachments exceed 256 MB",
          )
        sink.bytes += image.data.length
        const name = `image-${n}.${IMAGE_EXTENSIONS[image.mimeType]}`
        sink.images.push({ ...image, name })
        return `\n[Attached user image ${n}: ${name}]\n`
      }
      if (part.type === "file") {
        if (!sink) {
          throw new LocalPayloadUnsupportedError(
            "Gemini App takes files only in conversation messages",
          )
        }
        // Documents share the image numbering, as gemini-app2api's do.
        const file = decodeDocument(part)
        const n = sink.first + sink.images.length + 1
        if (n > MAX_ATTACHMENTS)
          throw new LocalPayloadUnsupportedError(
            "Gemini App takes at most 256 attachments",
          )
        if (sink.bytes + file.data.length > MAX_TOTAL_ATTACHMENT_BYTES)
          throw new LocalPayloadUnsupportedError(
            "Gemini App attachments exceed 256 MB",
          )
        sink.bytes += file.data.length
        const name = `document-${n}.pdf`
        sink.images.push({ ...file, name })
        return `\n[Attached user document ${n}: ${name}]\n`
      }
      return part.type === "text" || part.type === "output_text" ?
          part.text
        : ""
    })
    .join("")
}

function countImages(messages: Array<Message>): number {
  let count = 0
  for (const { content } of messages) {
    if (Array.isArray(content)) {
      count += content.filter(
        (part) => part.type === "image_url" || part.type === "file",
      ).length
    }
  }
  return count
}

function toolResult(
  message: Message,
  name: string | undefined,
  sink: ImageSink,
  callIndex?: number,
): string {
  return (
    "[Caller tool result]\n"
    + JSON.stringify({
      tool_call_id: message.tool_call_id,
      ...(callIndex !== undefined ? { call_index: callIndex } : {}),
      ...(name ? { name } : {}),
      content: messageText(message, sink),
    })
  )
}

function toolInstruction(
  payload: ChatCompletionsPayload,
  tools: Tools,
  policy: GeminiAppToolPolicy,
): string {
  if (!tools.length) {
    return "Answer the latest user request now as the assistant. If caller tool results are present, use them to complete your answer. Never invent tool outputs. Never emit transcript role markers such as [Caller tool result], [User], or [Assistant]. Tool calls are prohibited for this turn. Do not emit a tool_call fence. For literal examples use a json fence."
  }
  const choice = policy.choice
  const forced = policy.forced
  return [
    "# Available Local Tools (caller-owned prompt protocol, NOT native function calling)",
    JSON.stringify(tools),
    "CRITICAL: Upstream native/internal function-calling channels are DISABLED on this backend and WILL return `INVALID_ARGUMENT: function does not exist` internally.",
    "NEVER invoke declared tools via native/internal tool-calling channels during reasoning or generation. Even if an internal tool channel reports `function does not exist`, ignore that internal error—declared tools ARE available exclusively as plain UTF-8 Markdown text in your visible assistant reply.",
    "To REQUEST execution, emit a top-level fenced block in your visible assistant text on separate lines:",
    "```tool_call",
    '{"name":"declared_name","arguments":{}}',
    "```",
    "Arguments must be a JSON object matching the declared schema. Emit one strict UTF-8 JSON object per tool_call block with properly escaped strings (for multiple calls, use separate tool_call blocks; no trailing commas or raw newlines in strings). Never invent tools or results.",
    "Only the caller executes tools. Wait for linked caller tool results before using results.",
    "After emitting your tool_call block(s), STOP your response immediately. Never emit, simulate, or echo [Caller tool result], [User], [Assistant], or any transcript role markers.",
    "A standalone top-level tool_call fence is reserved for actual requests; use json fences for literal examples. Inline references are text.",
    forced ? `You MUST request only ${forced}.`
    : choice === "required" ? "You MUST request at least one declared tool."
    : "Request tools only when needed.",
    ...(payload.parallel_tool_calls === false ?
      ["Request at most one tool call for this turn."]
    : []),
  ].join("\n")
}

function formatInstruction(payload: ChatCompletionsPayload): string {
  const format = normalizeGeminiAppResponseFormat(payload.response_format)
  if (!format) return ""
  if (format.type === "json_object") {
    return [
      "# Output Format Constraint (response_format: json_object)",
      "When providing your final assistant answer (not emitting a tool_call fence), output ONLY a single valid UTF-8 JSON object.",
      "Do not include surrounding prose, explanations, or markdown code fences.",
    ].join("\n")
  }
  const spec = format.json_schema
  return [
    "# Output Format Constraint (response_format: json_schema)",
    ...(spec.name !== undefined ? [`Schema name: ${spec.name}`] : []),
    ...(spec.description ? [`Description: ${spec.description}`] : []),
    ...(spec.strict !== undefined ? [`Strict: ${String(spec.strict)}`] : []),
    "When providing your final assistant answer (not emitting a tool_call fence), output ONLY a single valid UTF-8 JSON value strictly conforming to this JSON Schema.",
    "Do not include surrounding prose, explanations, or markdown code fences:",
    JSON.stringify(spec.schema),
  ].join("\n")
}

/** Tools the model may call this turn (none when tool_choice is "none"). */
export function geminiAppTools(payload: ChatCompletionsPayload): Tools {
  return payload.tool_choice === "none" ?
      []
    : (stripGeminiAppToolAnnotations(payload.tools ?? []) as Tools)
}

/** The whole conversation as one prompt; its images are added to `images`. */
export function buildGeminiAppPrompt(
  payload: ChatCompletionsPayload,
  images: Array<GeminiAppImage> = [],
): string {
  const policy = compileGeminiAppToolPolicy(
    payload.tools ?? [],
    payload.tool_choice,
  )
  const tools = policy.enabled ? geminiAppTools(payload) : []
  const sink = { first: 0, images, bytes: 0 }
  const systems: Array<string> = []
  const transcript: Array<string> = []
  const names = new Map<string, string>()
  for (const message of payload.messages) {
    if (message.role === "system" || message.role === "developer") {
      systems.push(messageText(message))
    } else if (message.role === "user") {
      transcript.push(`[User]\n${messageText(message, sink)}`)
    } else if (message.role === "assistant") {
      const calls = (message.tool_calls ?? []).map((call) => {
        names.set(call.id, call.function.name)
        let args: unknown = call.function.arguments
        try {
          args = JSON.parse(call.function.arguments)
        } catch {
          // Keep the raw text: the model still sees what it asked for.
        }
        return { id: call.id, name: call.function.name, arguments: args }
      })
      transcript.push(
        `[Assistant]\n${messageText(message, sink)}`
          + (calls.length ?
            `\n[Prior markdown tool_call fence requests; not execution proof]\n${JSON.stringify(calls)}`
          : ""),
      )
    } else {
      transcript.push(
        toolResult(
          message,
          message.name ?? names.get(message.tool_call_id ?? ""),
          sink,
        ),
      )
    }
  }
  if (!transcript.length) {
    throw new LocalPayloadUnsupportedError(
      "Gemini App needs at least one user message",
    )
  }
  const preamble = [
    systems.join("\n\n"),
    toolInstruction(payload, tools, policy),
    formatInstruction(payload),
  ]
    .filter(Boolean)
    .join("\n\n")
  return checkSize(
    `[System Instructions]\n${preamble}\n\n[Conversation]\n${transcript.join("\n\n")}${toolReminder(tools)}`,
  )
}

/**
 * What to send when the upstream conversation already holds everything up to
 * and including `messages[from - 1]` (the last assistant reply): only the
 * user and tool messages after it, plus the same closing reminder. Their
 * images are added to `images`, numbered after those already sent.
 */
export function buildGeminiAppDeltaPrompt(
  payload: ChatCompletionsPayload,
  from: number,
  images: Array<GeminiAppImage> = [],
  originalCallIds?: ReadonlyArray<string>,
): string {
  const policy = compileGeminiAppToolPolicy(
    payload.tools ?? [],
    payload.tool_choice,
  )
  const tools = policy.enabled ? geminiAppTools(payload) : []
  const sink = {
    first: countImages(payload.messages.slice(0, from)),
    images,
    bytes: 0,
  }
  const names = new Map(
    (payload.messages[from - 1]?.tool_calls ?? []).map((call) => [
      call.id,
      call.function.name,
    ]),
  )
  // The upstream saw the original fences, not the order in the client's echo.
  const indexes = new Map(originalCallIds?.map((id, index) => [id, index]))
  const parts = payload.messages
    .slice(from)
    .map((message) =>
      message.role === "user" ?
        `[User]\n${messageText(message, sink)}`
      : toolResult(
          message,
          message.name ?? names.get(message.tool_call_id ?? ""),
          sink,
          indexes.get(message.tool_call_id ?? ""),
        ),
    )
  const hasResults = payload.messages.slice(from).some((m) => m.role === "tool")
  const tail =
    tools.length ? toolReminder(tools)
    : hasResults ? `\n\n${toolInstruction(payload, tools, policy)}`
    : ""
  return checkSize(parts.join("\n\n") + tail)
}

function toolReminder(tools: Tools): string {
  return tools.length ?
      `\n\n[Tool Protocol Reminder]\nUpstream native/internal function-calling channels are disabled (\`INVALID_ARGUMENT: function does not exist\`). Never invoke tools through native/internal tool channels; to call \`${tools.map((t) => t.function.name).join("`, `")}\`, write a literal plain-text Markdown \`\`\`tool_call fenced JSON block in your visible assistant response. Stop immediately after your tool_call block(s) and never emit [Caller tool result] yourself.`
    : ""
}

function checkSize(prompt: string): string {
  if (Buffer.byteLength(prompt) > PROMPT_MAX_BYTES) {
    throw new LocalPayloadUnsupportedError(
      "Conversation exceeds Gemini App's 4 MB prompt limit",
    )
  }
  return prompt
}

// ---------------------------------------------------------------- output

export interface GeminiAppToolCall {
  id: string
  name: string
  arguments: string
}

export type GeminiAppFragment =
  | { kind: "text"; text: string }
  | { kind: "call"; call: GeminiAppToolCall }

function unreadable(reason: string): never {
  const message = `Gemini App returned ${reason}`
  throw new HTTPError(message, new Response(message, { status: 502 }), message)
}

const TOOL_FENCE = /^ {0,3}```[ \t]*tool_call[ \t]*$/
const FENCE = /^ {0,3}```/
const CALLER_RESULT_MARKER = "[Caller tool result]"

// The App sometimes leaves its grounding markers in the prose:
// `[span_0](start_span)…[span_0](end_span)` (gemini-app2api #29).
const SPAN_AT = /\[span_\d{1,6}\]\((?:start|end)_span\)/y
const SPAN_HEAD = "[span_"

/** Whether `tail` could still grow into a span marker. */
function couldBeSpanMarker(tail: string): boolean {
  if (tail.length <= SPAN_HEAD.length) return SPAN_HEAD.startsWith(tail)
  if (!tail.startsWith(SPAN_HEAD)) return false
  const rest = /^\d{1,6}(?:\](?:\((.*))?)?$/s.exec(tail.slice(SPAN_HEAD.length))
  if (!rest) return false
  const suffix = rest[1]
  return (
    suffix === undefined
    || "start_span)".startsWith(suffix)
    || "end_span)".startsWith(suffix)
  )
}

type WireState = "match" | "pending" | "none"
type LiteralState = "ok" | WireState

/**
 * Classifies an unquoted buffer against the internal `[Caller tool result]`
 * + `{"tool_call_id":` wire format (spaces, tabs, LF, CRLF and up to three
 * leading spaces). Returns "match" for a confirmed synthetic wire block,
 * "pending" for a valid prefix and "none" for ordinary text.
 */
function classifyCallerResultWire(str: string, jsonOnly = false): WireState {
  let i = 0
  const skipIndent = () => {
    let spaces = 0
    while (i < str.length && spaces < 3 && str[i] === " ") {
      i++
      spaces++
    }
  }
  const matchLiteral = (literal: string): LiteralState => {
    const rem = str.length - i
    if (rem <= 0) return "pending"
    if (rem < literal.length) {
      return literal.startsWith(str.slice(i)) ? "pending" : "none"
    }
    if (!str.startsWith(literal, i)) return "none"
    i += literal.length
    return "ok"
  }
  if (!jsonOnly) {
    skipIndent()
    if (i >= str.length) return "pending"
    const marker = matchLiteral(CALLER_RESULT_MARKER)
    if (marker !== "ok") return marker
    let sawSep = false
    while (i < str.length && (str[i] === " " || str[i] === "\t")) {
      i++
      sawSep = true
    }
    if (i < str.length && str[i] === "\r") {
      i++
      if (i === str.length) return "pending"
      if (str[i] !== "\n") return "none"
      i++
      sawSep = true
      skipIndent()
    } else if (i < str.length && str[i] === "\n") {
      i++
      sawSep = true
      skipIndent()
    }
    if (i === str.length) return "pending"
    if (!sawSep) return "none"
  } else {
    skipIndent()
    if (i >= str.length) return "pending"
  }
  const key = matchLiteral('{"tool_call_id"')
  if (key !== "ok") return key
  while (i < str.length && (str[i] === " " || str[i] === "\t")) i++
  if (i === str.length) return "pending"
  return str[i] === ":" ? "match" : "none"
}

/**
 * Splits streamed reply text into text and ```tool_call requests. A fence
 * opener is only recognised at a line start outside other code fences, so a
 * line that might open one is held until its newline arrives. Tool calls are
 * bounded-JSON and schema checked; simulated `[Caller tool result]` wire
 * blocks are rejected when leading and suppressed after real output.
 */
export class GeminiAppToolSplitter {
  private pending = ""
  private atLineStart = true
  private inFence = false
  private inTool = false
  private body = ""
  /** The start of a span marker, marker prefix or backtick run cut off at the end of the last chunk. */
  private held = ""
  private leadingWhitespace = ""
  private hasVisibleContent = false
  private inlineTicks = 0
  private heldMarkerLine: string | null = null
  private suppressed = false
  private seen = 0

  private readonly tools: Tools
  private readonly stripSpans: boolean
  private readonly policy: GeminiAppToolPolicy

  /** `stripSpans` is off for structured output, which is returned verbatim. */
  constructor(
    tools: Tools,
    options: { stripSpans?: boolean; policy?: GeminiAppToolPolicy } = {},
  ) {
    this.tools = tools
    this.stripSpans = options.stripSpans ?? true
    this.policy = options.policy ?? compileGeminiAppToolPolicy(tools, "auto")
  }

  private pushContent(out: Array<GeminiAppFragment>, chunk: string): void {
    if (!chunk) return
    if (!this.hasVisibleContent && this.seen === 0) {
      if (!chunk.trim().length) {
        this.leadingWhitespace += chunk
        return
      }
      this.hasVisibleContent = true
      const text = this.leadingWhitespace + chunk
      this.leadingWhitespace = ""
      out.push({ kind: "text", text })
      return
    }
    if (chunk.trim().length > 0) this.hasVisibleContent = true
    out.push({ kind: "text", text: chunk })
  }

  /**
   * Prose without span markers, holding a trailing partial marker/backtick
   * run for the next chunk. Code fences are left as written.
   */
  private prose(value: string): string {
    const input = this.held + value
    this.held = ""
    if (!input || this.suppressed) return ""
    if (this.inFence) return input
    return this.scanContent(input, false)
  }

  private scanContent(input: string, final: boolean): string {
    if (this.suppressed) return ""
    let ticks = this.inlineTicks
    let out = ""
    let i = 0
    const hold = (from: number): string => {
      this.held = input.slice(from)
      this.inlineTicks = ticks
      return out
    }
    while (i < input.length) {
      const ch = input[i]!
      if (this.seen > 0 && ticks === 0 && ch === "[") {
        if (input.startsWith(CALLER_RESULT_MARKER, i)) {
          this.suppressed = true
          this.inlineTicks = 0
          return out
        }
        const suffix = input.slice(i)
        if (
          !final
          && suffix.length < CALLER_RESULT_MARKER.length
          && CALLER_RESULT_MARKER.startsWith(suffix)
        ) {
          return hold(i)
        }
      }
      if (ch === "\\" && ticks === 0) {
        if (i + 1 >= input.length) {
          if (!final) return hold(i)
          out += ch
          i++
          continue
        }
        let end = i + 2
        while (
          end < input.length
          && input[end] === "`"
          && input[end - 1] === "`"
        )
          end++
        out += input.slice(i, end)
        i = end
        continue
      }
      if (ch === "`") {
        let end = i
        while (end < input.length && input[end] === "`") end++
        if (end === input.length && !final) return hold(i)
        const run = end - i
        if (ticks === 0) ticks = run
        else if (ticks === run) ticks = 0
        out += input.slice(i, end)
        i = end
        continue
      }
      if (ticks === 0 && this.stripSpans && ch === "[") {
        SPAN_AT.lastIndex = i
        const span = SPAN_AT.exec(input)
        if (span) {
          i += span[0].length
          continue
        }
        const suffix = input.slice(i)
        if (!final && couldBeSpanMarker(suffix)) return hold(i)
      }
      out += ch
      i++
    }
    this.inlineTicks = ticks
    return out
  }

  private parseCall(body: string): GeminiAppToolCall {
    let parsed: unknown
    try {
      parsed = parseBoundedJson(body.trim(), 502)
    } catch (error) {
      if (error instanceof GeminiAppToolProtocolError) {
        unreadable(`an unreadable tool call (${error.reason ?? error.message})`)
      }
      unreadable("an unreadable tool call")
    }
    if (
      !isPlainRecord(parsed)
      || Object.keys(parsed).some(
        (key) => key !== "name" && key !== "arguments",
      )
    ) {
      unreadable("a malformed tool call")
    }
    const name = typeof parsed.name === "string" ? parsed.name.trim() : ""
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) unreadable("a malformed tool call")
    if (!this.policy.enabled) unreadable("a tool call when tool_choice is none")
    const compiled = this.policy.registry.get(name)
    if (!compiled) unreadable(`a call to an undeclared tool "${name}"`)
    let args: unknown = parsed.arguments ?? {}
    if (typeof args === "string") {
      try {
        args = parseBoundedJson(args, 502)
      } catch {
        unreadable("unreadable tool arguments")
      }
    }
    if (!isPlainRecord(args))
      unreadable("tool arguments that are not an object")
    if (!validateGeminiAppToolArguments(args, compiled.parameters)) {
      unreadable(`tool arguments that do not match the schema for "${name}"`)
    }
    return {
      id: `call_${randomUUID()}`,
      name,
      arguments: JSON.stringify(args),
    }
  }

  private emitCall(body: string, out: Array<GeminiAppFragment>): void {
    const call = this.parseCall(body)
    if (++this.seen > TOOL_LIMITS.calls) unreadable("too many tool calls")
    if (this.leadingWhitespace) {
      out.push({ kind: "text", text: this.leadingWhitespace })
      this.leadingWhitespace = ""
    }
    out.push({ kind: "call", call })
  }

  private handleZeroCallHallucination(): void {
    this.heldMarkerLine = null
    if (!this.hasVisibleContent) {
      this.leadingWhitespace = ""
      unreadable("a hallucinated caller tool result")
    }
    this.suppressed = true
  }

  private releaseHeldMarkerLine(emit: (value: string) => void): void {
    const line = this.heldMarkerLine
    this.heldMarkerLine = null
    if (line) emit(line)
  }

  feed(input: string): Array<GeminiAppFragment> {
    const out: Array<GeminiAppFragment> = []
    if (this.suppressed) return out
    const text = (value: string) => {
      if (this.suppressed) return
      const prose = this.prose(value)
      if (prose) this.pushContent(out, prose)
    }
    const rawText = (value: string) => {
      if (this.suppressed) return
      this.pushContent(out, value)
    }
    let rest = this.pending + input
    this.pending = ""
    while (rest) {
      if (this.suppressed) break
      const newline = rest.indexOf("\n")
      if (this.inTool) {
        if (newline < 0) {
          this.pending = rest
          break
        }
        const line = rest.slice(0, newline)
        rest = rest.slice(newline + 1)
        if (line.trim() === "```") {
          this.emitCall(this.body, out)
          this.inTool = false
          this.body = ""
        } else {
          this.body += `${line}\n`
          if (Buffer.byteLength(this.body) > TOOL_LIMITS.bytes + 4) {
            unreadable("a tool call that is too large")
          }
        }
        continue
      }
      if (this.atLineStart) {
        if (this.heldMarkerLine !== null) {
          if (newline < 0) {
            const state = classifyCallerResultWire(rest, true)
            if (state === "match") {
              this.handleZeroCallHallucination()
              return out
            }
            if (state === "pending") {
              this.pending = rest
              break
            }
            this.releaseHeldMarkerLine(text)
          } else {
            const line = rest.slice(0, newline)
            if (classifyCallerResultWire(line, true) === "match") {
              this.handleZeroCallHallucination()
              return out
            }
            this.releaseHeldMarkerLine(text)
          }
        }
        if (newline < 0) {
          const head = rest.trimStart()
          const couldBeFence =
            this.tools.length > 0
            && rest.length - head.length <= 3
            && ("```".startsWith(head) || head.startsWith("```"))
          const wire =
            !this.inFence && this.inlineTicks === 0 && this.seen === 0 ?
              classifyCallerResultWire(rest)
            : "none"
          if (wire === "match") {
            this.handleZeroCallHallucination()
            return out
          }
          if (couldBeFence || wire === "pending") {
            this.pending = rest
            break
          }
          text(rest)
          this.atLineStart = false
          break
        }
        const line = rest.slice(0, newline)
        rest = rest.slice(newline + 1)
        if (this.tools.length && !this.inFence && TOOL_FENCE.test(line)) {
          this.inTool = true
          this.inlineTicks = 0
        } else if (FENCE.test(line)) {
          this.inFence = !this.inFence
          this.inlineTicks = 0
          rawText(`${line}\n`)
        } else {
          const raw = `${line}\n`
          if (!this.inFence && this.inlineTicks === 0 && this.seen === 0) {
            const wire = classifyCallerResultWire(raw)
            if (wire === "match") {
              this.handleZeroCallHallucination()
              return out
            }
            if (wire === "pending") {
              this.heldMarkerLine = raw
              continue
            }
          }
          text(raw)
        }
      } else {
        if (newline < 0) {
          text(rest)
          break
        }
        text(rest.slice(0, newline + 1))
        rest = rest.slice(newline + 1)
        this.atLineStart = true
      }
    }
    return out
  }

  /** End of reply: a fence cut off before its closing line still counts if it parses. */
  flush(): Array<GeminiAppFragment> {
    const out: Array<GeminiAppFragment> = []
    if (this.suppressed) return out
    if (this.inTool) {
      // The closing fence often arrives without a trailing newline.
      const tail = this.pending.trim() === "```" ? "" : this.pending
      const body = this.body + tail
      this.inTool = false
      this.pending = ""
      if (!body.trim()) unreadable("an empty tool call")
      if (Buffer.byteLength(body) > TOOL_LIMITS.bytes + 4) {
        unreadable("a tool call that is too large")
      }
      this.emitCall(body, out)
      return out
    }
    if (this.heldMarkerLine !== null) {
      if (
        this.pending
        && classifyCallerResultWire(this.pending, true) === "match"
      ) {
        this.handleZeroCallHallucination()
        this.pending = ""
        if (this.suppressed) return out
      } else {
        const line = this.heldMarkerLine
        this.heldMarkerLine = null
        const prose = this.prose(line)
        if (prose) this.pushContent(out, prose)
      }
    }
    const rest = this.pending + this.held
    this.pending = ""
    this.held = ""
    if (rest && !this.suppressed) {
      const prose = this.scanContent(rest, true)
      if (prose) this.pushContent(out, prose)
    }
    if (!this.suppressed && this.leadingWhitespace) {
      out.push({ kind: "text", text: this.leadingWhitespace })
      this.leadingWhitespace = ""
    }
    return out
  }
}
