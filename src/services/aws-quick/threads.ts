// Quick thread reuse, after magpie-aws-quick lib/sessions.mjs (MIT, see
// MAGPIE-AWS-QUICK-LICENSE).
//
// Quick keeps a conversation's history server-side per thread_id, while
// Chat Completions clients resend the whole transcript on every request.
// A request is recognized as the continuation of a thread this proxy
// answered by hashing its message chain:
//
//   scope = H(connection, credential, agent mode, system text)
//   key   = H(scope, m1, …, mk, our reply)
//
// Three ways back into a thread, strongest first:
//   1. strict: the request starts with exactly a cached prefix and reply;
//   2. fuzzy: our last reply plus the three messages before it match, for
//      clients that prune or rewrite older history;
//   3. session: a stable session header (x-session-id …) names the chat, and
//      any tool results in the delta answer calls this thread made.
// Anything else starts a fresh thread with the full transcript. Entries are
// taken when matched, so two requests can never append to one thread. Only
// hashes, thread ids, call ids and short notes are written to disk, never
// message content.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

import { PATHS } from "~/lib/paths"
import type { Message } from "~/services/protocols/chat/types"

const TTL_MS = 24 * 3_600_000
const MAX_ENTRIES = 512

export type ClipCategory = "system" | "history"

export interface QuickThreadEntry {
  threadId: string
  /** Fuzzy anchors: our reply, and the three messages before it. */
  replyKey?: string
  tailKey?: string
  /** Call ids this thread emitted last turn (session fallback check). */
  callIds?: Array<string>
  /** Native client calls salvaged last turn; Quick never recorded them. */
  salvageCalls?: Array<{ name: string; arguments: string }>
  /** A tool request that never ran last turn. */
  droppedCall?: { reason: "unterminated" | "invalid"; name: string }
  /** Schema problems in last turn's calls, sent as corrections. */
  argErrors?: Array<string>
  /** Truncation categories this thread was already told about. */
  notedClips?: Array<ClipCategory>
}

export interface QuickReply {
  text: string
  calls: Array<{ id: string; name: string }>
}

const sha = (value: string): string =>
  createHash("sha256").update(value).digest("hex")
const norm = (value: string): string => value.replaceAll(/\s+/g, " ").trim()
// Adapter notes stream inside the assistant content (`> [quick] …`); clients
// echo them back, which must not change how the reply hashes.
const QUICK_NOTE = /(?:^|\n)[ \t]*>[ \t]*\[quick\][^\n]*/g

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) =>
      part.type === "text" || part.type === "output_text" ? part.text : "",
    )
    .join("\n")
}

type HashedMessage = Pick<
  Message,
  "role" | "content" | "tool_calls" | "tool_call_id"
>

/** Canonical form of one message, tolerant to re-serialized arguments and dropped reasoning. */
function canonical(message: HashedMessage): string {
  if (message.role === "assistant") {
    const calls = (message.tool_calls ?? [])
      .map((call) => `${call.id}:${call.function.name}`)
      .join(",")
    return `assistant|${norm(textOf(message.content).replaceAll(QUICK_NOTE, ""))}|${calls}`
  }
  if (message.role === "tool")
    return `tool|${message.tool_call_id ?? ""}|${norm(textOf(message.content))}`
  return `${message.role}|${norm(textOf(message.content))}`
}

const extend = (previous: string, message: HashedMessage) =>
  sha(`${previous}\n${canonical(message)}`)

const replyMessage = (reply: QuickReply): HashedMessage => ({
  role: "assistant",
  content: reply.text,
  tool_calls: reply.calls.map((call) => ({
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: "" },
  })),
})

const replyAnchor = (scope: string, message: HashedMessage) =>
  sha(`${scope}|reply|${canonical(message)}`)
const tailAnchor = (scope: string, messages: Array<HashedMessage>) =>
  sha(`${scope}|tail|${messages.map(canonical).join("\n")}`)

/** The conversation as threads see it: system/developer text lives in the scope. */
export function conversationOf(messages: Array<Message>): Array<Message> {
  return messages.filter((m) => m.role !== "system" && m.role !== "developer")
}

export function threadScope(parts: {
  connectionId: string
  credentialId: string
  mode: string
  systemText: string
}): string {
  return sha(
    JSON.stringify([
      "aws-quick",
      parts.connectionId,
      parts.credentialId,
      parts.mode,
      sha(norm(parts.systemText)),
    ]),
  )
}

/** h[k] = hash of the first k messages under scope; h[0] = scope. */
export function chainHashes(
  scope: string,
  convo: Array<Message>,
): Array<string> {
  const hashes = [scope]
  for (const message of convo)
    hashes.push(extend(hashes.at(-1) ?? scope, message))
  return hashes
}

/** Store entries for a finished turn: the strict key and the entry to keep. */
export function threadRecord(
  scope: string,
  convo: Array<Message>,
  prefixHash: string,
  reply: QuickReply,
): { key: string; anchors: Pick<QuickThreadEntry, "replyKey" | "tailKey"> } {
  const message = replyMessage(reply)
  return {
    key: extend(prefixHash, message),
    anchors: {
      replyKey: replyAnchor(scope, message),
      tailKey: tailAnchor(scope, convo.slice(-3)),
    },
  }
}

