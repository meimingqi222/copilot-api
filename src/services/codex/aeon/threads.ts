/**
 * Maps a client conversation onto one Codex Aeon cloud thread.
 *
 * The cloud thread keeps the history itself, so a follow-up request only
 * sends what is new: the user's next message, or the results of the tool
 * calls the parked turn is waiting for. That is what keeps the upstream
 * prompt cache warm. A request whose history no longer matches what the
 * thread holds (edited, compacted, another model or tool set) starts a fresh
 * thread and replays the history as one message.
 *
 * A `previous_response_id` chaining client sends only its delta and never
 * the history this module hashes, so a thread reached that way is marked
 * `historyHash: null`: the delta still lands on the right cloud thread, but
 * the next full-history request can no longer prove the prefix and starts
 * fresh instead of guessing.
 */
import { createHash } from "node:crypto"

import type { IRPart, IRTurn, RequestIR } from "~/services/ir/types"

export interface HistoryEntry {
  role: IRTurn["role"]
  parts: Array<IRPart>
  sig: string
}
type Entry = HistoryEntry

export interface PendingToolCall {
  callId: string
  requestId: string
}

/** The last usage snapshot a thread reported; used to spot stale replays. */
export interface AeonUsageSnapshot {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
}

interface AeonThreadState {
  threadId: string
  /** Model, instructions and tools the thread was created with. */
  fingerprint: string
  /** Hash of the flattened history the thread holds; null after a chained turn. */
  historyHash: string | null
  historyLength: number
  /** Tool calls the parked turn waits for; empty when the turn completed. */
  pending: Array<PendingToolCall>
  turnId?: string
  lastUsage?: AeonUsageSnapshot
  inFlight: boolean
  updatedAt: number
}

export type AeonTurnPlan =
  | { kind: "fresh" }
  | {
      kind: "message"
      state: AeonThreadState
      parts: Array<IRPart>
      /** Reached via `previous_response_id`; the entries were delta-only. */
      chained?: boolean
    }
  | {
      kind: "tool_results"
      state: AeonThreadState
      results: Array<Extract<IRPart, { type: "tool_result" }>>
      chained?: boolean
      /** Config drifted since Prewarm; keep the thread's own fingerprint. */
      fingerprintMismatch?: boolean
    }

const TTL_MS = 30 * 60 * 1000
const MAX_THREADS = 500
const threads = new Map<string, AeonThreadState>()
/** Principals whose workspace rejected the permissive sandbox override (403). */
const relaxedSandboxPrincipals = new Set<string>()

function partSignature(part: IRPart): string | undefined {
  switch (part.type) {
    case "text": {
      // Clients join an answer's text blocks differently; compare without whitespace.
      const text = part.text.replace(/\s+/g, "")
      return text ? `t:${text}` : undefined
    }
    case "image":
    case "file": {
      return part.type
    }
    case "tool_call": {
      return `c:${part.id}`
    }
    case "tool_result": {
      return `r:${part.callId}`
    }
    default: {
      // Reasoning and server-side search do not shape what the thread holds.
      return undefined
    }
  }
}

/**
 * Flattens turns into role-tagged parts so the comparison does not depend on
 * how a client groups assistant text and tool calls into turns.
 */
export function flattenHistory(turns: Array<IRTurn>): Array<Entry> {
  const entries: Array<Entry> = []
  for (const turn of turns) {
    for (const part of turn.parts) {
      const sig = partSignature(part)
      if (!sig) continue
      const last = entries.at(-1)
      // Adjacent text of one speaker is one entry however it was split.
      if (
        part.type === "text"
        && last?.role === turn.role
        && last.sig.startsWith("t:")
      ) {
        last.parts.push(part)
        last.sig += sig.slice(2)
        continue
      }
      entries.push({ role: turn.role, parts: [part], sig })
    }
  }
  return entries
}

export function hashHistory(entries: Array<Entry>): string {
  const hash = createHash("sha256")
  for (const entry of entries)
    hash.update(`${entry.role}\u001f${entry.sig}\u001e`)
  return hash.digest("hex")
}

export function threadFingerprint(ir: RequestIR, serviceTier?: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        ir.model,
        serviceTier ?? "",
        ir.instructions,
        (ir.tools ?? []).map((tool) => [
          tool.name,
          tool.description ?? "",
          tool.parameters,
          tool.namespace ?? "",
          tool.originalName ?? "",
          tool.responsesType ?? "",
        ]),
        ir.toolChoice ?? null,
      ]),
    )
    .digest("hex")
}

function prune(now: number): void {
  for (const [key, state] of threads) {
    if (!state.inFlight && now - state.updatedAt > TTL_MS) threads.delete(key)
  }
  if (threads.size <= MAX_THREADS) return
  const idle = [...threads].filter(([, state]) => !state.inFlight)
  idle.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
  for (const [key] of idle.slice(0, threads.size - MAX_THREADS)) {
    threads.delete(key)
  }
}

