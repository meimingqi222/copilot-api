/**
 * Extract session identifiers for cache-affinity routing.
 *
 * Mirrors CPA's extractSessionIDs (sdk/cliproxy/auth/selector.go):
 *   1. metadata.user_id Claude Code session format
 *   2. X-Session-ID / session_id / session-id headers (not x-client-request-id)
 *   3. prompt_cache_key (body or header)
 *   4. conversation_id
 *   5. Message-prefix hash (system + first user [+ first assistant])
 *
 * Note: x-client-request-id is intentionally excluded — it is a per-request
 * trace id on many clients and would break multi-turn affinity if used as a
 * session key.
 */

import { createHash } from "node:crypto"
import { asRecord } from "~/lib/json-shape"

const CLAUDE_SESSION_SUFFIX = /_session_([a-f0-9-]+)$/i

interface ExtractedSessionIds {
  /** Primary affinity key (stable after first turn when hash-based). */
  primaryId: string
  /**
   * Fallback key used to inherit binding from turn-1 hash (without assistant)
   * when the primary full-hash is not yet bound.
   */
  fallbackId: string
}

interface SessionExtractInput {
  headers?: Record<string, string | undefined> | null
  payload?: unknown
}

/**
 * Returns primary + fallback session IDs for affinity routing.
 * Empty strings mean "no session extracted".
 */
export function extractSessionIds(
  input: SessionExtractInput,
): ExtractedSessionIds {
  const headers = normalizeHeaders(input.headers)
  const payload =
    input.payload && typeof input.payload === "object" ?
      (input.payload as Record<string, unknown>)
    : undefined

  // 1. Claude Code metadata.user_id
  const fromUserId = extractClaudeSessionFromPayload(payload)
  if (fromUserId) {
    return { primaryId: fromUserId, fallbackId: "" }
  }

  // 2. Explicit session headers (stable conversation identifiers only).
  // Do NOT use x-client-request-id — many clients send a unique UUID per
  // request for tracing, which would shatter multi-turn affinity.
  const headerCandidates = [
    headers["x-session-id"],
    headers["session_id"],
    headers["session-id"],
    headers["x-claude-code-session-id"],
    headers["x-antigravity-session-id"],
    headers["x-windsurf-session-id"],
    headers["x-grok-conv-id"],
    headers.prompt_cache_key,
  ]
  for (const value of headerCandidates) {
    if (value) {
      return { primaryId: value, fallbackId: "" }
    }
  }

  if (!payload) {
    return { primaryId: "", fallbackId: "" }
  }

  // 3. Body-level prompt_cache_key / conversation_id
  const bodyCacheKey = readTrimmedString(payload.prompt_cache_key)
  if (bodyCacheKey) {
    return { primaryId: bodyCacheKey, fallbackId: "" }
  }
  const metadata = asRecord(payload.metadata)
  if (metadata) {
    const metaCacheKey = readTrimmedString(metadata.prompt_cache_key)
    if (metaCacheKey) {
      return { primaryId: metaCacheKey, fallbackId: "" }
    }
  }
  const conversationId = readTrimmedString(payload.conversation_id)
  if (conversationId) {
    return { primaryId: `conv:${conversationId}`, fallbackId: "" }
  }

  // 4. Message content hash fallback
  return extractMessageHashIds(payload)
}

/** A request's turn: its identity, and whether it is mid-turn. */
interface SessionTurn {
  /**
   * Stable key for the user's *current* turn — the same across the tool-result
   * rounds within it, and different once the user speaks again. Empty when the
   * shape isn't a message list.
   */
  turnKey: string
  /** The agent is handing tool results back within a turn (not a new one). */
  within: boolean
}

/**
 * Work out which turn a request belongs to:
 * count the user's turns, and tell whether the latest user message is tool
 * results (mid-turn) rather than a new thing the user asked. The turn key
 * hashes the conversation up to and including the last user *text* message,
 * so every tool-result round of a turn shares one key and a new turn gets a
 * new one — which is what `turn` affinity releases on.
 */
