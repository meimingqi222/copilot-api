/**
 * Per-pool account warm-up targets.
 *
 * `warmup.ts` owns scheduling: slots, per-slot dedupe, persistence and the
 * skip report. Everything that differs between the warmable wires lives here
 * as data — which protocol and endpoint a pool warms, which model families
 * are cheap enough to send, what an idle quota window looks like, and how the
 * minimal request is sent. Adding a warmable provider is one entry here, not
 * another protocol/endpoint/pool branch in the scheduler.
 */

import type {
  ApiCredential,
  ModelEndpoint,
  ProviderConnection,
  ProviderProtocol,
} from "~/lib/provider-connections"
import type { QuotaSnapshot } from "~/lib/quota/types"
import type { AntigravityQuotaSummaryPayload } from "~/lib/quota/parsers"
import type { getSystemSettings } from "~/lib/system-config"

import {
  resolveAntigravityQuotaWindows,
  resolveClaudeQuotaWindows,
  resolveCodexQuotaWindows,
} from "~/lib/quota/cycles"
import { createAntigravityChatCompletionsOnce } from "~/services/antigravity/create-chat-completions-once"
import { createClaudeMessagesOnce } from "~/services/claude/create-messages-once"
import { lowestCodexReasoningEffort } from "~/services/codex/client-models"
import { createCodexResponsesOnce } from "~/services/codex/create-responses-once"

/**
 * A warm-up pool: one configured model slot per provider allowance. The set is
 * owned by the system-config schema, which is also what the admin editor and
 * the stored per-pool dedupe key use.
 */
export type WarmupPool = keyof ReturnType<
  typeof getSystemSettings
>["accountWarmup"]["models"]

const WARMUP_PROMPT = "hi"

export const FIVE_HOUR_WINDOW_MS = 18_000_000

const WARMUP_WINDOW_SLACK_MS = 10 * 60_000

type WindowDecision = { slot: string } | string

interface IdleWindowInput {
  snapshot: QuotaSnapshot
  details: Record<string, unknown>
  now: number
}

interface WarmupSendInput {
  connection: ProviderConnection
  credential: ApiCredential
  model: string
  signal: AbortSignal
}

export interface WarmupTarget {
  pool: WarmupPool
  /** Connection protocol whose allowance this pool spends. */
  protocol: ProviderProtocol
  /** Wire endpoint the pool's models must support (and the slot is keyed by). */
  endpoint: ModelEndpoint
  /** Low-cost families worth a synthetic request, best first. */
  lowCostFamilies: ReadonlyArray<RegExp>
  /** Restricts candidates to this pool; undefined accepts every model. */
  acceptsModel?: (upstreamId: string) => boolean
  checkWindow(input: IdleWindowInput): WindowDecision
  send(input: WarmupSendInput): Promise<unknown>
}

type QuotaWindows = ReturnType<typeof resolveClaudeQuotaWindows>

function checkFiveHour(
  window: QuotaWindows[number],
  input: IdleWindowInput,
): WindowDecision {
  const reset = window.windowEndMs
  const end = new Date(reset).toISOString()
  if (window.usedPercent == null) return "five hour usage is unknown"
  if (reset <= input.snapshot.fetchedAt) return { slot: `window:${end}` }
  // A full span can be an idle estimate or a window just started elsewhere.
  const remaining = reset - input.now
  if (
    window.usedPercent === 0
    && Math.abs(remaining - FIVE_HOUR_WINDOW_MS) <= WARMUP_WINDOW_SLACK_MS
  )
    return { slot: `idle:${end}` }
  return `the window runs until ${end}`
}

function antigravityWindow(
  input: IdleWindowInput,
  pool: "antigravityGemini" | "antigravityClaude",
): WindowDecision {
  const groups = (input.details as AntigravityQuotaSummaryPayload).groups ?? []
  const matching = groups.filter((group) => {
    const label = group.displayName || group.display_name || ""
    const gemini = /gemini/i.test(label)
    const claude = /claude/i.test(label)
    return pool === "antigravityGemini" ? gemini && !claude : claude && !gemini
  })
  // Ambiguous groups and weekly-only/free plans are deliberately not warmed.
  if (matching.length !== 1)
    return matching.length === 0 ?
        `no quota group matched ${pool}`
      : `${matching.length} quota groups matched ${pool}`
  const windows = resolveAntigravityQuotaWindows({ groups: matching })
  const fiveHour = windows.find(
    (window) =>
      window.windowEndMs - window.windowStartMs === FIVE_HOUR_WINDOW_MS,
  )
  const weekly = windows.find(
    (window) => window.windowEndMs - window.windowStartMs === 604_800_000,
  )
  if (!fiveHour) return "five hour window is missing"
  if (!weekly) return "weekly window is missing"
  if (weekly.usedPercent == null) return "weekly usage is unknown"
  if (weekly.usedPercent >= 100) return "weekly allowance is exhausted"
  if (weekly.windowEndMs <= input.now) return "weekly window has already ended"
  return checkFiveHour(fiveHour, input)
}