function toolResultsFor(
  state: AeonThreadState,
  entries: Array<Entry>,
): Array<Extract<IRPart, { type: "tool_result" }>> {
  const pendingIds = new Set(state.pending.map((call) => call.callId))
  return entries.flatMap((entry) =>
    entry.parts.flatMap((part) =>
      part.type === "tool_result" && pendingIds.has(part.callId) ? [part] : [],
    ),
  )
}

/**
 * Decides how to send this request. A reusable thread is marked in flight;
 * the caller must call {@link saveAeonThread} or {@link dropAeonThread}.
 */
export function planAeonTurn(
  key: string | undefined,
  fingerprint: string,
  entries: Array<Entry>,
): AeonTurnPlan {
  prune(Date.now())
  const state = key ? threads.get(key) : undefined
  if (
    !state
    || state.inFlight
    || !state.historyHash
    || entries.length <= state.historyLength
    || hashHistory(entries.slice(0, state.historyLength)) !== state.historyHash
  ) {
    return { kind: "fresh" }
  }
  const tail = entries.slice(state.historyLength)
  if (state.pending.length > 0) {
    // Answering the parked calls comes first: clients routinely send the
    // continuation without the tool_choice (or instructions) the parked
    // turn was created under, and stranding the call on a fingerprint
    // mismatch would replay the transcript instead of answering it.
    const results = toolResultsFor(state, tail)
    // Anything besides the awaited results cannot reach a parked turn.
    if (results.length !== tail.length) return { kind: "fresh" }
    state.inFlight = true
    return {
      kind: "tool_results",
      state,
      results,
      fingerprintMismatch: state.fingerprint !== fingerprint,
    }
  }
  if (state.fingerprint !== fingerprint) return { kind: "fresh" }
  if (!tail.every((entry) => entry.role === "user")) return { kind: "fresh" }
  state.inFlight = true
  return { kind: "message", state, parts: tail.flatMap((entry) => entry.parts) }
}

/**
 * Plans a `previous_response_id` turn: `entries` are the client's delta
 * only, so there is no prefix to verify — the chain lookup itself (scoped
 * to this connection) is the evidence. Anything the parked cloud turn
 * cannot accept (a new user message instead of the awaited results, stray
 * tool output) falls back to a fresh thread.
 */
export function planAeonChainedTurn(
  key: string,
  fingerprint: string,
  entries: Array<Entry>,
): AeonTurnPlan {
  prune(Date.now())
  const state = threads.get(key)
  if (!state || state.inFlight || entries.length === 0) {
    return { kind: "fresh" }
  }
  if (state.pending.length > 0) {
    const results = toolResultsFor(state, entries)
    const allParts = entries.flatMap((entry) => entry.parts)
    if (
      results.length === 0
      || !allParts.every((part) => part.type === "tool_result")
    )
      return { kind: "fresh" }
    state.inFlight = true
    return {
      kind: "tool_results",
      state,
      results,
      chained: true,
      fingerprintMismatch: state.fingerprint !== fingerprint,
    }
  }
  if (state.fingerprint !== fingerprint) return { kind: "fresh" }
  if (!entries.every((entry) => entry.role === "user")) return { kind: "fresh" }
  state.inFlight = true
  return {
    kind: "message",
    state,
    parts: entries.flatMap((entry) => entry.parts),
    chained: true,
  }
}

/** The thread id an Aeon response id (`resp_<threadId>`) points at. */
export function aeonThreadIdFromResponseId(
  responseId: string | null | undefined,
): string | undefined {
  if (!responseId?.startsWith("resp_")) return undefined
  const threadId = responseId.slice("resp_".length)
  return threadId || undefined
}

/** Finds the session key holding `threadId` for this connection, if any. */
export function findAeonThreadKeyByThreadId(
  connectionId: string,
  threadId: string | undefined,
): string | undefined {
  if (!threadId) return undefined
  const prefix = `${connectionId}::`
  for (const [key, state] of threads) {
    if (key.startsWith(prefix) && state.threadId === threadId) return key
  }
  return undefined
}

export function saveAeonThread(
  key: string | undefined,
  state: Omit<AeonThreadState, "inFlight" | "updatedAt">,
): void {
  if (!key) return
  threads.set(key, { ...state, inFlight: false, updatedAt: Date.now() })
  prune(Date.now())
}

export function dropAeonThread(key: string | undefined): void {
  if (key) threads.delete(key)
}

/** Whether this principal already proved the sandbox override is refused. */
export function isAeonSandboxRelaxed(principalKey: string): boolean {
  return relaxedSandboxPrincipals.has(principalKey)
}

export function markAeonSandboxRelaxed(principalKey: string): void {
  relaxedSandboxPrincipals.add(principalKey)
}

export function clearAeonThreadsForTest(): void {
  threads.clear()
  relaxedSandboxPrincipals.clear()
}
