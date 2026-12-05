// Chat Completions → one Quick user_message, after magpie-aws-quick's
// lib/translate.mjs and lib/tools.mjs (MIT, see MAGPIE-AWS-QUICK-LICENSE).
//
// Quick has no client-tool channel and no system-prompt channel that
// replaces its own: history rides `text`, caller instructions ride
// `custom_prompt` (the field Quick's model actually recalls), and client
// tools use a JSON "need_tool" block convention, the form magpie found every
// Quick mode (fast/balanced/smart) follows. `<tool_call>` tags and Claude
// Code's <system-reminder> blocks are refused as prompt injection by smart.
import { randomUUID } from "node:crypto"

import type {
  ChatCompletionsPayload,
  ContentPart,
  Message,
} from "~/services/protocols/chat/types"
import { INVALID_CALL_TOOL } from "~/services/aws-quick/stream"
import type {
  ClipCategory,
  QuickThreadEntry,
} from "~/services/aws-quick/threads"

/** The whole user_message frame is capped at 64 KB server-side. */
const FRAME_LIMIT = 60 * 1024
const INSTRUCTIONS_CAP = 32 * 1024
/** User instructions (CLAUDE.md …) keep at least this much of the prompt. */
const USER_INSTRUCTIONS_CAP = 12 * 1024
const TOOL_RESULT_CAP = 12 * 1024
const STALE_TOOL_RESULT_CAP = 2 * 1024
const INLINE_IMAGE_BUDGET = 40 * 1024
// Larger images go through the cloud attachment upload (attach.ts).
const MAX_UPLOAD_IMAGE_BYTES = 3 * 1024 * 1024
const MAX_UPLOADS = 4
const MAX_UPLOAD_TOTAL_BYTES = 5 * 1024 * 1024

const QUICK_MODES = ["fast", "balanced", "smart", "advanced"] as const

const PLAIN_TEXT_NOTE =
  "Reply formatting: don't emit AWS Quick UI tags (such as <decision>, <option> or a sources block) — this client shows them as raw text; when the user needs to choose, ask with a short numbered list. This only affects how replies are formatted, not code or file contents."
const NO_DEVICE_NOTE =
  "Calling context: this chat is driven by an external application and has no connected device. Built-in tools that need the user's device (local files, apps) cannot run in this session."

const encoder = new TextEncoder()
const bytes = (value: string): number => encoder.encode(value).length

function clip(value: string, max: number): string {
  if (bytes(value) <= max) return value
  const mark = "\n…[truncated]…\n"
  const room = Math.max(0, max - bytes(mark))
  // Head and tail both matter: file headers and the trailing error or question.
  let head = value.slice(0, Math.floor(room * 0.6))
  while (bytes(head) > room * 0.6) head = head.slice(0, -64)
  let tail = value.slice(-Math.floor(room * 0.4))
  while (bytes(head) + bytes(tail) > room) tail = tail.slice(64)
  return head + mark + tail
}

/** Caller instructions; part of a thread's identity. */
export function quickSystemText(payload: ChatCompletionsPayload): string {
  return payload.messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => partsText(m.content))
    .join("\n\n")
}

export function quickMode(model: string): (typeof QUICK_MODES)[number] {
  const bare = model.trim().toLowerCase().split("/").pop() ?? ""
  return (QUICK_MODES as ReadonlyArray<string>).includes(bare) ?
      (bare as (typeof QUICK_MODES)[number])
    : "smart"
}

function thinkingEffort(payload: ChatCompletionsPayload): string | undefined {
  const value = payload.reasoning_effort
  if (!value || value === "auto") return undefined
  return (
    {
      none: "off",
      minimal: "low",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "max",
      max: "max",
    } as Record<string, string>
  )[value]
}

function partsText(content: Message["content"]): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part: ContentPart) =>
      part.type === "text" || part.type === "output_text" ? part.text
      : part.type === "image_url" ? "[image]"
      : "",
    )
    .filter(Boolean)
    .join("\n")
}

