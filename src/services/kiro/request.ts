import { createHash, randomUUID } from "node:crypto"

import { asRecord } from "~/lib/json-shape"

import { kiroNativeSettingsFor } from "./models"
import {
  KIRO_SEARCH_NAME,
  KIRO_SEARCH_SPEC,
  hostedSearch,
  kiroSearchedResultText,
  kiroSearchedText,
  kiroSearchFailedText,
} from "./search-spec"
import { kiroIsThinksModel } from "./constants"
import type {
  KiroAuthContext,
  KiroNativeSettings,
  KiroStoredCredential,
} from "./types"

export const KIRO_PROCEED = "Please proceed with the task."
export const KIRO_NO_RESULT =
  "Tool use was interrupted and did not produce a result."
export const KIRO_RESULT_LIMIT = 250_000
export const KIRO_SYSTEM_ACK = "I will follow these instructions."
export const KIRO_UNDERSTOOD = "Understood."
const TOOL_ID = /^[a-zA-Z0-9_.:-]{1,64}$/
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

interface KiroImage {
  format: string
  source: { bytes: string }
}

interface KiroToolUse {
  name: string
  toolUseId: string
  input: Record<string, unknown>
}

interface KiroToolResult {
  toolUseId: string
  status: "success" | "error"
  content: Array<{ text: string }>
}

interface KiroToolSpecification {
  toolSpecification?: {
    name: string
    description: string
    inputSchema: { json: Record<string, unknown> }
  }
  cachePoint?: { type: "default" }
}

interface KiroUserInputMessage {
  content: string
  modelId: string
  origin: string
  images?: Array<KiroImage>
  userInputMessageContext?: {
    toolResults?: Array<KiroToolResult>
    tools?: Array<KiroToolSpecification>
  }
  cachePoint?: { type: "default" }
}

interface KiroAssistantResponseMessage {
  content: string
  toolUses?: Array<KiroToolUse>
  reasoningContent?: Record<string, unknown>
  cachePoint?: { type: "default" }
}

interface KiroConversationEntry {
  userInputMessage?: KiroUserInputMessage
  assistantResponseMessage?: KiroAssistantResponseMessage
}

export interface KiroConversationState {
  chatTriggerType: "MANUAL"
  agentTaskType: "vibe"
  conversationId: string
  currentMessage: { userInputMessage: KiroUserInputMessage }
  history?: Array<KiroConversationEntry>
}

export interface KiroRequestOutput {
  conversationState: KiroConversationState
  profileArn?: string
  additionalModelRequestFields?: Record<string, unknown>
}

export interface KiroRequestInput {
  model?: string
  system?: unknown
  messages?: Array<{ role?: string; content?: unknown }>
  tools?: Array<unknown>
  thinking?: { type?: string; budget_tokens?: number; display?: string }
  output_config?: {
    effort?: string | null
    format?: { type?: string; schema?: unknown }
  }
  output_format?: unknown
  stream?: boolean
}

const toolImages = new WeakMap<
  object,
  { text: string; images: Array<KiroImage> }
>()

const imagesWord = (n: number): string => (n === 1 ? "an image" : `${n} images`)
const imagesSaid = (n: number, kept: number): string =>
  kept === n ? `(this tool returned ${imagesWord(n)}, attached to this message)`
  : kept === 0 ?
    `(this tool returned ${imagesWord(n)}, left out of this message, which says why)`
  : `(this tool returned ${imagesWord(n)}: ${kept} attached to this message, ${n - kept} left out of it, which says why)`
const imagesGone = (n: number): string =>
  `(this tool returned ${imagesWord(n)}, no longer attached; call the tool again to see ${n === 1 ? "it" : "them"})`

function sayImages(
  result: KiroToolResult,
  said: (images: Array<KiroImage>) => string,
): void {
  const entry = toolImages.get(result)
  if (entry)
    result.content = [{ text: joinNonEmpty(entry.text, said(entry.images)) }]
}

export const kiroToolId = (id: unknown): string => {
  const value = typeof id === "string" ? id : ""
  return TOOL_ID.test(value) ? value : (
      `t_${createHash("sha256").update(value).digest("base64url").slice(0, 32)}`
    )
}

export const kiroToolName = (name: unknown): string => {
  const value = String(name ?? "")
  if (TOOL_NAME.test(value)) return value
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 12)
  return (
    value.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64 - 1 - hash.length)
    + "_"
    + hash
  )
}

export function kiroToolNames(req: KiroRequestInput): Map<string, string> {
  const names = new Map<string, string>()
  const add = (name: unknown): void => {
    if (typeof name !== "string" || !name) return
    const normalized = kiroToolName(name)
    if (normalized !== name) names.set(normalized, name)
  }
  for (const tool of req.tools ?? []) add(asRecord(tool)?.name)
  for (const message of req.messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      const block = asRecord(part)
      if (block?.type === "tool_use") add(block.name)
    }
  }
  return names
}

