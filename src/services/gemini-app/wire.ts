/**
 * Gemini App（消费级订阅）`RobinService/ProcessQuery` 的 protobuf 线格式，
 * 参照 ShawTim/gemini-app2api 的 native-wire（MIT，见 GEMINI-APP2API-LICENSE）。
 *
 * 只实现最小路径：一条用户文本、关闭 App 内置工具、关闭个人上下文。请求是
 * 三个 gRPC 帧（初始请求、文本、结束标记），响应帧里的回复是累计快照，不是
 * 增量。显式模型持久化对话（不发临时对话标记），Auto 才走临时对话与智能选型。
 */

import { randomUUID } from "node:crypto"
import { gunzipSync } from "node:zlib"

const CLIENT_VERSION = "1.135.1.1291"
export const MAX_MESSAGE_BYTES = 1024 * 1024
export const MAX_NATIVE_TOOL_STATUS_REPORTS = 256

/** A protocol violation in an upstream reply; transport maps it to HTTP. */
export class GeminiAppProtocolError extends Error {
  readonly code: string
  readonly status: number
  readonly reason: string | undefined

  constructor(code: string, message: string, status = 502, reason?: string) {
    super(message)
    this.name = "GeminiAppProtocolError"
    this.code = code
    this.status = status
    this.reason = reason
  }
}

function varint(value: number): Buffer {
  let n = BigInt(value)
  const out: Array<number> = []
  do {
    out.push(Number(n & 127n) | (n > 127n ? 128 : 0))
    n >>= 7n
  } while (n)
  return Buffer.from(out)
}

const num = (field: number, value: number) =>
  Buffer.concat([varint(field * 8), varint(value)])
const bytes = (field: number, value: Buffer) =>
  Buffer.concat([varint(field * 8 + 2), varint(value.length), value])
const str = (field: number, value: string) =>
  bytes(field, Buffer.from(value, "utf8"))

function grpcFrame(message: Buffer): Buffer {
  const header = Buffer.alloc(5)
  header.writeUInt32BE(message.length, 1)
  return Buffer.concat([header, message])
}

/** ROBINRequestMetadata: Android client (21), English, no device identity. */
function requestMetadata(instanceId: string): Buffer {
  return Buffer.concat([
    bytes(1, num(1, 1)),
    bytes(2, str(1, "en")),
    bytes(3, str(1, CLIENT_VERSION)),
    num(4, 21),
    str(7, "en"),
    num(5, 1),
    str(23, instanceId),
  ])
}

/**
 * GetUserStatus asking for the subscription tier: request metadata with
 * capability 529 (ENABLE_USER_SUBSCRIPTION_TIER), as gemini-app2api sends it.
 */
export function buildGeminiAppStatusRequest(): Buffer {
  const metadata = Buffer.concat([
    bytes(2, str(1, "en")),
    num(4, 21),
    str(7, "en"),
    num(5, 1),
    bytes(6, bytes(2, varint(529))),
  ])
  return grpcFrame(bytes(1, metadata))
}

const TIERS: Readonly<Record<number, string>> = {
  1: "free",
  2: "pro",
  3: "ultra",
  4: "plus",
  5: "ultra_neon",
}

/** GetUserStatus reply → the tier in field 21, when Google names a known one. */
export function decodeGeminiAppTier(message: Buffer): string | undefined {
  const tier = scalar(parseFields(message), 21)
  return tier === undefined ? undefined : TIERS[tier]
}

/** An uploaded image or PDF, named as the prompt text refers to it. */
export interface GeminiAppAttachment {
  blobId: string
  mimeType: string
  name: string
}

/** Query.attachments (3): blob (1: id, file type, MIME, source 1) and name (2). */
function attachment(file: GeminiAppAttachment): Buffer {
  const blob = Buffer.concat([
    str(1, file.blobId),
    // Blob.FileType: IMAGE 1, PDF 11.
    num(2, file.mimeType === "application/pdf" ? 11 : 1),
    str(3, file.mimeType),
    num(4, 1),
  ])
  return bytes(3, Buffer.concat([bytes(1, blob), str(2, file.name)]))
}

