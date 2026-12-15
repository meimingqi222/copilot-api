/**
 * Gemini App（消费级订阅）`RobinService/ProcessQuery` 的 protobuf 线格式，
 * 参照 ShawTim/gemini-app2api 的 native-wire（MIT，见 GEMINI-APP2API-LICENSE）。
 *
 * 只实现最小路径：一条用户文本、临时对话（不进账号历史）、关闭 App 内置
 * 工具、固定思考档位。请求是三个 gRPC 帧（初始请求、文本、结束标记），
 * 响应帧里的回复是累计快照，不是增量。
 */

import { randomUUID } from "node:crypto"

const CLIENT_VERSION = "1.135.1.1291"
const MAX_FRAME_BYTES = 1024 * 1024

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

/**
 * The whole request body for one turn. `mode` picks the model
 * (neon 3, carbon 8, hydrogen 1, flash-lite 6). `continuation` is the
 * opaque handle a previous turn returned; with it the upstream conversation
 * already holds the history and `text` only carries what came after it.
 * `attachments` are the images this turn adds.
 */
export function buildGeminiAppTurn(
  text: string,
  mode: number,
  instanceId: string = randomUUID(),
  continuation?: Buffer,
  attachments: Array<GeminiAppAttachment> = [],
): Buffer {
  const metadata = requestMetadata(instanceId)
  const generate = Buffer.concat([
    bytes(1, Buffer.concat([str(1, text), ...attachments.map(attachment)])),
    num(5, 1),
    bytes(13, metadata),
    num(15, 1), // App built-in tools off
    num(31, 1), // temporary chat: kept out of the account's history
    num(55, 0),
    num(56, 0), // no smart model selection
    num(47, mode),
    num(48, 2), // thinking level
  ])
  const initial = Buffer.concat([
    bytes(1, metadata),
    ...(continuation ? [bytes(6, continuation)] : []),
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

const message = (fields: Array<Field>, number: number) =>
  fields.find((f) => f.number === number && f.wire === 2)
const scalar = (fields: Array<Field>, number: number) =>
  fields.find((f) => f.number === number && f.wire === 0)?.value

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
}

const MAX_HANDLE_BYTES = 4096

function decodeHandle(field: Field): GeminiAppHandle | undefined {
  const raw = message(parseFields(field.payload), 1)
  if (!raw || !raw.payload.length || raw.payload.length > MAX_HANDLE_BYTES)
    return undefined
  const id = message(parseFields(raw.payload), 1)?.payload.toString("utf8")
  if (!id || id.length > 256) return undefined
  return { conversationId: id, bytes: Buffer.from(raw.payload) }
}

/** One response message, or undefined for frames that carry nothing we read. */
export function decodeGeminiAppFrame(buf: Buffer): GeminiAppFrame | undefined {
  const outer = parseFields(buf)
  const extension = message(outer, 1014)
  const handle = extension && decodeHandle(extension)
  const wrapper = message(outer, 1003)
  const client = wrapper && message(parseFields(wrapper.payload), 1)
  if (!client) return handle ? { completed: false, handle } : undefined
  const fields = parseFields(client.payload)
  const ids = message(fields, 2)
  const conversationId =
    ids && message(parseFields(ids.payload), 1)?.payload.toString("utf8")
  let text: string | undefined
  let responseId: string | undefined
  for (const model of fields.filter((f) => f.number === 1 && f.wire === 2)) {
    const item = parseFields(model.payload)
    const id = message(item, 1)?.payload.toString("utf8")
    responseId ??= id
    const display = message(item, 2)
    const value = display && message(parseFields(display.payload), 1)
    if (value) {
      responseId = id
      text = value.payload.toString("utf8")
      break
    }
  }
  return {
    text,
    responseId,
    fallback: scalar(fields, 11),
    attribution: message(fields, 30)?.payload.toString("utf8"),
    resolvedModeCategory: scalar(fields, 41),
    thinkingLevel: scalar(fields, 42),
    completed: scalar(fields, 9) === 1,
    downgradeReason: scalar(fields, 31),
    ...(conversationId ? { conversationId } : {}),
    ...(handle ? { handle } : {}),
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
      const title = message(fields, 3)?.payload.toString("utf8") ?? ""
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
  return rows
}

/** Splits a byte stream into gRPC messages. */
export class GrpcFrameReader {
  private readonly header = Buffer.alloc(5)
  private body?: Buffer
  private filled = 0

  push(chunk: Buffer): Array<Buffer> {
    const out: Array<Buffer> = []
    let offset = 0
    while (offset < chunk.length) {
      const target = this.body ?? this.header
      const copied = chunk.copy(target, this.filled, offset)
      offset += copied
      this.filled += copied
      if (this.filled < target.length) break
      this.filled = 0
      if (this.body) {
        out.push(this.body)
        this.body = undefined
        continue
      }
      if (this.header[0] !== 0)
        throw new Error("Gemini App: compressed gRPC frame")
      const length = this.header.readUInt32BE(1)
      if (length > MAX_FRAME_BYTES)
        throw new Error("Gemini App: frame too large")
      if (offset + length <= chunk.length) {
        out.push(chunk.subarray(offset, offset + length))
        offset += length
      } else this.body = Buffer.allocUnsafe(length)
    }
    return out
  }

  get pending(): boolean {
    return this.filled > 0 || !!this.body
  }
}