export function extractSessionTurn(payload: unknown): SessionTurn {
  const p =
    payload && typeof payload === "object" ?
      (payload as Record<string, unknown>)
    : undefined
  const messages = p?.messages
  if (!Array.isArray(messages)) return { turnKey: "", within: false }

  let lastTextUserIndex = -1
  let within = false
  for (let i = 0; i < messages.length; i++) {
    const msg = asRecord(messages[i])
    if (!msg) continue
    if (readTrimmedString(msg.role) !== "user") continue
    const { hasText, hasToolResult } = classifyUserContent(msg.content)
    if (hasText && !hasToolResult) {
      lastTextUserIndex = i
      within = false
    } else if (hasToolResult) {
      if (lastTextUserIndex >= 0) within = true
    }
  }
  if (lastTextUserIndex < 0) return { turnKey: "", within: false }

  const slice = messages.slice(0, lastTextUserIndex + 1)
  let serialized = ""
  try {
    serialized = JSON.stringify(slice)
  } catch {
    return { turnKey: "", within }
  }
  const digest = createHash("sha256")
    .update(truncate(serialized, 4000))
    .digest("hex")
  return { turnKey: `turn:${digest.slice(0, 16)}`, within }
}

/** Whether a user message's content is text, tool results, or both. */
function classifyUserContent(content: unknown): {
  hasText: boolean
  hasToolResult: boolean
} {
  if (typeof content === "string") {
    return { hasText: content.trim().length > 0, hasToolResult: false }
  }
  if (!Array.isArray(content)) return { hasText: false, hasToolResult: false }
  let hasText = false
  let hasToolResult = false
  for (const part of content) {
    const record = asRecord(part)
    if (!record) continue
    const type = readTrimmedString(record.type)
    if (type === "tool_result" || type === "tool_result_error") {
      hasToolResult = true
    } else if (
      type === "text"
      || type === "input_text"
      || type === "image"
      || type === "file"
    ) {
      hasText = true
    }
  }
  return { hasText, hasToolResult }
}

/**
 * Claude Code encodes session id in metadata.user_id either as:
 *   - suffix `_session_<uuid>`
 *   - JSON `{"session_id":"..."}`
 */
function extractClaudeSessionFromPayload(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  if (!payload) return undefined
  const metadata = asRecord(payload.metadata)
  const userId = metadata ? readTrimmedString(metadata.user_id) : undefined
  if (!userId) return undefined

  const suffix = userId.match(CLAUDE_SESSION_SUFFIX)
  if (suffix?.[1]) {
    return `claude:${suffix[1]}`
  }
  if (userId.startsWith("{")) {
    try {
      const parsed = JSON.parse(userId) as { session_id?: unknown }
      const sid = readTrimmedString(parsed.session_id)
      if (sid) return `claude:${sid}`
    } catch {
      // ignore
    }
  }
  // Non-Claude user_id still usable as affinity key
  return `user:${userId}`
}

/**
 * Hash system + conversation opening (+ optional first assistant) for sticky
 * routing when the client sends no session id.
 *
 * The opening is the first user message in full, as magpie's conversationID
 * reads it: a 100-character prefix made every conversation that opens on the
 * same boilerplate one session, which pinned them to one account and one
 * Windsurf cascade. When the agent wrote that message itself (an environment
 * or reminder block), the opening runs on to the first user message that has
 * the user's own words.
 */
function extractMessageHashIds(
  payload: Record<string, unknown>,
): ExtractedSessionIds {
  const turns = conversationTurns(payload)
  const systemTurn = turns.find(
    (turn) =>
      (turn.role === "system" || turn.role === "developer") && turn.text,
  )
  const systemPrompt =
    readTopLevelSystemPrompt(payload)
    || truncate(systemTurn?.text ?? "", 100)
    || truncate(readTrimmedString(payload.instructions) ?? "", 100)
  const opening = conversationOpening(turns)
  const firstAssistant = truncate(
    turns.find((turn) => turn.role === "assistant" && turn.text)?.text ?? "",
    100,
  )

  if (!systemPrompt && !opening) {
    return { primaryId: "", fallbackId: "" }
  }

  const shortHash = computeSessionHash(systemPrompt, opening, "")
  if (!firstAssistant) {
    return { primaryId: shortHash, fallbackId: "" }
  }
  return {
    primaryId: computeSessionHash(systemPrompt, opening, firstAssistant),
    fallbackId: shortHash,
  }
}