interface GeminiAppTurnOptions {
  /** Native ModeCategory; null/omitted = Auto (no mode field, smart selection). */
  mode?: number | null
  /** Robin thinking level 0/1/2/4; null omits it (Auto). Default 2 for explicit modes. */
  thinkingLevel?: number | null
  /** Defaults to true only for Auto-equivalent turns (see models.ts). */
  temporaryChat?: boolean
  smartModelSelection?: boolean
  instanceId?: string
  continuation?: Buffer
  attachments?: Array<GeminiAppAttachment>
}

/**
 * The whole request body for one turn. `mode` picks the model
 * (neon 3, carbon 8, helium 1); null omits it for Auto. `continuation` is the
 * opaque handle a previous turn returned; with it the upstream conversation
 * already holds the history and `text` only carries what came after it.
 * `attachments` are the images this turn adds.
 */
export function buildGeminiAppTurn(
  text: string,
  options: GeminiAppTurnOptions = {},
): Buffer {
  const mode = options.mode ?? null
  if (mode !== null && (!Number.isInteger(mode) || mode < 0 || mode > 255)) {
    throw new RangeError(`Gemini App: invalid mode category ${mode}`)
  }
  const thinkingLevel =
    options.thinkingLevel === undefined ?
      mode === null ?
        null
      : 2
    : options.thinkingLevel
  if (
    thinkingLevel !== null
    && (!Number.isInteger(thinkingLevel)
      || thinkingLevel < 0
      || thinkingLevel > 4
      || thinkingLevel === 3)
  ) {
    throw new RangeError(`Gemini App: invalid thinking level ${thinkingLevel}`)
  }
  const temporaryChat = options.temporaryChat ?? (mode === null || mode === 6)
  const smartModelSelection = options.smartModelSelection ?? mode === null
  const instanceId = options.instanceId ?? randomUUID()
  const attachments = options.attachments ?? []
  const metadata = requestMetadata(instanceId)
  const generate = Buffer.concat([
    bytes(1, Buffer.concat([str(1, text), ...attachments.map(attachment)])),
    num(5, 1),
    bytes(13, metadata),
    num(15, 1), // App built-in tools off
    ...(temporaryChat ? [num(31, 1)] : []),
    num(39, 1), // isPersonalContextDisabled: request-scoped privacy guard
    num(55, 0),
    num(56, smartModelSelection ? 1 : 0),
    ...(mode !== null ? [num(47, mode)] : []),
    ...(thinkingLevel !== null ? [num(48, thinkingLevel)] : []),
  ])
  const initial = Buffer.concat([
    bytes(1, metadata),
    ...(options.continuation ? [bytes(6, options.continuation)] : []),
    bytes(1001, bytes(1, generate)),
    bytes(1004, Buffer.alloc(0)),
  ])
  return Buffer.concat(
    [
      Buffer.concat([num(1, 1), bytes(1000, initial)]),
      Buffer.concat([num(1, 1), bytes(1007, str(1, text))]),
      Buffer.concat([num(1, 1), bytes(1007, bytes(2, Buffer.alloc(0)))]),
    ].map(grpcFrame),
  )
}

interface Field {
  number: number
  wire: number
  value: number
  payload: Buffer
}

function readVarint(
  buf: Buffer,
  start: number,
): { value: bigint; end: number } {
  let value = 0n
  for (let i = 0; i < 10 && start + i < buf.length; i++) {
    const byte = buf[start + i]!
    value |= BigInt(byte & 127) << BigInt(i * 7)
    if (!(byte & 128)) return { value, end: start + i + 1 }
  }
  throw new Error("Gemini App: malformed varint")
}

function parseFields(buf: Buffer): Array<Field> {
  const fields: Array<Field> = []
  let pos = 0
  while (pos < buf.length) {
    const key = readVarint(buf, pos)
    pos = key.end
    const number = Number(key.value >> 3n)
    const wire = Number(key.value & 7n)
    if (wire === 0) {
      const v = readVarint(buf, pos)
      fields.push({
        number,
        wire,
        value: Number(v.value),
        payload: buf.subarray(pos, v.end),
      })
      pos = v.end
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      const end = len.end + Number(len.value)
      if (end > buf.length) throw new Error("Gemini App: truncated field")
      fields.push({
        number,
        wire,
        value: 0,
        payload: buf.subarray(len.end, end),
      })
      pos = end
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4
      fields.push({
        number,
        wire,
        value: 0,
        payload: buf.subarray(pos, pos + size),
      })
      pos += size
    } else {
      throw new Error(`Gemini App: unsupported wire type ${wire}`)
    }
  }
  return fields
}

