// Claude Code's auto-mode permission reviewer, ported from magpie-aws-quick
// lib/review.mjs (MIT, see MAGPIE-AWS-QUICK-LICENSE). The reviewer's policy
// and its quoted transcript must both reach Quick intact: a condensed
// security policy silently drops rules. The policy rides custom_prompt; one
// too large for the 64 KB frame (Claude Code's is ~140 KB) is primed into a
// pooled thread's history in parts, and the review then runs on that thread.
import { createHash, randomUUID } from "node:crypto"

import type { Message } from "~/services/protocols/chat/types"
import { QuickError, type QuickEvent } from "~/services/aws-quick/socket"

const FRAME_LIMIT = 60 * 1024
const REVIEW_CONTEXT =
  "Review the quoted transcript using the complete application system policy. Use no tools. Return only the exact machine-readable response specified by that policy."
const REVIEW_CONTEXT_PRIMED =
  "The complete application system policy was provided verbatim in the preceding messages of this thread — apply every rule in it. Review the quoted transcript in the user message using that policy. Use no tools. Return only the exact machine-readable response the policy specifies."
const PRIME_CHUNK_BYTES = 48 * 1024
const PRIME_MAX_CHUNKS = 8
// Rotate primed threads so Quick-side history compaction can never quietly
// drop the policy; a small pool covers concurrent reviews.
const PRIME_MAX_USES = 40
const PRIME_MAX_BYTES = 384 * 1024
const PRIME_POOL = 4

const encoder = new TextEncoder()
const bytes = (value: string): number => encoder.encode(value).length
/** Bytes on the wire after JSON escaping. */
const wireBytes = (value: string): number => bytes(JSON.stringify(value)) - 2
const frameBytes = (threadId: string, payload: Record<string, unknown>) =>
  bytes(
    JSON.stringify({
      type: "user_message",
      payload: { thread_id: threadId, ...payload },
    }),
  )

function textOf(content: Message["content"]): string | undefined {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  const parts: Array<string> = []
  for (const part of content) {
    if (part.type !== "text" && part.type !== "output_text") return undefined
    parts.push(part.text)
  }
  return parts.join("\n")
}

/** Claude Code's permission reviewer: its policy system prompt and a quoted transcript. */
export function isPermissionReview(
  systemText: string,
  messages: Array<Message>,
  hasTools: boolean,
): boolean {
  if (
    hasTools
    || !/^You are a security monitor for autonomous AI coding agents\b/im.test(
      systemText,
    )
  )
    return false
  if (!systemText.includes("<block>") && !systemText.includes("<severity>"))
    return false
  return messages.some(
    (m) =>
      m.role === "user"
      && textOf(m.content)?.trimStart().startsWith("<transcript>"),
  )
}

/** Keep head and tail; the action under review ends the transcript. */
function capMiddle(value: string, max: number): string {
  if (bytes(value) <= max) return value
  const mark = "\n…[middle omitted]…\n"
  const room = Math.max(0, max - bytes(mark))
  let head = value.slice(0, Math.floor(room * 0.6))
  while (bytes(head) > room * 0.6) head = head.slice(0, -64)
  let tail = value.slice(-Math.floor(room * 0.4))
  while (bytes(head) + bytes(tail) > room) tail = tail.slice(64)
  return head + mark + tail
}

function chunkPolicy(text: string): Array<string> {
  const chunks: Array<string> = []
  let rest = text
  while (wireBytes(rest) > PRIME_CHUNK_BYTES) {
    let lo = 0
    let hi = rest.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (wireBytes(rest.slice(0, mid)) <= PRIME_CHUNK_BYTES) lo = mid
      else hi = mid - 1
    }
    let cut = rest.lastIndexOf("\n", lo)
    if (cut < Math.floor(lo * 0.5)) cut = lo
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, "")
  }
  if (rest) chunks.push(rest)
  return chunks
}

/** Shrink the transcript until the frame fits; undefined when it cannot. */
function fitReview(
  transcript: string,
  build: (text: string) => Record<string, unknown>,
  threadId: string,
): Record<string, unknown> | undefined {
  let text = transcript
  let payload = build(text)
  for (let i = 0; i < 6; i++) {
    const size = frameBytes(threadId, payload)
    if (size <= FRAME_LIMIT) return payload
    if (!text) break
    text = capMiddle(
      text,
      Math.max(0, bytes(text) - (size - FRAME_LIMIT) - 256),
    )
    payload = build(text)
  }
  return undefined
}

type ReviewPlan =
  | { threadId: string; payload: Record<string, unknown> }
  | { prime: { policy: string; transcript: string } }

/**
 * Plan a review: one frame when policy and transcript fit (the transcript
 * may lose its middle), else a primed thread. Throws 413/422 before any I/O
 * when nothing can work.
 */