interface ConversationTurn {
  role: string
  text: string
  /** The message answers a tool call rather than saying anything new. */
  toolResult: boolean
}

/** The request's turns in order, from Chat/Messages, Responses or Gemini. */
function conversationTurns(
  payload: Record<string, unknown>,
): Array<ConversationTurn> {
  const sources: Array<() => Array<ConversationTurn>> = [
    () => chatTurns(payload.messages),
    () => responsesTurns(payload.input),
    () => geminiTurns(payload.contents ?? asRecord(payload.request)?.contents),
  ]
  for (const source of sources) {
    const turns = source()
    if (turns.some((turn) => turn.role === "user" && turn.text)) return turns
  }
  return chatTurns(payload.messages)
}

function chatTurns(messages: unknown): Array<ConversationTurn> {
  if (!Array.isArray(messages)) return []
  return messages.flatMap((raw) => {
    const msg = asRecord(raw)
    if (!msg) return []
    return [
      {
        role: readTrimmedString(msg.role) ?? "",
        text: extractMessageContent(msg.content),
        toolResult: classifyUserContent(msg.content).hasToolResult,
      },
    ]
  })
}

function responsesTurns(input: unknown): Array<ConversationTurn> {
  if (typeof input === "string")
    return [{ role: "user", text: input, toolResult: false }]
  if (!Array.isArray(input)) return []
  return input.flatMap((raw): Array<ConversationTurn> => {
    const item = asRecord(raw)
    if (!item) return []
    const type = readTrimmedString(item.type)
    if (type === "reasoning") return []
    // A call or its output ends the opening like a tool message does.
    if (type && type !== "message")
      return [{ role: "", text: "", toolResult: true }]
    return [
      {
        role: readTrimmedString(item.role) ?? "",
        text: extractMessageContent(item.content),
        toolResult: false,
      },
    ]
  })
}

function geminiTurns(contents: unknown): Array<ConversationTurn> {
  if (!Array.isArray(contents)) return []
  return contents.flatMap((raw) => {
    const item = asRecord(raw)
    if (!item) return []
    const role = readTrimmedString(item.role)
    const parts = Array.isArray(item.parts) ? item.parts : []
    return [
      {
        role:
          role === "model" || role === "assistant" ? "assistant"
          : !role || role === "human" ? "user"
          : role,
        text: extractGeminiPartsText(item.parts),
        toolResult: parts.some((part) =>
          Boolean(asRecord(part)?.functionResponse),
        ),
      },
    ]
  })
}

/** The first user message, through the first one with the user's own words. */
function conversationOpening(turns: Array<ConversationTurn>): string {
  const first = turns.findIndex(
    (turn) => turn.role === "user" && turn.text && !turn.toolResult,
  )
  if (first < 0) return ""
  const opening = [turns[first].text]
  if (userWords(opening[0])) return opening[0]
  for (const turn of turns.slice(first + 1)) {
    if (turn.role === "system" || turn.role === "developer") continue
    if (turn.role !== "user" || turn.toolResult || !turn.text) break
    opening.push(turn.text)
    if (userWords(turn.text)) return opening.join("\n")
  }
  return opening[0]
}

const SYSTEM_REMINDERS =
  /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/g
const AGENT_INSTRUCTIONS = /^# (\S+\.md) instructions for (\S.*?)[ \t]*\n/
/** Text agents put in a user message themselves (magpie's `injected`). */
const INJECTED_PREFIXES = [
  "<system-reminder",
  "<environment_context>",
  "<user_instructions>",
  "<turn_aborted>",
  "<user_shell_command>",
  "<subagent_notification>",
  "<in-app-browser-context",
  "<external_codex_apps_open_page>",
  "<session-context",
  "<task-notification>",
  "<subagent-notification>",
  "<plugin_reference>",
  "Available agent types for the Agent tool:",
  "Available agent types and the tools they have access to:",
  "New agent types are now available for the Agent tool:",
  "The TodoWrite tool hasn't been used recently.",
  "The task tools haven't been used recently.",
  "Conversation rewind applied.",
  "Workspace rewind applied.",
  "The following deferred tools are",
  "# MCP Server Instructions",
  "The following MCP servers",
]