const UTF8 = new TextDecoder("utf-8", { fatal: true })

function utf8(payload: Buffer): string {
  return UTF8.decode(payload)
}

function invalidResponse(): never {
  throw new GeminiAppProtocolError(
    "INVALID_NATIVE_RESPONSE",
    "Gemini App sent an invalid native response",
    502,
  )
}

/** One unambiguous field of the given number (and wire type, when checked). */
function uniqueField(
  fields: Array<Field>,
  number: number,
  wire?: number,
): Field | undefined {
  const found = fields.filter((field) => field.number === number)
  if (
    found.length > 1
    || found.some((field) => wire !== undefined && field.wire !== wire)
  )
    invalidResponse()
  return found[0]
}

const message = (fields: Array<Field>, number: number) =>
  uniqueField(fields, number, 2)
const scalar = (fields: Array<Field>, number: number) =>
  uniqueField(fields, number, 0)?.value

export interface GeminiAppHandle {
  conversationId: string
  /** Opaque ContinuationIdentifiers, sent back as InitialRequest field 6. */
  bytes: Buffer
}

export interface GeminiAppFrame {
  /** The reply so far (cumulative), when this frame carries one. */
  text?: string
  completed: boolean
  responseId?: string
  fallback?: number
  attribution?: string
  resolvedModeCategory?: number
  thinkingLevel?: number
  /** BardModeDowngradeReason, distinct from the gRPC status. */
  downgradeReason?: number
  /** The upstream conversation this reply belongs to. */
  conversationId?: string
  /** Extension 1014: the handle that continues this conversation. */
  handle?: GeminiAppHandle
  /** Model response field 13/17: the model refused the request. */
  refused?: boolean
  /** Model response field 7: the model produced shareable non-text output. */
  nativeShareableTextBytes?: number
  /** Model response field 12: thoughts were present without answer text. */
  nativeThoughtsPresent?: boolean
  /** Model response native media/tree/artifact/goal channels. */
  nativeStructuredOutputPresent?: boolean
  /** Number of native tool status reports consumed by this frame. */
  toolStatusCount?: number
}

const MAX_HANDLE_BYTES = 4096
const MAX_THOUGHT_SUMMARY_BYTES = 16_384

function decodeHandle(field: Field): GeminiAppHandle | undefined {
  try {
    const raw = message(parseFields(field.payload), 1)
    if (!raw || !raw.payload.length || raw.payload.length > MAX_HANDLE_BYTES)
      return undefined
    const idField = message(parseFields(raw.payload), 1)
    if (!idField || idField.payload.length > 256) return undefined
    const id = utf8(idField.payload)
    if (!id) return undefined
    return { conversationId: id, bytes: Buffer.from(raw.payload) }
  } catch {
    return undefined
  }
}

function isThoughtSummaryStatus(parts: Array<Field>): boolean {
  if (parts.length !== 2) return false
  const label = parts.find((field) => field.number === 1 && field.wire === 2)
  const wrapper = parts.find((field) => field.number === 6 && field.wire === 2)
  if (
    !label
    || label.payload.length === 0
    || label.payload.length > MAX_THOUGHT_SUMMARY_BYTES
    || !wrapper
    || wrapper.payload.length > label.payload.length + 16
  )
    return false
  try {
    const text = utf8(label.payload)
    if (!text.trim() || !Buffer.from(text, "utf8").equals(label.payload))
      return false
    let visible = false
    for (const char of text) {
      const code = char.codePointAt(0)!
      if (
        code <= 0x08
        || code === 0x0b
        || code === 0x0c
        || (code >= 0x0e && code <= 0x1f)
        || (code >= 0x7f && code <= 0x9f)
      )
        return false
      if (!/\s/u.test(char) && !/\p{Cf}/u.test(char)) visible = true
    }
    if (!visible) return false
    const wrapped = parseFields(wrapper.payload)
    return (
      wrapped.length === 1
      && wrapped[0]!.number === 1
      && wrapped[0]!.wire === 2
      && wrapped[0]!.payload.equals(label.payload)
    )
  } catch {
    return false
  }
}

