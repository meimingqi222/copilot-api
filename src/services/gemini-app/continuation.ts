/**
 * Prefix reuse for Gemini App (after gemini-app2api's continuation cache,
 * MIT, see GEMINI-APP2API-LICENSE).
 *
 * Clients resend the whole history every turn, and the App bills its quota by
 * what each turn sends. After a turn, the reply carries a handle (extension
 * 1014) that continues the same upstream conversation. We keep that handle
 * under a hash of the history the client will send next (this request plus
 * our reply), so the next turn can send only the new user/tool messages.
 *
 * A handle keeps working after its conversation has moved on, so a stale one
 * would continue from turns the client never saw. Taking a head therefore
 * removes it: one request owns a conversation at a time, a retry or fork of
 * an older turn misses and replays the full history.
 */

import { createHash } from "node:crypto"

import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"

import {
  geminiAppTools,
  messageText,
  type GeminiAppImage,
  type GeminiAppToolCall,
} from "./prompt"
import type { GeminiAppHandle } from "./wire"

const MAX_HEADS = 256
const IDLE_TTL_MS = 25 * 60_000
const MAX_AGE_MS = 60 * 60_000
const MAX_TURNS = 64

interface Head extends GeminiAppHandle {
  createdAt: number
  lastUsedAt: number
  turns: number
}

/** Insertion order is recency: the first entry is the least recently used. */
const heads = new Map<string, Head>()

function geminiAppPrefixReuseEnabled(): boolean {
  return process.env.GEMINI_APP_PREFIX_CACHE?.trim() !== "0"
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function canonicalArguments(text: string): string {
  try {
    return canonical(JSON.parse(text))
  } catch {
    return text
  }
}

type Message = ChatCompletionsPayload["messages"][number]

/** What of a message the upstream conversation depends on. */
function normalize(message: Message): unknown {
  const images: Array<GeminiAppImage> = []
  const content = messageText(message, { first: 0, images })
  // The placeholder only names an image; its bytes decide what was seen.
  const seen = images.length ? { images: images.map((i) => i.digest) } : {}
  if (message.role === "tool") {
    return { role: "tool", id: message.tool_call_id ?? "", content, ...seen }
  }
  if (message.role === "assistant") {
    const calls = (message.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.function.name,
      arguments: canonicalArguments(call.function.arguments),
    }))
    // Clients echo our reply with its surrounding whitespace changed: the
    // blank lines between several tool_call fences reach them as
    // whitespace-only text that ai-sdk drops, so untrimmed text never matched
    // after a parallel tool call.
    const text = content.trim()
    return calls.length ?
        { role: "assistant", content: text, calls, ...seen }
      : { role: "assistant", content: text, ...seen }
  }
  return { role: message.role, content, ...seen }
}

export interface GeminiAppReply {
  content: string
  calls: Array<GeminiAppToolCall>
}

interface GeminiAppPrefixPlan {
  /** Key of the head this request can continue, when its shape allows one. */
  key?: string
  /** First message the continued conversation has not seen yet. */
  from: number
  /** Key the next request will look up once `reply` is appended. */
  nextKey: (reply: GeminiAppReply) => string
}

/**
 * Undefined when this request can neither continue nor seed a conversation.
 * Requests whose output is validated as JSON, or that prefill the reply, stay
 * on full replay, as in gemini-app2api.
 */
export function planGeminiAppPrefix(
  connectionId: string,
  payload: ChatCompletionsPayload,
): GeminiAppPrefixPlan | undefined {
  if (!geminiAppPrefixReuseEnabled() || payload.response_format) return
  // A prefilled reply reaches the client merged with ours, so the history the
  // next request sends would never match the key stored for it.
  if (payload.messages.at(-1)?.role === "assistant") return
  const policy = JSON.stringify({
    model: payload.model,
    tools: geminiAppTools(payload),
    choice: payload.tool_choice ?? null,
    parallel:
      (payload as { parallel_tool_calls?: unknown }).parallel_tool_calls
      ?? null,
  })
  const normalized = payload.messages.map(normalize)
  const hash = (messages: Array<unknown>) => {
    const h = createHash("sha256").update(`v1\0${connectionId}\0${policy}`)
    for (const message of messages) h.update(`\0${JSON.stringify(message)}`)
    return h.digest("hex")
  }
  const last = payload.messages.findLastIndex((m) => m.role === "assistant")
  const rest = payload.messages.slice(last + 1)
  const continuable =
    last >= 0
    && rest.length > 0
    && rest.every((m) => m.role === "user" || m.role === "tool")
  return {
    ...(continuable ? { key: hash(normalized.slice(0, last + 1)) } : {}),
    from: last + 1,
    nextKey: (reply) =>
      hash([
        ...normalized,
        normalize({
          role: "assistant",
          content: reply.content,
          ...(reply.calls.length ?
            {
              tool_calls: reply.calls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
        }),
      ]),
  }
}

function expired(head: Head, now: number): boolean {
  return (
    now - head.lastUsedAt > IDLE_TTL_MS
    || now - head.createdAt > MAX_AGE_MS
    || head.turns >= MAX_TURNS
  )
}

/** Remove and return the head for `key`; the caller now owns it. */
export function takeGeminiAppHead(key: string): Head | undefined {
  const head = heads.get(key)
  if (!head) return
  heads.delete(key)
  return expired(head, Date.now()) ? undefined : head
}

/** Store the handle a finished turn returned under the next request's key. */
export function putGeminiAppHead(
  key: string,
  handle: GeminiAppHandle,
  previous?: Head,
): void {
  const now = Date.now()
  const head: Head = {
    conversationId: handle.conversationId,
    bytes: handle.bytes,
    createdAt: previous?.createdAt ?? now,
    lastUsedAt: now,
    turns: (previous?.turns ?? 0) + 1,
  }
  if (expired(head, now)) return
  // One head per conversation: a seed that reuses an id replaces the old one.
  for (const [other, entry] of heads) {
    if (entry.conversationId === head.conversationId) heads.delete(other)
  }
  heads.delete(key)
  heads.set(key, head)
  while (heads.size > MAX_HEADS) {
    heads.delete(heads.keys().next().value!)
  }
}

/** Test hook. */
export function clearGeminiAppHeads(): void {
  heads.clear()
}
