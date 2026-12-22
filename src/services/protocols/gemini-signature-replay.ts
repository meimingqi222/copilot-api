import { createHash } from "node:crypto"

import { sanitizeId } from "~/lib/id-sanitizer"
import type {
  IRPart,
  IRPartSignature,
  RequestIR,
  ResultIR,
  StreamEvent,
} from "~/services/ir/types"

interface StoredSignature {
  value: string
  issuer?: string
}

const MAX_ENTRIES = 4096
const MAX_BYTES = 8 * 1024 * 1024
const entries = new Map<string, { value: StoredSignature; bytes: number }>()
let retainedBytes = 0

function hashKey(scope: string, kind: string, identity: string): string {
  return createHash("sha256")
    .update(JSON.stringify([scope, kind, identity]))
    .digest("hex")
}

function remember(key: string, value: StoredSignature): void {
  if (!value.value) return
  const bytes =
    Buffer.byteLength(key)
    + Buffer.byteLength(value.value)
    + Buffer.byteLength(value.issuer ?? "")
  if (bytes > MAX_BYTES) return
  const previous = entries.get(key)
  if (previous) {
    retainedBytes -= previous.bytes
    entries.delete(key)
  }
  entries.set(key, { value, bytes })
  retainedBytes += bytes
  while (entries.size > MAX_ENTRIES || retainedBytes > MAX_BYTES) {
    const oldest = entries.entries().next().value
    if (!oldest) break
    entries.delete(oldest[0])
    retainedBytes -= oldest[1].bytes
  }
}

function lookup(key: string): StoredSignature | undefined {
  return entries.get(key)?.value
}

function asPartSignature(stored: StoredSignature): IRPartSignature {
  return {
    value: stored.value,
    by: "gemini",
    ...(stored.issuer && { issuer: stored.issuer }),
  }
}

interface OpenPart {
  type: "text" | "thinking" | "tool_call"
  id?: string
  text: string
  signature?: string
  issuer?: string
}

type MediaPart = Extract<IRPart, { type: "image" | "file" }>

function mediaIdentity(part: MediaPart): string | undefined {
  if (part.source.type === "base64")
    return `${part.source.mediaType}:${part.source.data}`
  if (part.source.type === "url") return part.source.url
  return undefined
}

/**
 * Carries Gemini part thought signatures across Chat/Messages/Responses
 * clients, which have no field for a signature on a function call or text
 * part. The tool call ID or exact text identifies the signature on the next
 * request; everything is scoped to the same caller, connection, credential
 * and upstream model.
 */
export class GeminiSignatureReplay {
  private readonly scope: string

  constructor(scope: string) {
    this.scope = scope
  }

  private callKey(id: string): string {
    return hashKey(this.scope, "call", sanitizeId(id))
  }

  private textKey(kind: "text" | "thinking", text: string): string {
    return hashKey(this.scope, kind, text)
  }

  private mediaKey(part: MediaPart): string | undefined {
    const identity = mediaIdentity(part)
    return identity ? hashKey(this.scope, "media", identity) : undefined
  }

  restoreRequest(ir: RequestIR): RequestIR {
    let changed = false
    const restoreMedia = <T extends MediaPart>(part: T): T => {
      if (part.signature) return part
      const key = this.mediaKey(part)
      const stored = key ? lookup(key) : undefined
      if (!stored) return part
      return { ...part, signature: asPartSignature(stored) }
    }
    const turns = ir.turns.map((turn) => {
      let turnChanged = false
      const parts = turn.parts.map((part) => {
        if (
          turn.role === "assistant"
          && part.type === "tool_call"
          && !part.signature
        ) {
          const stored = lookup(this.callKey(part.id))
          if (!stored) return part
          turnChanged = true
          return { ...part, signature: asPartSignature(stored) }
        }
        if (
          turn.role === "assistant"
          && part.type === "text"
          && !part.signature
        ) {
          const stored = lookup(this.textKey("text", part.text))
          if (!stored) return part
          turnChanged = true
          return { ...part, signature: asPartSignature(stored) }
        }
        if (
          turn.role === "assistant"
          && part.type === "thinking"
          && !part.signature
        ) {
          const stored = lookup(this.textKey("thinking", part.text))
          if (!stored) return part
          turnChanged = true
          return {
            ...part,
            signature: stored.value,
            signedText: part.text,
            source: {
              wire: "gemini" as const,
              ...(stored.issuer && { issuer: stored.issuer }),
            },
          }
        }
        if (part.type === "image" || part.type === "file") {
          const restored = restoreMedia(part)
          if (restored !== part) {
            turnChanged = true
            return restored
          }
        }
        if (part.type === "tool_result") {
          let contentChanged = false
          const content = part.content.map((entry) => {
            if (entry.type !== "image" && entry.type !== "file") return entry
            const restored = restoreMedia(entry)
            if (restored !== entry) contentChanged = true
            return restored
          })
          if (contentChanged) {
            turnChanged = true
            return { ...part, content }
          }
        }
        return part
      })
      if (!turnChanged) return turn
      changed = true
      return { ...turn, parts }
    })
    return changed ? { ...ir, turns } : ir
  }