function reportError(reason: string): never {
  const message =
    reason === "report_limit" ?
      "Gemini App sent too many native status reports; the turn was stopped"
    : reason === "unexpected_tool" ?
      "Gemini App tried to run a built-in native tool (image, music, video, or code execution), which is disabled in text chat. Rephrase for text or code output"
    : reason === "invalid_report" ?
      "Gemini App sent an invalid native status report; the turn was stopped"
    : "Gemini App sent a native status report that could not be verified; the turn was stopped"
  throw new GeminiAppProtocolError(
    "UNSUPPORTED_NATIVE_TOOL_REPORT",
    message,
    502,
    reason,
  )
}

/**
 * Ordinary text chat disables native tools but tolerates typed read-only
 * `google` grounding reports with zero mutations. Any tool invocation, mutation
 * or unverified report fails closed (gemini-app2api #60/#82).
 */
function inspectNativeToolReports(
  fields: Array<Field>,
  remaining: number,
): number {
  const progressField = 6
  const finalField = 8
  try {
    uniqueField(fields, progressField, 2)
  } catch {
    reportError("invalid_report")
  }
  let count = 0
  let unexpected = 0
  let unexpectedToolInvocations = 0
  for (const status of fields) {
    if (status.number !== progressField && status.number !== finalField)
      continue
    if (++count > remaining) reportError("report_limit")
    if (status.wire !== 2) reportError("invalid_report")
    const final = status.number === finalField
    let parts: Array<Field>
    try {
      parts = parseFields(status.payload)
    } catch {
      reportError("invalid_report")
    }
    let mutation: Field | undefined
    let invocation: Field | undefined
    try {
      mutation = uniqueField(parts, 4, 0)
      invocation = uniqueField(parts, 2, 2)
    } catch {
      reportError("invalid_report")
    }
    if (
      mutation
      && (mutation.payload.length !== 1 || mutation.payload[0] !== 0)
    ) {
      unexpected++
      if (mutation.payload.length === 1 && mutation.payload[0] === 1)
        unexpectedToolInvocations++
    }
    if (!invocation) {
      if (final && !isThoughtSummaryStatus(parts)) unexpected++
      continue
    }
    let tool: Array<Field>
    let id: Field | undefined
    let state: Field | undefined
    try {
      tool = parseFields(invocation.payload)
      id = uniqueField(tool, 1, 2)
      state = uniqueField(tool, 3, 0)
    } catch {
      reportError("invalid_report")
    }
    if (id && id.payload.length > 128) reportError("invalid_report")
    let toolId: string | null = null
    if (id) {
      try {
        toolId = utf8(id.payload)
      } catch {
        reportError("invalid_report")
      }
    }
    const validToolId = Boolean(
      toolId && id && Buffer.from(toolId, "utf8").equals(id.payload),
    )
    if (!validToolId || toolId !== "google") {
      unexpected++
      if (validToolId) unexpectedToolInvocations++
      continue
    }
    if (state) {
      const stateEnum = scalar(tool, 3)
      if (
        stateEnum === undefined
        || !Number.isSafeInteger(stateEnum)
        || stateEnum > 0x7fffffff
      )
        reportError("invalid_report")
    }
  }
  if (unexpected > 0)
    reportError(
      unexpectedToolInvocations > 0 ? "unexpected_tool" : "unverified_report",
    )
  return count
}