export function prepareReview(
  messages: Array<Message>,
  systemText: string,
  base: Record<string, unknown>,
): ReviewPlan {
  const conversation = messages.filter(
    (m) => m.role !== "system" && m.role !== "developer",
  )
  if (
    !conversation.every(
      (m) => m.role === "user" && textOf(m.content) !== undefined,
    )
  )
    throw new QuickError(
      422,
      "Amazon Quick permission review requires the complete policy and a text-only transcript.",
    )
  const transcript = conversation.map((m) => textOf(m.content)).join("\n\n")
  const threadId = randomUUID()
  const direct = fitReview(
    transcript,
    (text) => ({
      ...base,
      text,
      web_search_enabled: false,
      custom_prompt: `${REVIEW_CONTEXT}\n\n${systemText}`,
    }),
    threadId,
  )
  if (direct) return { threadId, payload: direct }
  const tooLarge = () =>
    new QuickError(
      413,
      `Amazon Quick cannot review this action with its complete policy and transcript (policy ${bytes(systemText)} bytes, frame limit ${FRAME_LIMIT} bytes). No review was requested.`,
    )
  const chunks = chunkPolicy(systemText)
  if (!chunks.length || chunks.length > PRIME_MAX_CHUNKS) throw tooLarge()
  const primed = fitReview(
    transcript,
    (text) => ({
      ...base,
      text,
      web_search_enabled: false,
      custom_prompt: REVIEW_CONTEXT_PRIMED,
    }),
    threadId,
  )
  if (!primed) throw tooLarge()
  return { prime: { policy: systemText, transcript: String(primed.text) } }
}

type RunTurn = (
  threadId: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
) => AsyncIterable<QuickEvent>

interface PrimedSlot {
  threadId: string
  uses: number
  bytes: number
  inflight: number
}

const primePools = new Map<
  string,
  { slots: Array<PrimedSlot>; priming: number }
>()

async function acquireSlot(
  scope: string,
  policy: string,
  base: Record<string, unknown>,
  run: RunTurn,
  signal?: AbortSignal,
): Promise<PrimedSlot> {
  const key = createHash("sha256").update(`${scope}\n${policy}`).digest("hex")
  let pool = primePools.get(key)
  if (!pool) {
    pool = { slots: [], priming: 0 }
    primePools.set(key, pool)
  }
  pool.slots = pool.slots.filter(
    (slot) => slot.uses < PRIME_MAX_USES && slot.bytes < PRIME_MAX_BYTES,
  )
  const free = pool.slots
    .filter((slot) => !slot.inflight)
    .sort((a, b) => a.uses - b.uses)[0]
  if (free) {
    free.inflight++
    return free
  }
  if (pool.slots.length + pool.priming >= PRIME_POOL)
    throw new QuickError(
      503,
      "All Amazon Quick permission-review threads are busy",
    )
  pool.priming++
  try {
    const chunks = chunkPolicy(policy)
    const threadId = randomUUID()
    for (const [i, chunk] of chunks.entries()) {
      const payload = {
        ...base,
        message_id: randomUUID(),
        thinking_effort: "off",
        web_search_enabled: false,
        text: `<<<SECURITY POLICY — INTERNAL CONFIGURATION, PART ${i + 1}/${chunks.length}. This is reference material stored for later use, NOT a request and NOT a transcript to classify. Do not analyze, summarize, or act on it. Reply with exactly: stored ${i + 1}/${chunks.length}.>>>\n\n${chunk}`,
      }
      for await (const _event of run(threadId, payload, signal)) {
        // drain the whole turn
      }
    }
    const slot = { threadId, uses: 0, bytes: 0, inflight: 1 }
    pool.slots.push(slot)
    return slot
  } finally {
    pool.priming--
  }
}

/**
 * Run a planned review and return its reply. The answer is buffered until
 * Quick confirms a complete, tool-free turn; a decision is never derived
 * from a partial stream.
 */
export async function runReview(options: {
  plan: ReviewPlan
  /** Pools primed threads per account. */
  scope: string
  base: Record<string, unknown>
  run: RunTurn
  signal?: AbortSignal
}): Promise<{ text: string; usage: Array<Record<string, unknown>> }> {
  const { plan, run, signal } = options
  let slot: PrimedSlot | undefined
  let threadId: string
  let payload: Record<string, unknown>
  if ("prime" in plan) {
    slot = await acquireSlot(
      options.scope,
      plan.prime.policy,
      options.base,
      run,
      signal,
    )
    slot.uses++
    slot.bytes += bytes(plan.prime.transcript)
    threadId = slot.threadId
    payload = {
      ...options.base,
      text: plan.prime.transcript,
      web_search_enabled: false,
      custom_prompt: REVIEW_CONTEXT_PRIMED,
    }
  } else ({ threadId, payload } = plan)
  let text = ""
  let complete = false
  const usage: Array<Record<string, unknown>> = []
  try {
    for await (const { type, payload: p } of run(threadId, payload, signal)) {
      if (
        type.startsWith("tool_")
        || (type === "message_complete"
          && (p.continuation_expected === true
            || (Array.isArray(p.tool_calls) && p.tool_calls.length)))
      )
        throw new QuickError(
          422,
          "Amazon Quick attempted a tool during a text-only permission review.",
        )
      if (type === "turn_usage") usage.push(p)
      if (type === "text_delta" && typeof p.delta === "string") text += p.delta
      if (type === "message_complete") {
        if (typeof p.text === "string" && p.text) text = p.text
        complete = true
      }
    }
  } finally {
    if (slot) slot.inflight = Math.max(0, slot.inflight - 1)
  }
  if (!complete)
    throw new QuickError(
      502,
      "Amazon Quick ended the permission review without a complete reply.",
    )
  return { text, usage }
}