  observeResult(result: ResultIR): void {
    for (const part of result.parts) {
      if (part.type === "tool_call" && part.signature?.by === "gemini")
        remember(this.callKey(part.id), {
          value: part.signature.value,
          ...(part.signature.issuer && { issuer: part.signature.issuer }),
        })
      else if (
        (part.type === "image" || part.type === "file")
        && part.signature?.by === "gemini"
      ) {
        const key = this.mediaKey(part)
        if (key)
          remember(key, {
            value: part.signature.value,
            ...(part.signature.issuer && { issuer: part.signature.issuer }),
          })
      } else if (
        part.type === "text"
        && part.text
        && part.signature?.by === "gemini"
      )
        remember(this.textKey("text", part.text), {
          value: part.signature.value,
          ...(part.signature.issuer && { issuer: part.signature.issuer }),
        })
      else if (
        part.type === "thinking"
        && part.text
        && part.signature
        && part.source.wire === "gemini"
      )
        remember(this.textKey("thinking", part.text), {
          value: part.signature,
          ...(part.source.issuer && { issuer: part.source.issuer }),
        })
    }
  }

  async *observeStream(
    events: AsyncIterable<StreamEvent>,
  ): AsyncIterable<StreamEvent> {
    const open = new Map<string, OpenPart>()
    for await (const event of events) {
      if (event.type === "part_start") {
        const part = event.part
        if (
          (part.type === "image" || part.type === "file")
          && part.signature?.by === "gemini"
        ) {
          const key = this.mediaKey(part)
          if (key)
            remember(key, {
              value: part.signature.value,
              ...(part.signature.issuer && { issuer: part.signature.issuer }),
            })
        }
        if (part.type === "tool_call" && part.signature?.by === "gemini")
          remember(this.callKey(part.id), {
            value: part.signature.value,
            ...(part.signature.issuer && { issuer: part.signature.issuer }),
          })
        if (part.type === "tool_call")
          open.set(event.partId, {
            type: "tool_call",
            id: part.id,
            text: "",
            ...(part.signature?.by === "gemini" && {
              signature: part.signature.value,
              issuer: part.signature.issuer,
            }),
          })
        else if (part.type === "text")
          open.set(event.partId, {
            type: "text",
            text: part.text,
            ...(part.signature?.by === "gemini" && {
              signature: part.signature.value,
              issuer: part.signature.issuer,
            }),
          })
        else if (part.type === "thinking")
          open.set(event.partId, {
            type: "thinking",
            text: part.text,
            ...(part.signature
              && part.source.wire === "gemini" && {
                signature: part.signature,
                issuer: part.source.issuer,
              }),
          })
      } else if (event.type === "part_delta") {
        const current = open.get(event.partId)
        if (!current) {
          yield event
          continue
        }
        if (event.delta.type === "text" && current.type === "text")
          current.text += event.delta.text
        else if (event.delta.type === "thinking" && current.type === "thinking")
          current.text += event.delta.text
        else if (event.delta.type === "signature") {
          if (current.type === "thinking")
            current.signature = (current.signature ?? "") + event.delta.text
          else if (
            current.type === "text"
            && (event.delta.by === undefined || event.delta.by === "gemini")
          ) {
            current.signature = (current.signature ?? "") + event.delta.text
            current.issuer = event.delta.issuer ?? current.issuer
          } else if (current.type === "tool_call") {
            current.signature = (current.signature ?? "") + event.delta.text
            current.issuer = event.delta.issuer ?? current.issuer
          }
        }
      } else if (event.type === "part_end") {
        const current = open.get(event.partId)
        open.delete(event.partId)
        if (current?.signature) {
          const stored = {
            value: current.signature,
            ...(current.issuer && { issuer: current.issuer }),
          }
          if (current.type === "tool_call" && current.id)
            remember(this.callKey(current.id), stored)
          else if (current.type === "text" && current.text)
            remember(this.textKey("text", current.text), stored)
          else if (current.type === "thinking" && current.text)
            remember(this.textKey("thinking", current.text), stored)
        }
      }
      yield event
    }
  }
}