/** What the user said in a text: "" for one the agent wrote itself. */
function userWords(text: string): string {
  const words = text.replace(SYSTEM_REMINDERS, "").trim()
  if (
    !words
    || AGENT_INSTRUCTIONS.test(words)
    || INJECTED_PREFIXES.some((prefix) => words.startsWith(prefix))
  )
    return ""
  return words
}

function readTopLevelSystemPrompt(payload: Record<string, unknown>): string {
  const topSystem = payload.system
  if (typeof topSystem === "string") return truncate(topSystem, 100)
  if (!Array.isArray(topSystem)) return ""
  for (const part of topSystem) {
    const text = readTrimmedString(asRecord(part)?.text)
    if (text) return truncate(text, 100)
  }
  return ""
}

/**
 * Stable L1 upstream session id for multi-turn conversations.
 *
 * When the primary key is the full message hash (system+user+assistant) and
 * fallback is the short turn-1 hash (system+user), prefer the short hash so
 * Session_id / conv id does not change between turn 1 and turn 2+.
 * L0 affinity still uses primary + fallback inheritance for routing.
 */
export function resolveStableSessionId(ids: ExtractedSessionIds): string {
  return ids.fallbackId || ids.primaryId
}

/** FNV-1a 64-bit style hash string matching CPA's msg:xxxxxxxxxxxxxxxx form. */
function computeSessionHash(
  systemPrompt: string,
  userMsg: string,
  assistantMsg: string,
): string {
  // Use sha256 truncated for portability (CPA uses FNV-1a; affinity only
  // needs stability within this process, not byte-identical hashes).
  const parts: Array<string> = []
  if (systemPrompt) parts.push(`sys:${systemPrompt}\n`)
  if (userMsg) parts.push(`usr:${userMsg}\n`)
  if (assistantMsg) parts.push(`ast:${assistantMsg}\n`)
  const digest = createHash("sha256").update(parts.join("")).digest("hex")
  return `msg:${digest.slice(0, 16)}`
}

/**
 * Stable Antigravity/Gemini sessionId from first user text.
 * Matches CPA generateStableSessionID format: "-<positive-int64>".
 */
export function generateAntigravityStableSessionId(
  firstUserText: string,
): string {
  const hash = createHash("sha256").update(firstUserText).digest()
  // Big-endian first 8 bytes, clear sign bit → positive int64 range as string
  const view = new DataView(hash.buffer, hash.byteOffset, hash.byteLength)
  // JS BigInt avoids overflow; keep as decimal string with leading '-'
  const hi = view.getUint32(0, false)
  const lo = view.getUint32(4, false)
  // Clear top bit of hi to match 0x7FFFFFFFFFFFFFFF mask
  const maskedHi = hi & 0x7fff_ffff
  const n = (BigInt(maskedHi) << 32n) | BigInt(lo)
  return `-${n.toString()}`
}

// ── helpers ──────────────────────────────────────────────────────────

function normalizeHeaders(
  headers?: Record<string, string | undefined> | null,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string" && value.trim()) {
      out[key.toLowerCase()] = value.trim()
    }
  }
  return out
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim()
  return undefined
}

function truncate(value: string, maxLen: number): string {
  return value.length > maxLen ? value.slice(0, maxLen) : value
}

function extractMessageContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const texts: Array<string> = []
  for (const part of content) {
    const record = asRecord(part)
    if (!record) continue
    const type = readTrimmedString(record.type)
    if (
      type === "text"
      || type === "input_text"
      || type === "output_text"
      || !type
    ) {
      const text = readTrimmedString(record.text)
      if (text) texts.push(text)
    }
  }
  return texts.join(" ")
}

function extractGeminiPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return ""
  const texts: Array<string> = []
  for (const part of parts) {
    const record = asRecord(part)
    const text = record ? readTrimmedString(record.text) : undefined
    if (text) texts.push(text)
  }
  return texts.join(" ")
}
