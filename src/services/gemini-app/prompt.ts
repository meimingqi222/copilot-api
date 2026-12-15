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
import { asRecord } from "~/lib/json-shape"
import type {
  ChatCompletionsPayload,
  Message,
} from "~/services/protocols/chat/types"
import { detectCompatImageMimeType } from "~/services/protocols/openai-compat-payload"

const PROMPT_MAX_BYTES = 4 * 1024 * 1024

type Tools = NonNullable<ChatCompletionsPayload["tools"]>

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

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
  const data = Buffer.from(url.slice(marker + 8), "base64")
  if (!data.length || data.length > MAX_IMAGE_BYTES) {
    throw new LocalPayloadUnsupportedError(
      "Gemini App takes images up to 20 MB",
    )
  }
  // Clients mislabel images (a JPEG sent as image/png); the bytes decide.
  let mimeType =
    detectCompatImageMimeType(data) ?? url.slice(5, marker).toLowerCase()
  if (mimeType === "image/jpg") mimeType = "image/jpeg"
  if (!IMAGE_EXTENSIONS[mimeType]) {
    throw new LocalPayloadUnsupportedError(
      `Gemini App takes PNG, JPEG, WebP or GIF images, not ${mimeType || "unknown"}`,
    )
  }
  const image = {
    mimeType,
    data,
    digest: createHash("sha256").update(data).digest("hex"),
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
): string {
  if (!tools.length) {
    return "Answer the latest user request now as the assistant. If caller tool results are present, use them to complete your answer. Never invent tool outputs. Never emit transcript role markers such as [Caller tool result], [User], or [Assistant]. Tool calls are prohibited for this turn. Do not emit a tool_call fence. For literal examples use a json fence."
  }
  const choice = payload.tool_choice
  const forced =
    typeof choice === "object" && choice ? choice.function.name : undefined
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
  const format = asRecord(payload.response_format)
  if (format?.type === "json_object") {
    return "Reply with only one valid JSON object and nothing else."
  }
  if (format?.type === "json_schema") {
    const schema = asRecord(format.json_schema)?.schema
    return `Reply with only one valid JSON value matching this JSON Schema, and nothing else:\n${JSON.stringify(schema)}`
  }
  return ""
}

/** Tools the model may call this turn (none when tool_choice is "none"). */
export function geminiAppTools(payload: ChatCompletionsPayload): Tools {
  return payload.tool_choice === "none" ? [] : (payload.tools ?? [])
}

/** The whole conversation as one prompt; its images are added to `images`. */
export function buildGeminiAppPrompt(
  payload: ChatCompletionsPayload,
  images: Array<GeminiAppImage> = [],
): string {
  const tools = geminiAppTools(payload)
  const sink = { first: 0, images }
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
    toolInstruction(payload, tools),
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
  const tools = geminiAppTools(payload)
  const sink = { first: countImages(payload.messages.slice(0, from)), images }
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
    : hasResults ? `\n\n${toolInstruction(payload, tools)}`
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

// The App sometimes leaves its grounding markers in the prose:
// `[span_0](start_span)…[span_0](end_span)` (gemini-app2api #29).
const SPAN_MARKER = /\[span_\d{1,6}\]\((?:start|end)_span\)/g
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

/**
 * Splits streamed reply text into text and ```tool_call requests. A fence
 * opener is only recognised at a line start outside other code fences, so a
 * line that might open one is held until its newline arrives.
 */
export class GeminiAppToolSplitter {
  private pending = ""
  private atLineStart = true
  private inFence = false
  private inTool = false
  private body = ""
  /** The start of a span marker cut off at the end of the last chunk. */
  private held = ""

  private readonly tools: Tools
  private readonly stripSpans: boolean

  /** `stripSpans` is off for structured output, which is returned verbatim. */
  constructor(tools: Tools, { stripSpans = true } = {}) {
    this.tools = tools
    this.stripSpans = stripSpans
  }

  /** Prose without span markers; code fences are left as written. */
  private prose(value: string): string {
    if (!this.stripSpans || this.inFence) {
      const out = this.held + value
      this.held = ""
      return out
    }
    const text = (this.held + value).replaceAll(SPAN_MARKER, "")
    const open = text.lastIndexOf("[")
    this.held =
      open >= 0 && couldBeSpanMarker(text.slice(open)) ? text.slice(open) : ""
    return this.held ? text.slice(0, open) : text
  }

  private call(body: string): GeminiAppFragment {
    let framed: Record<string, unknown> | undefined
    try {
      framed = asRecord(JSON.parse(body))
    } catch {
      unreadable("an unreadable tool call")
    }
    const name = typeof framed?.name === "string" ? framed.name.trim() : ""
    if (!this.tools.some((tool) => tool.function.name === name)) {
      unreadable(`a call to an undeclared tool "${name}"`)
    }
    let args = framed?.arguments ?? {}
    if (typeof args === "string") {
      try {
        args = JSON.parse(args)
      } catch {
        unreadable("unreadable tool arguments")
      }
    }
    if (!asRecord(args)) unreadable("tool arguments that are not an object")
    return {
      kind: "call",
      call: {
        id: `call_${randomUUID()}`,
        name,
        arguments: JSON.stringify(args),
      },
    }
  }

  feed(input: string): Array<GeminiAppFragment> {
    const out: Array<GeminiAppFragment> = []
    const text = (value: string) => {
      const prose = this.prose(value)
      if (prose) out.push({ kind: "text", text: prose })
    }
    let rest = this.pending + input
    this.pending = ""
    while (rest) {
      const newline = rest.indexOf("\n")
      if (this.inTool) {
        if (newline < 0) {
          this.pending = rest
          break
        }
        const line = rest.slice(0, newline)
        rest = rest.slice(newline + 1)
        if (line.trim() === "```") {
          out.push(this.call(this.body))
          this.inTool = false
          this.body = ""
        } else this.body += `${line}\n`
      } else if (this.atLineStart) {
        if (newline < 0) {
          const head = rest.trimStart()
          // Could still become a fence line: wait for the rest of it.
          if (
            this.tools.length
            && rest.length - head.length <= 3
            && ("```".startsWith(head) || head.startsWith("```"))
          ) {
            this.pending = rest
          } else {
            text(rest)
            this.atLineStart = false
          }
          break
        }
        const line = rest.slice(0, newline)
        rest = rest.slice(newline + 1)
        if (this.tools.length && !this.inFence && TOOL_FENCE.test(line)) {
          this.inTool = true
        } else {
          if (FENCE.test(line)) this.inFence = !this.inFence
          text(`${line}\n`)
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
    if (this.inTool) {
      // The closing fence often arrives without a trailing newline.
      const tail = this.pending.trim() === "```" ? "" : this.pending
      const body = this.body + tail
      this.inTool = false
      this.pending = ""
      if (!body.trim()) unreadable("an empty tool call")
      return [this.call(body)]
    }
    const rest = this.prose(this.pending) + this.held
    this.pending = ""
    this.held = ""
    return rest ? [{ kind: "text", text: rest }] : []
  }
}