function imageFormat(mediaType: unknown): string {
  const type = String(mediaType ?? "").toLowerCase()
  const format = type.replace(/^image\//, "")
  if (format === "jpg") return "jpeg"
  if (!format || format === type) return "png"
  return format
}

function addImage(
  images: Array<KiroImage>,
  part: Record<string, unknown>,
): void {
  const source = asRecord(part.source)
  if (
    source?.type === "base64"
    && typeof source.data === "string"
    && source.data
  ) {
    images.push({
      format: imageFormat(source.media_type),
      source: { bytes: source.data },
    })
  }
}

// ---- images over Kiro's size limit ----

const IMAGE_LIMIT = 5 * 1024 * 1024
const IMAGE_EDGE = 2000
const IMAGE_MIN_EDGE = 256
const IMAGE_MAX_PIXELS = 50_000_000
const IMAGE_MAX_INPUT = 64 * 1024 * 1024
const IMAGE_DEADLINE = 30_000
const FITTED_KEEP = 4
const fitted = new Map<string, Promise<FitResult>>()

type FitResult = { format?: string; bytes?: string; note?: string }

interface BunImageMetadata {
  width: number
  height: number
  format: string
}

interface BunImageOutput {
  toBase64(): Promise<string> | string
}

interface BunImageInstance {
  metadata(): Promise<BunImageMetadata>
  resize(
    width: number,
    height: number,
    options?: { fit?: string; withoutEnlargement?: boolean },
  ): BunImageInstance
  png(options?: { compressionLevel?: number }): BunImageOutput
  jpeg(options?: { quality?: number }): BunImageOutput
  webp(options?: { quality?: number }): BunImageOutput
}

type BunImageConstructor = new (
  data: Buffer,
  options?: { maxPixels?: number },
) => BunImageInstance

const mib = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`

async function shrinkImage(b64: string): Promise<FitResult> {
  const ImageCtor = (
    globalThis as unknown as { Bun?: { Image?: BunImageConstructor } }
  ).Bun?.Image
  if (typeof ImageCtor !== "function") {
    return { note: "this host can't resize images" }
  }
  const started = Date.now()
  const raw = Buffer.from(b64, "base64")
  let metadata: BunImageMetadata
  try {
    metadata = await new ImageCtor(raw, {
      maxPixels: IMAGE_MAX_PIXELS,
    }).metadata()
  } catch (error) {
    const code = (error as { code?: string })?.code
    return {
      note:
        code === "ERR_IMAGE_TOO_MANY_PIXELS" ?
          "it has too many pixels to resize"
        : "it couldn't be read as an image",
    }
  }
  const longEdge = Math.max(metadata.width, metadata.height)
  const jpeg = metadata.format === "jpeg"
  const own =
    jpeg ? { format: "jpeg" as const, options: { quality: 85 } }
    : metadata.format === "webp" ?
      { format: "webp" as const, options: { quality: 85 } }
    : { format: "png" as const, options: { compressionLevel: 9 } }
  const lossy = (quality: number) =>
    jpeg ?
      { format: "jpeg" as const, options: { quality } }
    : { format: "webp" as const, options: { quality } }
  const tries: Array<{
    edge: number
    format: "png" | "jpeg" | "webp"
    options: { quality?: number; compressionLevel?: number }
  }> = [
    { edge: Math.min(longEdge, IMAGE_EDGE), ...own },
    { edge: Math.min(longEdge, IMAGE_EDGE), ...lossy(80) },
  ]
  for (
    let edge = Math.min(longEdge, IMAGE_EDGE) * 0.7;
    edge >= IMAGE_MIN_EDGE;
    edge *= 0.7
  ) {
    tries.push({ edge: Math.round(edge), ...lossy(75) })
  }
  for (const attempt of tries) {
    if (Date.now() - started > IMAGE_DEADLINE) {
      return { note: "resizing it took too long" }
    }
    let encoded: string
    try {
      let image = new ImageCtor(raw, { maxPixels: IMAGE_MAX_PIXELS })
      if (attempt.edge < longEdge) {
        image = image.resize(attempt.edge, attempt.edge, {
          fit: "inside",
          withoutEnlargement: true,
        })
      }
      encoded = await image[attempt.format](attempt.options).toBase64()
    } catch (error) {
      if ((error as { code?: string })?.code === "ERR_IMAGE_FORMAT_UNSUPPORTED")
        continue
      return { note: "it couldn't be resized" }
    }
    if (encoded.length <= IMAGE_LIMIT) {
      return { format: attempt.format, bytes: encoded }
    }
  }
  return { note: "it couldn't be made small enough" }
}

function fitOne(b64: string): Promise<FitResult> {
  const key = createHash("sha256").update(b64).digest("hex")
  let promise = fitted.get(key)
  if (promise) fitted.delete(key)
  else {
    promise =
      b64.length > IMAGE_MAX_INPUT ?
        Promise.resolve({ note: "it is too large to resize" })
      : shrinkImage(b64).catch(() => ({ note: "it couldn't be resized" }))
  }
  fitted.set(key, promise)
  while (fitted.size > FITTED_KEEP) fitted.delete(fitted.keys().next().value!)
  return promise
}

async function fitImages(out: KiroRequestOutput): Promise<KiroRequestOutput> {
  const state = out.conversationState
  const users = [
    ...(state.history ?? []).map((entry) => entry.userInputMessage),
    state.currentMessage.userInputMessage,
  ].filter((user): user is KiroUserInputMessage => Boolean(user))
  for (const user of users) {
    if (!user.images?.length) continue
    const kept: Array<KiroImage> = []
    const notes: Array<string> = []
    const dropped = new Set<KiroImage>()
    for (const image of user.images) {
      const b64 = image.source.bytes
      if (typeof b64 !== "string" || b64.length <= IMAGE_LIMIT) {
        kept.push(image)
        continue
      }
      const result = await fitOne(b64)
      if (result.bytes) {
        kept.push({
          ...image,
          format: result.format ?? image.format,
          source: { ...image.source, bytes: result.bytes },
        })
      } else {
        dropped.add(image)
        notes.push(
          `[An image (${image.format}, ${mib(b64.length)} as Base64) was left out of this message: Kiro takes at most ${mib(IMAGE_LIMIT)} per image, and ${result.note}.]`,
        )
      }
    }
    if (kept.length) user.images = kept
    else delete user.images
    if (notes.length) {
      user.content = joinNonEmpty(user.content, notes.join("\n"))
      for (const result of user.userInputMessageContext?.toolResults ?? []) {
        sayImages(result, (images) =>
          imagesSaid(
            images.length,
            images.filter((image) => !dropped.has(image)).length,
          ),
        )
      }
    }
  }
  return out
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content
  : Array.isArray(content) ?
    content
      .map((part) => asRecord(part))
      .filter((part) => part?.type === "text")
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("\n\n")
  : ""

const joinNonEmpty = (a: string, b: string): string =>
  a && b ? `${a}\n\n${b}` : a + b

function documentText(part: Record<string, unknown>): string {
  const title =
    typeof part.title === "string" && part.title ? `${part.title}\n` : ""
  const source = asRecord(part.source)
  if (source?.type === "text") {
    return title + (typeof source.data === "string" ? source.data : "")
  }
  if (source?.type === "content") return title + textOf(source.content)
  return `${title}[a ${typeof source?.media_type === "string" ? source.media_type : "document"} attachment]`
}

function formatText(req: KiroRequestInput): string {
  const format =
    asRecord(req.output_config?.format) ?? asRecord(req.output_format)
  if (
    format?.type !== "json_schema"
    || !format.schema
    || typeof format.schema !== "object"
  ) {
    return ""
  }
  return (
    "Respond with a single JSON value and nothing else, matching this JSON schema:\n"
    + JSON.stringify(format.schema)
    + "."
  )
}

function nativeFields(
  req: KiroRequestInput,
  model: string,
  catalog?: Map<string, KiroNativeSettings | undefined>,
): Record<string, unknown> | undefined {
  const native = kiroNativeSettingsFor(model, catalog)
  if (!native) return undefined
  const effort =
    !native.adaptive && req.thinking?.type === "disabled" ?
      "none"
    : req.output_config?.effort
  if (typeof effort !== "string" || !native.levels.includes(effort)) {
    return undefined
  }
  if (native.adaptive && !kiroThinkingBudget(req, model)) return undefined
  return {
    ...(native.adaptive ? { thinking: { type: "adaptive" } } : {}),
    [native.path]: { effort },
  }
}

export function kiroThinkingBudget(
  req: KiroRequestInput,
  model: string,
): number {
  const effort = req.output_config?.effort ?? ""
  const on =
    req.thinking?.type === "enabled" || req.thinking?.type === "adaptive"
  if (!on || !kiroIsThinksModel(String(model).toLowerCase())) return 0
  const budget = { low: 10000, high: 30000, xhigh: 50000, max: 50000 }[effort]
  if (budget) return budget
  if (
    !effort
    && typeof req.thinking?.budget_tokens === "number"
    && req.thinking.budget_tokens > 0
  )
    return req.thinking.budget_tokens
  return 20000
}

function inputSchema(schema: unknown): Record<string, unknown> {
  const record = asRecord(schema)
  if (!record || Object.keys(record).length === 0) {
    return { type: "object", properties: {} }
  }
  if (record.type === undefined) return { type: "object", ...record }
  if (
    Array.isArray(record.type)
    && record.type.includes("object")
    && record.type.every((type) => type === "object" || type === "null")
  ) {
    return { ...record, type: "object" }
  }
  return record
}

export function sealKiroReasoning(value: unknown, scope: string): string {
  return `kiro:${scope}:${Buffer.from(JSON.stringify(value)).toString("base64url")}`
}

export function unsealKiroReasoning(
  value: unknown,
  scope: string,
): Record<string, unknown> | undefined {
  const prefix = `kiro:${scope}:`
  if (!scope || typeof value !== "string" || !value.startsWith(prefix)) {
    return undefined
  }
  let content: Record<string, unknown> | undefined
  try {
    content = asRecord(
      JSON.parse(
        Buffer.from(value.slice(prefix.length), "base64url").toString(),
      ),
    )
  } catch {
    return undefined
  }
  if (!content) return undefined
  const reasoningText = asRecord(content.reasoningText)
  if (
    typeof reasoningText?.text === "string"
    && typeof reasoningText.signature === "string"
    && reasoningText.signature
  )
    return content
  if (typeof content.redactedContent === "string" && content.redactedContent)
    return content
  return undefined
}

export function kiroReasoningScope(
  connectionId: string,
  auth: KiroAuthContext,
  stored: KiroStoredCredential,
  model: string,
): string {
  const identity =
    stored.source ? auth.token
    : stored.method === "apikey" ? auth.token
    : connectionId
  return createHash("sha256")
    .update(
      JSON.stringify([
        identity,
        stored.loginProvider.trim().toLowerCase(),
        auth.profile,
        auth.region,
        model,
      ]),
    )
    .digest("hex")
    .slice(0, 32)
}

function contextFirst(
  messages: Array<{ role?: string; content?: unknown }>,
): Array<{ role?: string; content?: unknown }> {
  let end = messages.length
  while (end > 0 && messages[end - 1]?.role === "system") end--
  if (end === messages.length) return messages
  let start = end
  while (start > 0 && messages[start - 1]?.role === "user") start--
  const parts = (
    message: { content?: unknown } | undefined,
  ): Array<Record<string, unknown>> => {
    if (typeof message?.content === "string") {
      return [{ type: "text", text: message.content }]
    }
    if (Array.isArray(message?.content)) {
      return message.content
        .map((part) => asRecord(part))
        .filter((part): part is Record<string, unknown> => Boolean(part))
    }
    return []
  }
  const context = messages.slice(end)
  if (
    start === end
    || !context.some((message) =>
      parts(message).some((part) => part.type !== "text" || Boolean(part.text)),
    )
  ) {
    return messages
  }
  const turn = messages.slice(start, end)
  if (
    turn.some((message) =>
      parts(message).some((part) => part.type === "tool_result"),
    )
  ) {
    return messages
  }
  if (
    parts(messages[start - 1]).some(
      (part) =>
        part.type === "tool_use"
        || part.type === "server_tool_use"
        || part.type === "web_search_tool_result",
    )
  ) {
    return messages
  }
  return [
    ...messages.slice(0, start),
    ...context.map((message) => ({ ...message, role: "user" })),
    { role: "assistant", content: KIRO_UNDERSTOOD },
    ...turn,
  ]
}

const BILLING_LINE = /^x-anthropic-billing-header:[^\n]*(?:\n|$)/

function withoutBillingLine(system: unknown): string {
  if (typeof system === "string") return system.replace(BILLING_LINE, "")
  if (!Array.isArray(system)) return ""
  return textOf(
    system.flatMap((block) => {
      const record = asRecord(block)
      if (
        record?.type !== "text"
        || typeof record.text !== "string"
        || !BILLING_LINE.test(record.text)
      ) {
        return [block]
      }
      const rest = record.text.replace(BILLING_LINE, "")
      return rest ? [{ ...record, text: rest }] : []
    }),
  )
}

export function kiroConversationId(key: string): string {
  if (!key) return randomUUID()
  const hash = createHash("sha256")
    .update(`kiro-conversation:${key}`)
    .digest("hex")
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${
    "89ab"[Number.parseInt(hash[16]!, 16) & 3]
  }${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

const SESSION_HEADERS = [
  "x-magpie-conversation",
  "x-magpie-session",
  "x-opencode-session",
  "x-claude-code-session-id",
  "session_id",
  "session-id",
  "x-session-id",
  "prompt_cache_key",
] as const

export function kiroSessionOf(
  headers: Record<string, string | undefined> | undefined,
  honoHeader?: (name: string) => string | undefined,
): string {
  for (const name of SESSION_HEADERS) {
    const fromForwarded = headers?.[name]
    if (typeof fromForwarded === "string" && fromForwarded) return fromForwarded
    const fromRequest = honoHeader?.(name)
    if (typeof fromRequest === "string" && fromRequest) return fromRequest
  }
  return ""
}

interface KiroBuildParams {
  req: KiroRequestInput
  model: string
  profile: string
  budget: number
  conversation: string
  scope: string
  catalog?: Map<string, KiroNativeSettings | undefined>
}

interface KiroBuildState {
  scope: string
  entries: Array<KiroConversationEntry>
  marked: WeakSet<object>
  resultsOnly: WeakSet<KiroUserInputMessage>
  user: () => KiroUserInputMessage
}

function markKiroCachePoint(
  marked: WeakSet<object>,
  message: object,
  parts: Array<Record<string, unknown>>,
): void {
  if (parts.some((part) => part.cache_control)) marked.add(message)
}

function kiroMessageParts(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) return []
  return content
    .map((part) => asRecord(part))
    .filter((part): part is Record<string, unknown> => Boolean(part))
}

function pushKiroSearchResult(
  state: KiroBuildState,
  part: Record<string, unknown>,
  flush: () => void,
): void {
  flush()
  const text = kiroSearchedResultText(part)
  const id = String(part.tool_use_id ?? "")
  const result: KiroToolResult = {
    toolUseId: kiroToolId(id),
    status: text === null ? "error" : "success",
    content: [
      {
        text:
          text
          ?? kiroSearchedText(id)
          ?? kiroSearchFailedText(
            typeof asRecord(part.content)?.error_code === "string" ?
              (asRecord(part.content)?.error_code as string)
            : undefined,
          ),
      },
    ],
  }
  const previous = state.entries.at(-1)?.userInputMessage
  if (previous && state.resultsOnly.has(previous)) {
    previous.userInputMessageContext ??= {}
    previous.userInputMessageContext.toolResults ??= []
    previous.userInputMessageContext.toolResults.push(result)
    return
  }
  const nextUser: KiroUserInputMessage = {
    ...state.user(),
    images: [],
    userInputMessageContext: { toolResults: [result] },
  }
  state.resultsOnly.add(nextUser)
  state.entries.push({ userInputMessage: nextUser })
}

function addKiroAssistantMessage(
  state: KiroBuildState,
  parts: Array<Record<string, unknown>>,
): void {
  const texts: Array<string> = []
  let assistant: {
    content: string
    toolUses: Array<KiroToolUse>
    reasoningContent?: Record<string, unknown>
  } = { content: "", toolUses: [] }
  let last: KiroAssistantResponseMessage | null = null
  const flush = (): void => {
    assistant.content = texts.splice(0).join("\n\n")
    if (
      !assistant.content
      && !assistant.toolUses.length
      && !assistant.reasoningContent
    )
      return
    const previous = state.entries.at(-1)?.assistantResponseMessage
    if (previous) {
      previous.content = joinNonEmpty(previous.content, assistant.content)
      previous.toolUses = previous.toolUses ?? []
      previous.toolUses.push(...assistant.toolUses)
      if (assistant.reasoningContent) {
        previous.reasoningContent = assistant.reasoningContent
      }
    } else {
      state.entries.push({ assistantResponseMessage: assistant })
    }
    last = previous ?? assistant
    assistant = { content: "", toolUses: [] }
  }
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text) {
      texts.push(part.text)
    } else if (part.type === "thinking" || part.type === "redacted_thinking") {
      const reasoning = unsealKiroReasoning(
        part.signature ?? part.data,
        state.scope,
      )
      if (reasoning) assistant.reasoningContent = reasoning
    } else if (part.type === "tool_use") {
      assistant.toolUses.push({
        name: kiroToolName(part.name),
        toolUseId: kiroToolId(part.id),
        input: asRecord(part.input) ?? {},
      })
    } else if (
      part.type === "server_tool_use"
      && part.name === KIRO_SEARCH_NAME
    ) {
      assistant.toolUses.push({
        name: KIRO_SEARCH_NAME,
        toolUseId: kiroToolId(part.id),
        input: asRecord(part.input) ?? {},
      })
    } else if (part.type === "web_search_tool_result") {
      pushKiroSearchResult(state, part, flush)
    }
  }
  flush()
  if (last) markKiroCachePoint(state.marked, last, parts)
}

function kiroToolResultOf(
  images: Array<KiroImage>,
  part: Record<string, unknown>,
): KiroToolResult {
  let out = textOf(part.content)
  if (out.length > KIRO_RESULT_LIMIT) {
    out = `${out.slice(0, KIRO_RESULT_LIMIT)}\n… (cut)`
  }
  const before = images.length
  if (Array.isArray(part.content)) {
    for (const item of part.content) {
      const block = asRecord(item)
      if (block?.type === "image") addImage(images, block)
    }
  }
  const attached = images.slice(before)
  const text =
    attached.length ?
      joinNonEmpty(out, imagesSaid(attached.length, attached.length))
    : out || "(no output)"
  const result: KiroToolResult = {
    toolUseId: kiroToolId(part.tool_use_id),
    status: part.is_error ? "error" : "success",
    content: [{ text }],
  }
  if (attached.length) toolImages.set(result, { text: out, images: attached })
  return result
}

function addKiroUserMessage(
  state: KiroBuildState,
  parts: Array<Record<string, unknown>>,
): void {
  const texts: Array<string> = []
  const nextUser = state.user()
  nextUser.images = []
  const results: Array<KiroToolResult> = []
  for (const part of parts) {
    if (part.type === "text") {
      if (typeof part.text === "string" && part.text) texts.push(part.text)
    } else if (part.type === "document") {
      texts.push(documentText(part))
    } else if (part.type === "image") {
      addImage(nextUser.images, part)
    } else if (part.type === "tool_result") {
      results.push(kiroToolResultOf(nextUser.images, part))
    }
  }
  nextUser.content = texts.join("\n\n")
  if (results.length) {
    nextUser.userInputMessageContext = { toolResults: results }
  }
  const previous = state.entries.at(-1)?.userInputMessage
  if (previous) {
    previous.content = joinNonEmpty(previous.content, nextUser.content)
    previous.images = previous.images ?? []
    previous.images.push(...(nextUser.images ?? []))
    if (results.length) {
      previous.userInputMessageContext ??= {}
      previous.userInputMessageContext.toolResults ??= []
      previous.userInputMessageContext.toolResults.push(...results)
    }
  } else {
    state.entries.push({ userInputMessage: nextUser })
  }
  markKiroCachePoint(state.marked, previous ?? nextUser, parts)
}

function trimKiroLeadingEntries(
  entries: Array<KiroConversationEntry>,
  user: () => KiroUserInputMessage,
): void {
  while (entries.length) {
    const first = entries[0]?.userInputMessage
    if (first) {
      if (
        first.userInputMessageContext
        && !first.content
        && !first.images?.length
      ) {
        entries.shift()
        continue
      }
      delete first.userInputMessageContext
      break
    }
    entries.shift()
  }
  if (!entries.at(-1)?.userInputMessage) {
    entries.push({ userInputMessage: { ...user(), images: [] } })
  }
}

function pairKiroToolResults(entries: Array<KiroConversationEntry>): void {
  entries.forEach((entry, index) => {
    const current = entry.userInputMessage
    if (!current) return
    const calls = entries[index - 1]?.assistantResponseMessage?.toolUses ?? []
    const results = current.userInputMessageContext?.toolResults ?? []
    const answered = new Set<string>()
    const kept: Array<KiroToolResult> = []
    for (const result of results) {
      if (
        !answered.has(result.toolUseId)
        && calls.some((call) => call.toolUseId === result.toolUseId)
      ) {
        answered.add(result.toolUseId)
        kept.push(result)
      }
    }
    for (const call of calls) {
      if (!answered.has(call.toolUseId)) {
        answered.add(call.toolUseId)
        kept.push({
          toolUseId: call.toolUseId,
          status: "error",
          content: [{ text: KIRO_NO_RESULT }],
        })
      }
    }
    delete current.userInputMessageContext
    if (kept.length) current.userInputMessageContext = { toolResults: kept }
    if (!current.content && !current.userInputMessageContext) {
      current.content = KIRO_PROCEED
    }
  })
}

function trimKiroImages(entries: Array<KiroConversationEntry>): void {
  let latest = -1
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index]?.userInputMessage?.images?.length) {
      latest = index
      break
    }
  }
  entries.forEach((entry, index) => {
    const current = entry.userInputMessage
    if (!current || (index === latest && current.images?.length)) return
    for (const result of current.userInputMessageContext?.toolResults ?? []) {
      sayImages(result, (images) => imagesGone(images.length))
    }
    delete current.images
  })
  for (const entry of entries) {
    if (
      entry.assistantResponseMessage
      && !entry.assistantResponseMessage.toolUses?.length
    ) {
      delete entry.assistantResponseMessage.toolUses
    }
  }
}

function applyKiroSystem(
  state: KiroBuildState,
  req: KiroRequestInput,
  budget: number,
  native: Record<string, unknown> | undefined,
): void {
  let system = withoutBillingLine(req.system)
  const format = formatText(req)
  if (format) system = system ? `${system}\n\n${format}` : format
  if (budget && !native) {
    system =
      `<thinking_mode>enabled</thinking_mode><max_thinking_length>${budget}</max_thinking_length>`
      + (system ? `\n${system}` : "")
  }
  if (!system) return
  const head: KiroUserInputMessage = { ...state.user(), content: system }
  state.entries.unshift(
    { userInputMessage: head },
    { assistantResponseMessage: { content: KIRO_SYSTEM_ACK } },
  )
  if (Array.isArray(req.system)) {
    markKiroCachePoint(
      state.marked,
      head,
      req.system as Array<Record<string, unknown>>,
    )
  }
}

function buildKiroTools(
  state: KiroBuildState,
  req: KiroRequestInput,
): Array<KiroToolSpecification> {
  const tools: Array<KiroToolSpecification> = []
  const offered = new Set<string>()
  const emptySchema = { type: "object", properties: {} }
  const hosted = hostedSearch(req)
  const hostedTool = hosted && !("error" in hosted) ? hosted.tool : undefined
  for (const rawTool of req.tools ?? []) {
    const tool = asRecord(rawTool)
    if (!tool) continue
    if (hostedTool && rawTool === hostedTool) {
      offered.add(KIRO_SEARCH_NAME)
      tools.push({ toolSpecification: KIRO_SEARCH_SPEC })
      if (tool.cache_control) tools.push({ cachePoint: { type: "default" } })
      continue
    }
    const name = typeof tool.name === "string" ? tool.name : ""
    const type = typeof tool.type === "string" ? tool.type : ""
    if (!name || (type && type !== "custom" && !tool.input_schema)) continue
    const normalized = kiroToolName(name)
    offered.add(normalized)
    tools.push({
      toolSpecification: {
        name: normalized,
        description:
          typeof tool.description === "string" && tool.description ?
            tool.description
          : name,
        inputSchema: { json: inputSchema(tool.input_schema) },
      },
    })
    if (tool.cache_control) tools.push({ cachePoint: { type: "default" } })
  }
  for (const entry of state.entries) {
    for (const call of entry.assistantResponseMessage?.toolUses ?? []) {
      if (offered.has(call.name)) continue
      offered.add(call.name)
      tools.push({
        toolSpecification: {
          name: call.name,
          description: "Tool",
          inputSchema: { json: emptySchema },
        },
      })
    }
  }
  return tools
}

function applyKiroCachePoints(
  state: KiroBuildState,
  tools: Array<KiroToolSpecification>,
): void {
  const points: Array<() => void> = []
  for (const tool of tools) {
    if (tool.cachePoint) {
      points.push(() => {
        const index = tools.indexOf(tool)
        if (index >= 0) tools.splice(index, 1)
      })
    }
  }
  for (const entry of state.entries) {
    const message = entry.userInputMessage ?? entry.assistantResponseMessage
    if (message && state.marked.has(message)) {
      message.cachePoint = { type: "default" }
      points.push(() => {
        delete message.cachePoint
      })
    }
  }
  for (const drop of points.slice(0, Math.max(0, points.length - 4))) drop()
}

/** Messages → a Kiro conversation (the GenerateAssistantResponse body). */
export function buildKiroRequest(params: KiroBuildParams): KiroRequestOutput {
  const { req, model, profile, budget, conversation, scope, catalog } = params
  const entries: Array<KiroConversationEntry> = []
  const state: KiroBuildState = {
    scope,
    entries,
    marked: new WeakSet<object>(),
    resultsOnly: new WeakSet<KiroUserInputMessage>(),
    user: () => ({ content: "", modelId: model, origin: "AI_EDITOR" }),
  }
  for (const message of contextFirst(req.messages ?? [])) {
    const parts = kiroMessageParts(message.content)
    if (message.role === "assistant") addKiroAssistantMessage(state, parts)
    else addKiroUserMessage(state, parts)
  }
  trimKiroLeadingEntries(entries, state.user)
  pairKiroToolResults(entries)
  trimKiroImages(entries)
  const native = nativeFields(req, model, catalog)
  applyKiroSystem(state, req, budget, native)
  const current = entries.at(-1)!.userInputMessage!
  const tools = buildKiroTools(state, req)
  if (tools.length) {
    current.userInputMessageContext ??= {}
    current.userInputMessageContext.tools = tools
  }
  applyKiroCachePoints(state, tools)
  const conversationState: KiroConversationState = {
    chatTriggerType: "MANUAL",
    agentTaskType: "vibe",
    conversationId: kiroConversationId(conversation),
    currentMessage: { userInputMessage: current },
  }
  if (entries.length > 1) conversationState.history = entries.slice(0, -1)
  const out: KiroRequestOutput = { conversationState }
  if (profile) out.profileArn = profile
  if (native) out.additionalModelRequestFields = native
  return out
}

export async function kiroSent(
  params: KiroBuildParams,
): Promise<KiroRequestOutput> {
  return fitImages(buildKiroRequest(params))
}

export async function buildKiroBody(params: KiroBuildParams): Promise<string> {
  return JSON.stringify(await kiroSent(params))
}

const IMAGE_TOKENS = 1600

/** Estimate of the prompt sent to Kiro, in Claude-like tokens. */
export function kiroPromptTokens(out: KiroRequestOutput | undefined): number {
  const state = out?.conversationState
  if (!state) return 0
  let ascii = 0
  let other = 0
  let images = 0
  const text = (value: unknown): void => {
    if (typeof value !== "string" || !value) return
    for (const char of value) {
      if (char.codePointAt(0)! <= 0x7f) ascii++
      else other++
    }
  }
  const entries: Array<KiroConversationEntry> = [
    ...(state.history ?? []),
    state.currentMessage,
  ]
  for (const entry of entries) {
    const user = entry?.userInputMessage
    if (user) {
      text(user.content)
      images += user.images?.length ?? 0
      for (const result of user.userInputMessageContext?.toolResults ?? []) {
        for (const content of result.content) text(content.text)
      }
      for (const tool of user.userInputMessageContext?.tools ?? []) {
        const spec = tool.toolSpecification
        if (spec) {
          text(
            `${spec.name}\n${spec.description}\n${JSON.stringify(spec.inputSchema.json ?? {})}`,
          )
        }
      }
    }
    const assistant = entry?.assistantResponseMessage
    if (assistant) {
      text(assistant.content)
      const reasoning = asRecord(assistant.reasoningContent?.reasoningText)
      text(reasoning?.text)
      for (const call of assistant.toolUses ?? []) {
        text(`${call.name}${JSON.stringify(call.input ?? {})}`)
      }
    }
  }
  return Math.ceil(ascii / 4) + other + images * IMAGE_TOKENS
}

/** GenerateAssistantResponse's body as the IDE's CreateResponse body. */
export function kiroResponsesBody(
  g: KiroRequestOutput,
): Record<string, unknown> {
  const state = g.conversationState
  const current = state.currentMessage.userInputMessage
  const input: Array<Record<string, unknown>> = []
  for (const entry of inlineInstructions([
    ...(state.history ?? []),
    state.currentMessage,
  ])) {
    if (entry) input.push(...responsesInput(entry))
  }
  const tools: Array<Record<string, unknown>> = []
  for (const tool of current.userInputMessageContext?.tools ?? []) {
    const spec = tool.toolSpecification
    if (spec?.name) {
      tools.push({
        type: "function",
        name: spec.name,
        description: spec.description,
        parameters: spec.inputSchema.json,
      })
    }
  }
  const metadata: Record<string, unknown> = { "kiro:agent_mode": "vibe" }
  if (state.conversationId !== undefined) {
    metadata["kiro:conversation_id"] = state.conversationId
  }
  const out: Record<string, unknown> = {
    model: current.modelId,
    input,
    ...(tools.length ? { tools } : {}),
    stream: true,
    origin: current.origin ?? "AI_EDITOR",
  }
  if (g.profileArn !== undefined) out.profileArn = g.profileArn
  out.metadata = metadata
  const fields = asRecord(g.additionalModelRequestFields)
  if (fields) {
    const str = (value: unknown): string | undefined =>
      typeof value === "string" && value ? value : undefined
    const type = str(asRecord(fields.thinking)?.type)
    const effort =
      str(asRecord(fields.output_config)?.effort)
      ?? str(asRecord(fields.reasoning)?.effort)
    const summary = str(asRecord(fields.thinking)?.display)
    if (type || effort || summary) {
      out.reasoning = {
        ...(type ? { type } : {}),
        ...(effort ? { effort } : {}),
        ...(summary ? { summary } : {}),
      }
    }
  }
  return out
}

function inlineInstructions(
  entries: Array<KiroConversationEntry>,
): Array<KiroConversationEntry> {
  const [head, ack, next] = entries
  const message = ack?.assistantResponseMessage
  if (
    !head?.userInputMessage
    || !next?.userInputMessage
    || message?.content !== KIRO_SYSTEM_ACK
    || message.toolUses?.length
    || message.reasoningContent
  ) {
    return entries
  }
  const nextUser = next.userInputMessage
  return [
    {
      userInputMessage: {
        ...nextUser,
        content: `${head.userInputMessage.content}\n\n${nextUser.content ?? ""}`,
      },
    },
    ...entries.slice(3),
  ]
}

function responsesInput(
  entry: KiroConversationEntry,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const user = entry.userInputMessage
  if (user) {
    for (const result of user.userInputMessageContext?.toolResults ?? []) {
      out.push({
        type: "function_call_output",
        call_id: result.toolUseId,
        output: result.content.map((part) => part.text).join("\n"),
      })
    }
    const images = (user.images ?? [])
      .filter((image) => image.source.bytes)
      .map((image) => ({
        type: "input_image",
        image_url: `data:image/${image.format.toLowerCase()};base64,${image.source.bytes}`,
      }))
    const text = user.content
    if (images.length) {
      out.push({
        role: "user",
        content: [...(text ? [{ type: "input_text", text }] : []), ...images],
      })
    } else if (text) {
      out.push({ role: "user", content: text })
    }
  }
  const assistant = entry.assistantResponseMessage
  if (assistant) {
    if (assistant.reasoningContent) {
      out.push({
        type: "reasoning",
        encrypted_content: JSON.stringify(assistant.reasoningContent),
      })
    }
    if (assistant.content)
      out.push({ role: "assistant", content: assistant.content })
    for (const call of assistant.toolUses ?? []) {
      out.push({
        type: "function_call",
        call_id: call.toolUseId,
        name: call.name,
        arguments: JSON.stringify(call.input ?? {}),
      })
    }
  }
  return out
}