/** One response message, or undefined for frames that carry nothing we read. */
export function decodeGeminiAppFrame(
  buf: Buffer,
  options: { toolStatusRemaining?: number } = {},
): GeminiAppFrame | undefined {
  const outer = parseFields(buf)
  const extension = outer.find(
    (field) => field.number === 1014 && field.wire === 2,
  )
  const handle = extension && decodeHandle(extension)
  const wrapper = uniqueField(outer, 1003, 2)
  const client = wrapper && message(parseFields(wrapper.payload), 1)
  if (!client) return handle ? { completed: false, handle } : undefined
  const fields = parseFields(client.payload)
  // Ambiguous evidence must not be resolved by first/last field order.
  for (const number of [1, 9, 11, 30, 31, 41, 42]) uniqueField(fields, number)
  if (fields.some((field) => field.number === 7)) {
    throw new GeminiAppProtocolError(
      "UNSUPPORTED_NATIVE_TOOL_EVENT",
      "Gemini App tried to run a built-in native tool operation, which is disabled in text chat",
      502,
    )
  }
  const hasReports = fields.some(
    (field) => field.number === 6 || field.number === 8,
  )
  const toolStatusCount =
    hasReports ?
      inspectNativeToolReports(
        fields,
        options.toolStatusRemaining ?? MAX_NATIVE_TOOL_STATUS_REPORTS,
      )
    : 0
  const attributionField = uniqueField(fields, 30, 2)
  let attribution: string | undefined
  if (attributionField) {
    if (attributionField.payload.length > 4096) invalidResponse()
    try {
      attribution = utf8(attributionField.payload)
    } catch {
      invalidResponse()
    }
  }
  const ids = uniqueField(fields, 2, 2)
  let conversationId: string | undefined
  if (ids) {
    const responseIds = parseFields(ids.payload)
    const idField = uniqueField(responseIds, 1, 2)
    if (idField) {
      if (idField.payload.length > 4096) invalidResponse()
      try {
        conversationId = utf8(idField.payload)
      } catch {
        invalidResponse()
      }
    }
  }
  for (const number of [9, 11]) {
    const flag = uniqueField(fields, number, 0)
    if (flag && (flag.payload.length !== 1 || flag.payload[0]! > 1))
      invalidResponse()
  }
  let text: string | undefined
  let responseId: string | undefined
  const modelField = uniqueField(fields, 1, 2)
  let modelFields: Array<Field> | undefined
  if (modelField) {
    modelFields = parseFields(modelField.payload)
    const idField = uniqueField(modelFields, 1, 2)
    if (idField) {
      if (idField.payload.length > 4096) invalidResponse()
      try {
        responseId = utf8(idField.payload)
      } catch {
        invalidResponse()
      }
    }
    const display = uniqueField(modelFields, 2, 2)
    if (display) {
      const displayFields = parseFields(display.payload)
      const value = uniqueField(displayFields, 1, 2)
      if (value) {
        try {
          text = utf8(value.payload)
        } catch {
          invalidResponse()
        }
      }
    }
  }
  const refusal =
    uniqueField(fields, 13, 2) !== undefined
    || uniqueField(fields, 17, 2) !== undefined
  let shareableBytes = 0
  let thoughtsPresent = false
  let structuredOutputPresent = false
  if (modelFields) {
    const shareable = uniqueField(modelFields, 7, 2)
    shareableBytes = shareable?.payload.length ?? 0
    const thoughts = uniqueField(modelFields, 12, 2)
    if (thoughts) {
      const thoughtFields = parseFields(thoughts.payload)
      const thoughtText = uniqueField(thoughtFields, 1, 2)
      let thoughtBytes = thoughtText?.payload.length ?? 0
      for (const field of thoughtFields) {
        if (field.number === 3 && field.wire === 2 && field.payload.length > 0)
          thoughtBytes += field.payload.length
      }
      thoughtsPresent = thoughtBytes > 0
    }
    structuredOutputPresent = modelFields.some(
      (field) =>
        [4, 5, 13, 21, 23, 24, 25].includes(field.number)
        && field.payload.length > 0,
    )
  }
  return {
    text,
    responseId,
    fallback: scalar(fields, 11),
    attribution,
    resolvedModeCategory: scalar(fields, 41),
    thinkingLevel: scalar(fields, 42),
    completed: scalar(fields, 9) === 1,
    downgradeReason: scalar(fields, 31),
    ...(conversationId ? { conversationId } : {}),
    ...(handle ? { handle } : {}),
    ...(refusal ? { refused: true } : {}),
    ...(shareableBytes ? { nativeShareableTextBytes: shareableBytes } : {}),
    ...(thoughtsPresent ? { nativeThoughtsPresent: true } : {}),
    ...(structuredOutputPresent ? { nativeStructuredOutputPresent: true } : {}),
    ...(toolStatusCount ? { toolStatusCount } : {}),
  }
}

export interface GeminiAppUsageRow {
  /** Google's own label for the window, such as "Weekly limit". */
  title: string
  /** Used share, 0..1. */
  used?: number
  /** When the window rolls over; not a promise that usage returns to 0. */
  refreshesAtMs?: number
}