export const sessionEntryKey = (scope: string, sessionKey: string) =>
  `sess:${scope}:${sessionKey}`

const lastAssistant = (convo: Array<Message>) =>
  convo.findLastIndex((m) => m.role === "assistant")
const onlyAnswers = (delta: Array<Message>) =>
  delta.length > 0 && delta.every((m) => m.role === "user" || m.role === "tool")

interface StoredEntry {
  entry: QuickThreadEntry
  at: number
}

function readEntries(file: string): Array<[string, StoredEntry]> {
  try {
    const db = JSON.parse(readFileSync(file, "utf8")) as {
      entries?: Record<string, StoredEntry>
    }
    return Object.entries(db.entries ?? {}).filter(
      ([, value]) =>
        typeof value.entry?.threadId === "string" && Number.isFinite(value.at),
    )
  } catch {
    return []
  }
}

export function createThreadStore(
  options: { now?: () => number; file?: () => string } = {},
) {
  const now = options.now ?? Date.now
  let entries: Map<string, StoredEntry> | undefined
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const map = (): Map<string, StoredEntry> => {
    entries ??= new Map(options.file ? readEntries(options.file()) : [])
    return entries
  }
  const persist = () => {
    if (!options.file) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      const file = options.file?.()
      if (!file) return
      try {
        mkdirSync(path.dirname(file), { recursive: true })
        // Salvaged call arguments are message content: memory only.
        const stored = Object.fromEntries(
          [...map()].map(([key, { entry, at }]) => {
            const { salvageCalls: _content, ...kept } = entry
            return [key, { entry: kept, at }]
          }),
        )
        writeFileSync(`${file}.tmp`, JSON.stringify({ entries: stored }))
        renameSync(`${file}.tmp`, file)
      } catch {
        // best effort: the cache is an optimization
      }
    }, 200)
    saveTimer.unref?.()
  }
  const live = (key: string): StoredEntry | undefined => {
    const hit = map().get(key)
    if (hit && now() - hit.at > TTL_MS) {
      map().delete(key)
      return undefined
    }
    return hit
  }
  const take = (key: string): QuickThreadEntry | undefined => {
    const hit = live(key)
    if (!hit) return undefined
    map().delete(key)
    persist()
    return hit.entry
  }
  const store = {
    set(key: string, entry: QuickThreadEntry): void {
      map().delete(key)
      map().set(key, { entry, at: now() })
      while (map().size > MAX_ENTRIES)
        map().delete(map().keys().next().value as string)
      persist()
    },
    /** Put back entries a failed turn took, unless newer ones replaced them. */
    restore(taken: Array<[string, QuickThreadEntry]>): void {
      for (const [key, entry] of taken) if (!live(key)) store.set(key, entry)
    },
    /**
     * The cached thread this conversation continues, taken out of the store.
     * `taken` lists what to put back if the turn fails.
     */
    takeReuse(
      scope: string,
      hashes: Array<string>,
      convo: Array<Message>,
      sessionKey?: string,
    ):
      | {
          taken: Array<[string, QuickThreadEntry]>
          entry: QuickThreadEntry
          delta: Array<Message>
        }
      | undefined {
      // Strict: the hash hit proves the exact position. Assistant turns in
      // the delta are foreign (a gateway failed over and back) and are sent
      // as history.
      for (let i = convo.length - 1; i >= 1; i--) {
        if (convo[i - 1].role !== "assistant") continue
        const entry = take(hashes[i])
        if (entry)
          return {
            taken: [[hashes[i], entry]],
            entry,
            delta: convo.slice(i),
          }
      }
      const a = lastAssistant(convo)
      const delta = convo.slice(a + 1)
      if (a < 0 || !onlyAnswers(delta)) return undefined
      // Fuzzy: our last reply and the three messages before it.
      if (a >= 3) {
        const replyKey = replyAnchor(scope, convo[a])
        const tailKey = tailAnchor(scope, convo.slice(a - 3, a))
        for (const [key, value] of map()) {
          if (now() - value.at > TTL_MS) continue
          if (
            value.entry.replyKey !== replyKey
            || value.entry.tailKey !== tailKey
          )
            continue
          take(key)
          return { taken: [[key, value.entry]], entry: value.entry, delta }
        }
      }
      // Session: one id can cover several subagents, so tool results must
      // answer calls this very thread made; a plain user follow-up resumes.
      if (!sessionKey) return undefined
      const key = sessionEntryKey(scope, sessionKey)
      const entry = take(key)
      if (!entry) return undefined
      const ours = new Set(entry.callIds ?? [])
      const answered = delta.flatMap((m) =>
        m.role === "tool" && m.tool_call_id ? [m.tool_call_id] : [],
      )
      if (!answered.every((id) => ours.has(id))) {
        store.set(key, entry)
        return undefined
      }
      return { taken: [[key, entry]], entry, delta }
    },
  }
  return store
}

export const quickThreads = createThreadStore({
  file: () => path.join(PATHS.APP_DIR, "aws-quick-threads.json"),
})
