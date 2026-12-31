import { createHash } from "node:crypto"

const MAX_HASHED_STRING_CHARS = 4_096
const EDGE_SLICE_CHARS = 256
const MAX_WALK_DEPTH = 12

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function feedString(hash: ReturnType<typeof createHash>, value: string): void {
  if (value.length <= MAX_HASHED_STRING_CHARS) {
    hash.update(`s:${value.length}:`)
    hash.update(value)
    hash.update("\0")
    return
  }
  // Bound giant binary/base64 payloads while preserving length and both ends
  // (tool outputs and images differ in length/prefix/suffix without stalling
  // the event loop on multi-MB strings).
  hash.update(`L:${value.length}:`)
  hash.update(value.slice(0, EDGE_SLICE_CHARS))
  hash.update("\0")
  hash.update(value.slice(-EDGE_SLICE_CHARS))
  hash.update("\0")
}

function feedValue(
  hash: ReturnType<typeof createHash>,
  value: unknown,
  depth: number,
  seen: Set<object>,
): void {
  if (value === undefined) {
    hash.update("u\0")
    return
  }
  if (value === null) {
    hash.update("n\0")
    return
  }
  if (typeof value === "string") {
    feedString(hash, value)
    return
  }
  if (typeof value === "number" || typeof value === "boolean") {
    hash.update(`${typeof value}:${String(value)}\0`)
    return
  }
  if (depth >= MAX_WALK_DEPTH || typeof value !== "object") {
    hash.update("x\0")
    return
  }
  if (seen.has(value)) {
    hash.update("c\0")
    return
  }
  seen.add(value)

  if (Array.isArray(value)) {
    hash.update(`[${value.length}:`)
    for (const item of value) {
      feedValue(hash, item, depth + 1, seen)
    }
    hash.update("]\0")
    return
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  hash.update(`{${keys.length}:`)
  for (const key of keys) {
    hash.update(`k:${key}=`)
    feedValue(hash, record[key], depth + 1, seen)
  }
  hash.update("}\0")
}

/**
 * Compute a stable 16-hex-char fingerprint over the full conversation content
 * of a Chat / Anthropic / Responses / Gemini payload, including assistant
 * messages, tool calls, tool results, and `previous_response_id`.
 *
 * Unlike `extractMessageContentFrom*` (which extracts only user/system text
 * for routing-group classification), hashing the full conversation prevents
 * multi-step tool-calling agents (where the user prompt stays fixed across
 * dozens of tool-result rounds) from colliding on `contentHash` and tripping
 * `repeated_content`.
 *
 * Returns `undefined` when the payload carries no conversation fields so
 * callers can fall back to `messageContent`.
 */
export function fingerprintGuardPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined

  const hasConversation =
    payload.messages !== undefined
    || payload.input !== undefined
    || payload.contents !== undefined
    || typeof payload.previous_response_id === "string"
  if (!hasConversation) return undefined

  const hash = createHash("sha256")
  const seen = new Set<object>()
  for (const key of [
    "system",
    "systemInstruction",
    "instructions",
    "previous_response_id",
    "messages",
    "input",
    "contents",
  ] as const) {
    if (payload[key] === undefined) continue
    hash.update(`field:${key}=`)
    feedValue(hash, payload[key], 0, seen)
  }
  return hash.digest("hex").slice(0, 16)
}

function extractUserTextParts(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content.length > 0 ? content : undefined
  }
  if (!Array.isArray(content)) return undefined

  const parts: Array<string> = []
  for (const part of content) {
    if (!isRecord(part)) continue
    const type = part.type
    if (
      (type === "text" || type === "input_text" || type === "output_text")
      && typeof part.text === "string"
      && part.text.length > 0
    ) {
      parts.push(part.text)
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined
}

/**
 * Extract only the latest user-authored text turn for probe detection.
 *
 * Scanning the system prompt, earlier conversation turns, or tool outputs
 * poisons coding-agent sessions permanently whenever a system prompt or source
 * file mentions a prompt-injection phrase. Only an incoming user text message
 * at the tip of the conversation can be a new probe attempt.
 */
export function extractLatestUserProbeText(
  payload: unknown,
): string | undefined {
  if (!isRecord(payload)) return undefined

  // OpenAI Chat Completions & Anthropic Messages
  if (Array.isArray(payload.messages)) {
    const last = payload.messages.at(-1)
    if (!isRecord(last) || last.role !== "user") return undefined
    return extractUserTextParts(last.content)
  }

  // OpenAI Responses
  if (payload.input !== undefined) {
    if (typeof payload.input === "string") {
      return payload.input.length > 0 ? payload.input : undefined
    }
    if (Array.isArray(payload.input)) {
      const last = payload.input.at(-1)
      if (!isRecord(last) || last.role !== "user") return undefined
      return extractUserTextParts(last.content)
    }
    return undefined
  }

  // Gemini generateContent
  if (Array.isArray(payload.contents)) {
    const last = payload.contents.at(-1)
    if (!isRecord(last)) return undefined
    if (last.role !== undefined && last.role !== "user") return undefined
    if (!Array.isArray(last.parts)) return undefined
    const parts: Array<string> = []
    for (const part of last.parts) {
      if (
        isRecord(part)
        && typeof part.text === "string"
        && part.text.length > 0
      ) {
        parts.push(part.text)
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined
  }

  return undefined
}