/**
 * GetUsageInfo reply: repeated field-3 groups of field-2 rows, each with
 * windowRefreshesAt (1, Timestamp), pctUsed (2, float fraction) and
 * title (3). Field meanings follow gemini-app2api's verified decoder.
 */
export function decodeGeminiAppUsage(buf: Buffer): Array<GeminiAppUsageRow> {
  const rows: Array<GeminiAppUsageRow> = []
  for (const group of parseFields(buf)) {
    if (group.number !== 3 || group.wire !== 2) continue
    for (const row of parseFields(group.payload)) {
      if (row.number !== 2 || row.wire !== 2) continue
      const fields = parseFields(row.payload)
      const pct = fields.find((f) => f.number === 2 && f.wire === 5)
      const used = pct?.payload.readFloatLE(0)
      const time = message(fields, 1)
      const seconds = time && scalar(parseFields(time.payload), 1)
      const titleField = message(fields, 3)
      let title = ""
      if (titleField) {
        try {
          title = utf8(titleField.payload)
        } catch {
          invalidResponse()
        }
      }
      if (!title && used === undefined) continue
      rows.push({
        title,
        ...(used !== undefined && Number.isFinite(used) ?
          { used: Math.min(Math.max(used, 0), 1) }
        : {}),
        ...(seconds ? { refreshesAtMs: seconds * 1000 } : {}),
      })
    }
  }
  // Deterministic order: Current usage first, Weekly limit second, others as-is.
  const rank = (title: string): number => {
    const key = title.trim().toLowerCase()
    return (
      key === "current usage" ? 0
      : key === "weekly limit" ? 1
      : 2
    )
  }
  return rows
    .map((row, index) => ({ row, index, rank: rank(row.title) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.row)
}

/** Splits a byte stream into gRPC messages (including gzip-compressed frames). */
export class GrpcFrameReader {
  private readonly header = Buffer.alloc(5)
  private body?: Buffer
  private filled = 0
  private compressed = false

  private decodeFrame(payload: Buffer, remainingBytes: number): Buffer {
    if (!this.compressed) return payload
    if (payload.length === 0)
      throw new Error("Gemini App: compressed gRPC frame is empty")
    if (remainingBytes < 1)
      throw new Error("Gemini App: decoded gRPC frame budget exceeded")
    return gunzipSync(payload, { maxOutputLength: remainingBytes })
  }

  push(chunk: Buffer): Array<Buffer> {
    const out: Array<Buffer> = []
    let offset = 0
    let decodedBytes = 0
    while (offset < chunk.length) {
      if (this.body) {
        const copied = chunk.copy(this.body, this.filled, offset)
        offset += copied
        this.filled += copied
        if (this.filled < this.body.length) break
        const payload = this.decodeFrame(
          this.body,
          MAX_MESSAGE_BYTES - decodedBytes,
        )
        if (this.compressed) decodedBytes += payload.length
        out.push(payload)
        this.body = undefined
        this.filled = 0
        this.compressed = false
        continue
      }
      const copied = chunk.copy(this.header, this.filled, offset)
      offset += copied
      this.filled += copied
      if (this.filled < this.header.length) break
      const flag = this.header[0]
      if (flag !== 0 && flag !== 1)
        throw new Error("Gemini App: invalid gRPC frame flag")
      const length = this.header.readUInt32BE(1)
      if (length > MAX_MESSAGE_BYTES)
        throw new Error("Gemini App: frame too large")
      this.compressed = flag === 1
      this.filled = 0
      if (length === 0) {
        if (this.compressed)
          throw new Error("Gemini App: compressed gRPC frame is empty")
        out.push(Buffer.alloc(0))
        this.compressed = false
        continue
      }
      if (offset + length <= chunk.length) {
        const payload = this.decodeFrame(
          chunk.subarray(offset, offset + length),
          MAX_MESSAGE_BYTES - decodedBytes,
        )
        offset += length
        if (this.compressed) decodedBytes += payload.length
        out.push(payload)
        this.compressed = false
      } else {
        this.body = Buffer.allocUnsafe(length)
        const bodyCopied = chunk.copy(this.body, 0, offset)
        offset += bodyCopied
        this.filled = bodyCopied
      }
    }
    return out
  }

  get pending(): boolean {
    return this.filled > 0 || !!this.body
  }
}