function oauthWindow(
  resolveWindows: (
    details: Record<string, unknown>,
    referenceTimeMs: number,
  ) => QuotaWindows,
): (input: IdleWindowInput) => WindowDecision {
  return (input) => {
    // A depleted weekly allowance must never turn a warmup into paid extra usage.
    if (input.snapshot.premiumInteractionsRemaining === undefined)
      return "weekly allowance is unknown"
    if (input.snapshot.premiumInteractionsRemaining <= 0)
      return "weekly allowance is exhausted"
    const windows = resolveWindows(input.details, input.snapshot.fetchedAt)
    const full = windows.find(
      (window) =>
        (window.usedPercent ?? 0) >= 100 && window.windowEndMs > input.now,
    )
    if (full)
      return `${full.id} window is at ${Math.round(full.usedPercent ?? 0)}% until ${new Date(full.windowEndMs).toISOString()}`
    // Missing or malformed reset data must not be mistaken for an idle
    // account: without it there is no window to align to.
    const fiveHour = windows.find((window) =>
      ["five_hour", "five-hour"].includes(window.id),
    )
    if (fiveHour) return checkFiveHour(fiveHour, input)
    if (resolveWindows !== resolveClaudeQuotaWindows)
      return "quota read has no five hour window"
    const raw = input.details.five_hour
    if (
      raw === null
      || (typeof raw === "object"
        && "utilization" in raw
        && raw.utilization === 0
        && "resets_at" in raw
        && raw.resets_at === null)
    )
      return { slot: "unstarted" }
    return "reset data is missing or malformed"
  }
}

function antigravitySender(reasoningEffort: boolean) {
  return async ({ connection, credential, model, signal }: WarmupSendInput) =>
    createAntigravityChatCompletionsOnce(
      { connection, credential },
      {
        model,
        messages: [{ role: "user", content: WARMUP_PROMPT }],
        max_tokens: 1,
        stream: false,
        ...(reasoningEffort ?
          // Pro models reject minimal; low is supported by Pro and Flash.
          { reasoning_effort: "low" as const }
        : {}),
      },
      signal,
    )
}

async function sendClaudeMessages({
  connection,
  credential,
  model,
  signal,
}: WarmupSendInput) {
  return createClaudeMessagesOnce(
    { connection, credential },
    {
      model,
      messages: [{ role: "user", content: WARMUP_PROMPT }],
      max_tokens: 1,
      stream: false,
    },
    signal,
  )
}

async function sendCodexResponses({
  connection,
  credential,
  model,
  signal,
}: WarmupSendInput) {
  const effort = lowestCodexReasoningEffort(connection.id, model)
  return createCodexResponsesOnce(
    { connection, credential },
    {
      model,
      // The upstream rejects a bare string: input must be a list of
      // message items (400 "Input must be a list").
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: WARMUP_PROMPT }],
        },
      ],
      tools: [],
      ...(effort ? { reasoning: { effort } } : {}),
      stream: false,
      store: false,
    },
    signal,
  )
}

const TARGETS: Record<WarmupPool, WarmupTarget> = {
  claude: {
    pool: "claude",
    protocol: "claude-native",
    endpoint: "messages",
    lowCostFamilies: [/^claude-.*haiku(?:-|$)/i],
    checkWindow: oauthWindow(resolveClaudeQuotaWindows),
    send: sendClaudeMessages,
  },
  codex: {
    pool: "codex",
    protocol: "codex-native",
    endpoint: "responses",
    // These are low-cost families, not a claim about exact subscription pricing.
    lowCostFamilies: [/-luna(?:-|$)/i, /-mini(?:-|$)/i],
    checkWindow: oauthWindow(resolveCodexQuotaWindows),
    send: sendCodexResponses,
  },
  antigravityGemini: {
    pool: "antigravityGemini",
    protocol: "antigravity-native",
    endpoint: "chat",
    lowCostFamilies: [/^gemini-.*-flash(?:-|$)/i],
    acceptsModel: (upstreamId) => /^gemini-/i.test(upstreamId),
    checkWindow: (input) => antigravityWindow(input, "antigravityGemini"),
    send: antigravitySender(true),
  },
  antigravityClaude: {
    pool: "antigravityClaude",
    protocol: "antigravity-native",
    endpoint: "chat",
    lowCostFamilies: [/^claude-.*haiku(?:-|$)/i],
    acceptsModel: (upstreamId) => /^claude-/i.test(upstreamId),
    checkWindow: (input) => antigravityWindow(input, "antigravityClaude"),
    send: antigravitySender(false),
  },
}

/** Declared order is the pool order the catalog and the scheduler walk. */
export const WARMUP_TARGETS: ReadonlyArray<WarmupTarget> =
  Object.values(TARGETS)

const TARGETS_BY_PROTOCOL = new Map<ProviderProtocol, Array<WarmupTarget>>()
for (const target of WARMUP_TARGETS) {
  const list = TARGETS_BY_PROTOCOL.get(target.protocol) ?? []
  list.push(target)
  TARGETS_BY_PROTOCOL.set(target.protocol, list)
}

/** Whether a scheduled warmup can ever send for this protocol. */
export function isWarmableProtocol(protocol: ProviderProtocol): boolean {
  return TARGETS_BY_PROTOCOL.has(protocol)
}

/** Every pool a connection of this protocol warms, in declared order. */
export function warmupTargetsForProtocol(
  protocol: ProviderProtocol,
): ReadonlyArray<WarmupTarget> {
  return TARGETS_BY_PROTOCOL.get(protocol) ?? []
}
