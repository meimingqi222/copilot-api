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

import { resolveTranscriptScopeId } from "~/lib/request-scope"
import type { RequestExecutionContext } from "~/services/providers/runtime"
import type { ChatCompletionsPayload } from "~/services/protocols/chat/types"

import {
  geminiAppTools,
  messageText,
  type GeminiAppImage,
  type GeminiAppToolCall,
} from "./prompt"
import type { GeminiAppHandle } from "./wire"

const MAX_HEADS = 256
const MAX_OWNER_HEADS = 8
const IDLE_TTL_MS = 25 * 60_000
const MAX_AGE_MS = 60 * 60_000
const MAX_TURNS = 64

/**
 * Content-free digests of a history, one entry per message, kept beside a
 * head so a miss can say where the client's history stopped matching.
 */
interface Trail {
  connectionId: string
  owner: string
  policy: string
  messages: Array<Fingerprint>
  /** Our reply as hashed, to locate where a client's echo of it differs. */
  reply?: { content: string; calls?: Array<CallFingerprint> }
}

type Fingerprint = Record<
  "role" | "content" | "calls" | "ids" | "images",
  string
>

interface Head extends GeminiAppHandle {
  createdAt: number
  lastUsedAt: number
  turns: number
  trail?: Trail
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

type NormalizedCall = { id: string; name: string; arguments: string }
type CallFingerprint = { id: string; signature: string }

interface NormalizedMessage {
  role: Message["role"]
  content: string
  id?: string
  calls?: Array<NormalizedCall>
  images?: Array<string>
}

/** What of a message the upstream conversation depends on. */
function normalize(message: Message): NormalizedMessage {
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

/** Maka can replay a parallel batch in ledger commit order. Match by unique
 * ID and arguments, but only for the reply at the cache boundary. */
function prefixReply(message: NormalizedMessage): NormalizedMessage {
  const { calls } = message
  if (!calls || calls.length < 2) return message
  const ids = new Set(calls.map((call) => call.id))
  if (ids.has("") || ids.size !== calls.length) return message
  return {
    ...message,
    calls: calls.toSorted((a, b) =>
      a.id < b.id ? -1
      : a.id > b.id ? 1
      : 0,
    ),
  }
}

const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex")
    .slice(0, 12)

function fingerprint(message: NormalizedMessage): Fingerprint {
  const { calls } = message
  return {
    role: String(message.role),
    content: digest(message.content),
    calls: digest(calls?.map((call) => [call.name, call.arguments])),
    ids: digest([message.id, calls?.map((call) => call.id)]),
    images: digest(message.images),
  }
}

/** The fields are already fingerprints; do not rehash them for each head. */
function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return (
    a.role === b.role
    && a.content === b.content
    && a.calls === b.calls
    && a.ids === b.ids
    && a.images === b.images
  )
}

/** Where an echoed reply's text left ours, in positions and lengths only. */
function compareText(ours: string, theirs: string): string {
  let at = 0
  while (at < ours.length && ours[at] === theirs[at]) at++
  const loose = (text: string) => text.replaceAll(/\s+/g, "")
  return ` (char ${at} of ${ours.length} vs ${theirs.length}${loose(ours) === loose(theirs) ? ", whitespace only" : ""})`
}

function fingerprintCall({
  id,
  name,
  arguments: args,
}: NormalizedCall): CallFingerprint {
  return { id, signature: digest([name, args]) }
}

/** How an echoed reply's tool calls differ from ours, in counts only. */
function compareCalls(
  ours: Array<CallFingerprint>,
  theirs: Array<CallFingerprint>,
): string {
  const echoed = new Map(theirs.map((call) => [call.id, call]))
  const kept = ours.filter((call) => echoed.has(call.id))
  const changed = kept.filter(
    (call) => echoed.get(call.id)!.signature !== call.signature,
  ).length
  const keptIds = new Set(kept.map((call) => call.id))
  const order = theirs
    .filter((call) => keptIds.has(call.id))
    .map((call) => call.id)
  const reordered = kept.some((call, i) => call.id !== order[i])
  return ` (calls: ours ${ours.length}, theirs ${theirs.length}, ${ours.length - kept.length} dropped, ${theirs.length - kept.length} added, ${changed} changed${reordered ? ", reordered" : ""})`
}

/**
 * Why `trail` found no head: where the closest stored history diverges.
 * `messageAt` reads the request's own normalized message, for comparing our
 * reply with the client's echo of it.
 */
function explainMiss(
  trail: Trail,
  messageAt: (index: number) => NormalizedMessage | undefined,
): string {
  let best: Trail | undefined
  let shared = -1
  for (const head of heads.values()) {
    if (head.trail?.connectionId !== trail.connectionId) continue
    let n = 0
    const stored = head.trail.messages
    while (
      n < stored.length
      && n < trail.messages.length
      && sameFingerprint(stored[n]!, trail.messages[n]!)
    )
      n++
    if (n > shared) {
      shared = n
      best = head.trail
    }
  }
  if (!best || shared === 0) {
    return "no stored conversation shares its start (new conversation, or state lost on restart)"
  }
  const stored = best.messages
  const total = `${shared} of ${stored.length} stored messages match`
  if (shared === stored.length && shared === trail.messages.length) {
    return best.policy === trail.policy ?
        `${total}, stored under another key`
      : `${total}, but the model or tools changed`
  }
  if (shared === trail.messages.length) {
    return `${total}; the request ends earlier (an older turn retried or edited)`
  }
  if (shared === stored.length) return `${total}; the request has more`
  const ours = stored[shared]!
  const theirs = trail.messages[shared]!
  const fields = (Object.keys(ours) as Array<keyof Fingerprint>).filter(
    (field) => ours[field] !== theirs[field],
  )
  const reply = shared === stored.length - 1 ? best.reply : undefined
  const echo = messageAt(shared)
  let detail = ""
  if (reply && echo && fields.includes("content")) {
    detail += compareText(reply.content, echo.content)
  }
  if (reply && echo && (fields.includes("calls") || fields.includes("ids"))) {
    detail += compareCalls(
      reply.calls ?? [],
      echo.calls?.map(fingerprintCall) ?? [],
    )
  }
  return `${total}; message ${shared + 1} (${theirs.role}) differs in ${fields.join(", ")}${detail}`
}

export interface GeminiAppReply {
  content: string
  calls: Array<GeminiAppToolCall>
}

interface GeminiAppPrefixPlan {
  /** Key of the head this request can continue, when its shape allows one. */
  key?: string
  canResume: (account: string) => boolean
  /** First message the continued conversation has not seen yet. */
  from: number
  /** Key the next request will look up once `reply` is appended. */
  nextKey: (reply: GeminiAppReply) => string
  /** What to keep beside the head stored under `nextKey(reply)`. */
  nextTrail: (reply: GeminiAppReply) => Trail
  /** For a request with a `key` that found no head: why, without content. */
  explainMiss: () => string
}

/**
 * Undefined when this request can neither continue nor seed a conversation.
 * Requests whose output is validated as JSON, or that prefill the reply, stay
 * on full replay, as in gemini-app2api.
 */
export function planGeminiAppPrefix(
  connectionId: string,
  payload: ChatCompletionsPayload,
  ctx?: RequestExecutionContext,
): GeminiAppPrefixPlan | undefined {
  if (
    !geminiAppPrefixReuseEnabled()
    || payload.response_format
    || payload.store === false
    || ctx?.disableContinuation
  )
    return
  // A prefilled reply reaches the client merged with ours, so the history the
  // next request sends would never match the key stored for it.
  if (payload.messages.at(-1)?.role === "assistant") return
  const owner =
    ctx?.c ?
      resolveTranscriptScopeId(ctx.c)
    : (ctx?.transcriptScopeId ?? "anonymous")
  const partition = createHash("sha256")
    .update(
      JSON.stringify([
        owner,
        ctx?.conversationScopeId,
        ctx?.executionSessionId,
        payload.prompt_cache_key,
        payload.user,
      ]),
    )
    .digest("hex")
  const scope = (account: string) => `${partition}:${account}`
  const policy = JSON.stringify({
    model: payload.model,
    tools: geminiAppTools(payload),
    choice: payload.tool_choice ?? null,
    parallel: payload.parallel_tool_calls ?? null,
  })
  const normalized = payload.messages.map(normalize)
  const hash = (messages: Array<unknown>) => {
    const h = createHash("sha256").update(policy)
    for (const message of messages) h.update(`\0${JSON.stringify(message)}`)
    return h.digest("hex")
  }
  const last = payload.messages.findLastIndex((m) => m.role === "assistant")
  const rest = payload.messages.slice(last + 1)
  const continuable =
    last >= 0
    && rest.length > 0
    && rest.every((m) => m.role === "user" || m.role === "tool")
  const replied = (reply: GeminiAppReply) =>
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
    })
  const trail = (
    messages: Array<NormalizedMessage>,
    reply?: NormalizedMessage,
  ): Trail => ({
    connectionId: scope(connectionId),
    owner,
    policy: digest(policy),
    messages: [...messages, ...(reply ? [reply] : [])].map(fingerprint),
    ...(reply ?
      {
        reply: {
          content: reply.content,
          calls: reply.calls?.map(fingerprintCall),
        },
      }
    : {}),
  })
  // Hash the transcript once, regardless of how many accounts can serve it.
  const prefix =
    continuable ?
      hash([...normalized.slice(0, last), prefixReply(normalized[last]!)])
    : undefined
  return {
    key: prefix && `${scope(connectionId)}:${prefix}`,
    canResume(account) {
      const head = prefix && heads.get(`${scope(account)}:${prefix}`)
      return !!head && !expired(head, Date.now())
    },
    from: last + 1,
    nextKey: (reply) =>
      `${scope(connectionId)}:${hash([...normalized, prefixReply(replied(reply))])}`,
    nextTrail: (reply) => trail(normalized, replied(reply)),
    explainMiss: () =>
      explainMiss(
        trail(normalized.slice(0, last + 1)),
        (index) => normalized[index],
      ),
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
  trail?: Trail,
): void {
  const now = Date.now()
  const head: Head = {
    conversationId: handle.conversationId,
    bytes: handle.bytes,
    createdAt: previous?.createdAt ?? now,
    lastUsedAt: now,
    turns: (previous?.turns ?? 0) + 1,
    ...(trail ? { trail } : {}),
  }
  if (expired(head, now)) return
  // One head per conversation: a seed that reuses an id replaces the old one.
  heads.delete(key)
  let oldest: string | undefined
  let owned = 0
  for (const [other, entry] of heads) {
    if (
      expired(entry, now)
      || (entry.conversationId === head.conversationId
        && entry.trail?.connectionId === trail?.connectionId)
    ) {
      heads.delete(other)
    } else if (trail && entry.trail?.owner === trail.owner) {
      oldest ??= other
      owned++
    }
  }
  if (oldest && owned >= MAX_OWNER_HEADS) heads.delete(oldest)
  heads.set(key, head)
  while (heads.size > MAX_HEADS) {
    heads.delete(heads.keys().next().value!)
  }
}

/** Test hook. */
export function clearGeminiAppHeads(): void {
  heads.clear()
}