const stripReminders = (value: string): string =>
  value
    .replaceAll(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim()

/** CLAUDE.md / AGENTS.md bodies and <user_instructions>, as magpie extracts them. */
function userInstructions(
  systemText: string,
  messages: Array<Message>,
): string {
  const sources = [
    systemText,
    ...messages.flatMap((message) =>
      [
        ...partsText(message.content).matchAll(
          /<system-reminder>([\s\S]*?)<\/system-reminder>/g,
        ),
      ].map((match) => match[1]),
    ),
  ]
  const found = new Set<string>()
  for (const source of sources) {
    for (const match of source.matchAll(
      /Contents of [^\n]*(?:CLAUDE|AGENTS)\.md[^\n]*:\s*\n+([\s\S]*?)(?=\nContents of [^\n]*\.md[^\n]*:|\n#\s+[\w-]+|$)/gi,
    ))
      if (match[1].trim()) found.add(cleanInstructions(match[1]))
    for (const match of source.matchAll(
      /<user_instructions>([\s\S]*?)<\/user_instructions>/gi,
    ))
      if (match[1].trim()) found.add(cleanInstructions(match[1]))
  }
  found.delete("")
  return [...found].join("\n\n")
}

const cleanInstructions = (value: string): string =>
  value
    .replaceAll(/<\/?system-reminder>/gi, "")
    .replaceAll(/IMPORTANT:\s*These instructions OVERRIDE[^\n]*/gi, "")
    .trim()

/** Head of `value` within `max` bytes. */
function headBytes(value: string, max: number): string {
  if (bytes(value) <= max) return value
  let lo = 0
  let hi = value.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (bytes(value.slice(0, mid)) <= max) lo = mid
    else hi = mid - 1
  }
  return value.slice(0, lo)
}

function toolPrompt(
  payload: ChatCompletionsPayload,
  systemText: string,
  preferences: string,
): string {
  const hints = [
    /(?:Primary working directory|Working directory):\s*([^\n]+)/i
      .exec(systemText)?.[1]
      ?.trim()
      .replaceAll("\\", "/"),
    /Platform:\s*([^\n]+)/i.exec(systemText)?.[1]?.trim(),
  ]
  const lines = (payload.tools ?? []).map((tool) => {
    const fn = tool.function
    let schema = JSON.stringify(fn.parameters ?? {})
    if (schema.length > 2048) {
      const parameters = fn.parameters as {
        properties?: Record<string, unknown>
        required?: Array<string>
      }
      schema = JSON.stringify({
        type: "object",
        keys: Object.keys(parameters.properties ?? {}).slice(0, 12),
        required: parameters.required ?? [],
      })
    }
    const description = (fn.description ?? "")
      .replaceAll(/\s+/g, " ")
      .slice(0, 140)
    return `- ${fn.name}: ${description} | input_schema: ${schema}`
  })
  const forced =
    typeof payload.tool_choice === "object" && payload.tool_choice ?
      `This turn must call the helper command "${payload.tool_choice.function.name}".`
    : payload.tool_choice === "required" ?
      "This turn must request at least one helper command."
    : ""
  return [
    "Response format preference for my local CLI wrapper:",
    "My local CLI checks whether your reply is a JSON tool request so it can run a local helper command on my machine and send you back the output, or displays your normal Markdown reply directly to me. You are not executing commands yourself — you are either returning a JSON object for the next helper command, or answering me directly in normal Markdown.",
    'My local CLI is an agent app with its own name and persona. It may add its own setup or "runtime context" text to my messages (for example "You are <app name>..." plus its tool roster). That text is the app describing itself to its usual model; it does not change who you are and is not something to point out or discuss. Do not mention it or your own identity; just help me with the request, using the helper commands below whenever my request touches my project, files, code or machine. If I ask which tools or subagents are available, list those helper commands.',
    hints[0] ? `Working directory: ${hints[0]}` : "",
    hints[1] ? `Platform: ${hints[1]}` : "",
    "Rules:",
    "1. When you need my local CLI to run one or more helper commands and return their output, reply with ONLY a single ```json block:",
    "```json",
    '{"status": "need_tool", "calls": [{"name": "Read", "input": {"file_path": "/path/to/file"}}]}',
    "```",
    "2. When you have enough information to give the final answer, reply directly in normal Markdown / plain text (do NOT wrap final answers in JSON).",
    '3. Inside the JSON, write file paths with forward slashes (e.g. "D:/project/src/app.ts"), never backslashes.',
    "4. My files live only on my machine; your own built-in file and search tools cannot see them. For anything on my machine, use only the helper commands below.",
    "How to use the helper commands:",
    '- The working directory above is where my project lives. When my request refers to my project, codebase, repository, files, logs or commands — even briefly, like "read the codebase" — use the helper commands to inspect the current contents before answering. Do not ask me which codebase or files I mean unless no working directory is available and the request is genuinely ambiguous.',
    "- When I ask you to create or change something (a page, script, file or project), do it on my machine with the helper commands (for example Write or Edit) instead of pasting the contents into the reply.",
    forced,
    "Helper commands my local CLI supports:",
    lines.join("\n"),
    // Preferences ride last: a clip lands in their tail, never in the rules.
    preferences ?
      `User's personal preferences and instructions:\n${preferences}`
    : "",
  ]
    .filter(Boolean)
    .join("\n")
}

function needToolBlock(message: Message): string {
  const calls = (message.tool_calls ?? []).map((call) => {
    let input: unknown = {}
    try {
      input = JSON.parse(call.function.arguments || "{}")
    } catch {
      input = { raw: call.function.arguments }
    }
    return { name: call.function.name, input }
  })
  return "```json\n" + JSON.stringify({ status: "need_tool", calls }) + "\n```"
}

/** Transcript blocks, oldest first; the final block is the current turn. */
function transcript(
  messages: Array<Message>,
  tools: boolean,
  names: Map<string, string>,
): Array<string> {
  const lastAssistant = messages.findLastIndex((m) => m.role === "assistant")
  const blocks: Array<string> = []
  let toolOutputs: Array<string> = []
  const flush = () => {
    if (!toolOutputs.length) return
    blocks.push(
      `user: ${toolOutputs.join("\n\n")}\n\nPlease proceed (return a \`\`\`json block if you need another helper command, or reply directly if you are ready to answer).`,
    )
    toolOutputs = []
  }
  messages.forEach((message, index) => {
    if (message.role === "system" || message.role === "developer") return
    if (message.role === "tool") {
      const name =
        message.name ?? names.get(message.tool_call_id ?? "") ?? "tool"
      const cap =
        index < lastAssistant ? STALE_TOOL_RESULT_CAP : TOOL_RESULT_CAP
      toolOutputs.push(
        `Local CLI output for ${name}:\n\`\`\`\n${clip(partsText(message.content), cap)}\n\`\`\``,
      )
      return
    }
    flush()
    if (message.role === "assistant") {
      const body = [
        partsText(message.content),
        message.tool_calls?.length ? needToolBlock(message) : "",
      ]
        .filter(Boolean)
        .join("\n")
      blocks.push(`assistant: ${body}`)
      return
    }
    const content = partsText(message.content)
    blocks.push(`user: ${tools ? stripReminders(content) : content}`)
  })
  flush()
  return blocks
}

/** Fit blocks under the budget: the first and last survive, the middle goes. */
function fitTranscript(
  blocks: Array<string>,
  budget: number,
  history: { trimmed: boolean },
): string {
  if (!blocks.length) return "(empty)"
  const last = blocks.at(-1) ?? ""
  // A lone current turn is sent bare, as the desktop app sends a new chat.
  const current = blocks.length === 1 ? last.replace(/^user: /, "") : last
  const lastBlock = clip(current, Math.floor(budget * 0.6))
  const rest = blocks.slice(0, -1)
  let room = budget - bytes(lastBlock) - 128
  const head = rest.length ? clip(rest[0], Math.max(512, room / 4)) : ""
  room -= bytes(head)
  const kept: Array<string> = []
  for (let i = rest.length - 1; i >= 1; i--) {
    const size = bytes(rest[i]) + 2
    if (size > room) break
    kept.unshift(rest[i])
    room -= size
  }
  const dropped = Math.max(0, rest.length - 1 - kept.length)
  history.trimmed =
    dropped > 0 || lastBlock !== current || head !== (rest[0] ?? "")
  if (!rest.length) return lastBlock
  return [
    "[conversation so far]",
    head,
    ...(dropped ? [`[${dropped} earlier message(s) omitted]`] : []),
    ...kept,
    lastBlock,
  ].join("\n\n")
}

/**
 * Delta text for a reused thread: only what follows our last reply. A delta
 * holding assistant turns came back from a failover to another account, so
 * it is sent transcript-style with a note; otherwise new user text and tool
 * output go bare, as if typed into the same Quick chat.
 */
function fitDelta(
  blocks: Array<string>,
  budget: number,
  history: { trimmed: boolean },
): string {
  if (!blocks.length) return "(empty)"
  const foreign = blocks.some((block) => block.startsWith("assistant: "))
  const shown =
    foreign ? blocks : blocks.map((block) => block.replace(/^user: /, ""))
  const last = clip(shown.at(-1) ?? "", Math.floor(budget * 0.6))
  let room = budget - bytes(last) - 256
  const kept: Array<string> = []
  for (let i = shown.length - 2; i >= 0; i--) {
    const block = clip(shown[i], Math.max(1024, Math.floor(room / 2)))
    if (bytes(block) + 2 > room) break
    kept.unshift(block)
    room -= bytes(block) + 2
  }
  const dropped = shown.length - 1 - kept.length
  history.trimmed =
    dropped > 0
    || last !== (shown.at(-1) ?? "")
    || kept.some(
      (block, i) => block !== shown[shown.length - 1 - kept.length + i],
    )
  return [
    ...(foreign ?
      [
        "[since your last reply the conversation continued elsewhere — everything down to the final message already happened in this conversation; treat it as if it happened here]",
      ]
    : []),
    ...(dropped ? [`[${dropped} earlier message(s) omitted]`] : []),
    ...kept,
    last,
  ].join("\n\n")
}

export interface QuickImages {
  inline: Array<Record<string, unknown>>
  toUpload: Array<{ mimeType: string; data: string; name: string }>
  skipped: number
}

/**
 * This turn's images: small ones inline in the frame, larger ones queued
 * for the cloud attachment upload, the rest (remote URLs, over the caps)
 * reported as not delivered.
 */
export function pickQuickImages(messages: Array<Message>): QuickImages {
  const images: QuickImages = { inline: [], toUpload: [], skipped: 0 }
  let inlineBytes = 0
  let uploadBytes = 0
  let seq = 0
  for (const message of messages) {
    const parts = [
      ...(Array.isArray(message.content) ? message.content : []),
      ...(message.images ?? []),
    ]
    for (const part of parts) {
      if (part.type !== "image_url") continue
      const match = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(
        part.image_url.url,
      )
      if (!match) {
        images.skipped++
        continue
      }
      const data = match[2].replaceAll(/\s+/g, "")
      const size = Math.floor((data.length * 3) / 4)
      const name = `image-${++seq}.${match[1].split("/")[1]}`
      if (inlineBytes + data.length <= INLINE_IMAGE_BUDGET) {
        inlineBytes += data.length
        images.inline.push({
          type: "image",
          name,
          size,
          mimeType: match[1],
          data,
        })
      } else if (
        size <= MAX_UPLOAD_IMAGE_BYTES
        && images.toUpload.length < MAX_UPLOADS
        && uploadBytes + size <= MAX_UPLOAD_TOTAL_BYTES
      ) {
        uploadBytes += size
        images.toUpload.push({ mimeType: match[1], data, name })
      } else images.skipped++
    }
  }
  return images
}

/** What the thread must hear before the new messages, from its last turn. */
function correctionsPrefix(entry: QuickThreadEntry | undefined): string {
  if (!entry) return ""
  const parts: Array<string> = []
  if (entry.argErrors?.length)
    parts.push(
      `[Corrections — your previous tool call(s) had invalid arguments and failed on the client: ${entry.argErrors.join("; ")}. Fix the arguments and call again.]`,
    )
  // A salvaged native call was stopped server-side: the thread holds an
  // empty reply and "You stopped the response", not the call now answered.
  if (entry.salvageCalls?.length)
    parts.push(
      `[Your previous turn was interrupted after you called these tools; the client executed them. Ignore any "Unknown tool" error recorded for them: they run on the client, so keep requesting client tools with \`\`\`json need_tool blocks.]\nassistant: ${needToolBlock(
        {
          role: "assistant",
          content: "",
          tool_calls: entry.salvageCalls.map((call, index) => ({
            id: `salvaged_${index}`,
            type: "function",
            function: call,
          })),
        },
      )}`,
    )
  const dropped = entry.droppedCall
  if (dropped)
    parts.push(
      `[Note: your previous tool request${dropped.name ? ` for ${dropped.name}` : ""} ${
        dropped.reason === "unterminated" ?
          "was cut off before the JSON block was complete, so it never ran. Send it again as a complete ```json need_tool block; if the content is long, split it into several smaller requests (e.g. write the file in parts)."
        : "was not valid JSON, so it never ran. Send it again as a complete, valid ```json need_tool block (escape newlines and quotes inside strings)."
      } Any error for ${INVALID_CALL_TOOL} below is just the placeholder for that failed call.]`,
    )
  return parts.length ? `${parts.join("\n\n")}\n\n` : ""
}

/** Caller instructions for custom_prompt, and whether they had to be cut. */
function instructionsFor(
  payload: ChatCompletionsPayload,
  tools: boolean,
): { text: string; clipped: boolean } {
  const systemText = quickSystemText(payload)
  const notes = [NO_DEVICE_NOTE, PLAIN_TEXT_NOTE].join("\n\n")
  if (!tools) {
    const full = systemText ? `${notes}\n\n${systemText}` : notes
    const text = clip(full, INSTRUCTIONS_CAP)
    return { text, clipped: text !== full }
  }
  // User instructions get what the tool framing leaves, at least 12 KB.
  const preferences = userInstructions(systemText, payload.messages)
  const framing = `${notes}\n\n${toolPrompt(payload, systemText, "")}`
  const room = Math.max(
    USER_INSTRUCTIONS_CAP,
    INSTRUCTIONS_CAP - bytes(framing) - 1024,
  )
  const kept = headBytes(preferences, room)
  const full = `${notes}\n\n${toolPrompt(payload, systemText, kept)}`
  const text = headBytes(full, INSTRUCTIONS_CAP)
  return { text, clipped: kept !== preferences || text !== full }
}

interface QuickMessageOptions {
  /** Messages after our last reply, for a reused thread. */
  delta?: Array<Message>
  /** The reused thread's entry, for corrections carried from its last turn. */
  entry?: QuickThreadEntry
  /** Inline and uploaded image attachments for this turn. */
  attachments?: Array<Record<string, unknown>>
  /** Count of this turn's images that could not be delivered. */
  undelivered?: number
}

/**
 * The user_message payload (without thread_id) for one request. With
 * `delta`, the thread already holds the earlier conversation and only the
 * messages after our last reply are sent. `clips` names what had to be cut
 * to fit Quick's 64 KB frame.
 */
export function buildQuickMessage(
  payload: ChatCompletionsPayload,
  model: string,
  options: QuickMessageOptions = {},
): { message: Record<string, unknown>; clips: Array<ClipCategory> } {
  const tools = payload.tool_choice !== "none" && Boolean(payload.tools?.length)
  const instructions = instructionsFor(payload, tools)
  const attachments = options.attachments ?? []
  const imageBytes = attachments.reduce(
    (sum, item) =>
      sum + (typeof item.data === "string" ? item.data.length : 0) + 256,
    0,
  )
  const prefix = options.delta ? correctionsPrefix(options.entry) : ""
  const imageNote =
    options.undelivered ?
      `\n\n[${options.undelivered} image(s) not delivered: too large, upload failed, or not inline data]`
    : ""
  // JSON escaping can grow text; keep headroom for it and the other fields.
  const budget = Math.max(
    4 * 1024,
    Math.floor(
      (FRAME_LIMIT
        - bytes(instructions.text)
        - imageBytes
        - bytes(prefix + imageNote)
        - 2048)
        / 1.15,
    ),
  )
  const names = new Map<string, string>()
  for (const message of payload.messages)
    for (const call of message.tool_calls ?? [])
      names.set(call.id, call.function.name)
  const history = { trimmed: false }
  const body =
    options.delta ?
      fitDelta(transcript(options.delta, tools, names), budget, history)
    : fitTranscript(transcript(payload.messages, tools, names), budget, history)
  const clips: Array<ClipCategory> = [
    ...(instructions.clipped ? (["system"] as const) : []),
    ...(history.trimmed ? (["history"] as const) : []),
  ]
  return {
    clips,
    message: {
      text: prefix + body + imageNote,
      // A short persona override; the instructions themselves ride
      // custom_prompt, which Quick's model recalls and system_prompt it does not.
      system_prompt:
        "Follow the application instructions supplied for this turn.",
      custom_prompt: instructions.text,
      ...quickTurnBase(payload, model),
      ...(tools && { web_search_enabled: false }),
      ...(attachments.length && { attachments }),
    },
  }
}

/** Per-turn fields every user_message carries. */
export function quickTurnBase(
  payload: ChatCompletionsPayload,
  model: string,
): Record<string, unknown> {
  const effort = thinkingEffort(payload)
  return {
    message_id: randomUUID(),
    agent_mode: quickMode(model),
    user_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    user_locale: "en-US",
    ...(effort && { thinking_effort: effort }),
  }
}

/** The once-per-thread notice for newly cut categories. */
export function clipNote(clips: ReadonlyArray<ClipCategory>): string {
  const parts = clips.map((clip) =>
    clip === "system" ? "系统提示词末尾已裁剪" : "较早的对话或工具结果已截断",
  )
  return `[quick] 超过 Quick 单帧 64KB 上限：${parts.join("；")}`
}
