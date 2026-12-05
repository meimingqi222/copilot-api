// Amazon Quick usage, after magpie-aws-quick lib/usage.mjs (MIT, see
// MAGPIE-AWS-QUICK-LICENSE). Quick meters agent minutes: a 5-hour session
// bucket and a monthly bucket, both read through the tenant's qbs-event route.
import { randomUUID } from "node:crypto"

import type { ProviderConnection } from "~/lib/provider-connections"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"
import { quickSession } from "~/services/aws-quick/session"
import { QuickError } from "~/services/aws-quick/socket"
import { oauthFetch } from "~/services/oauth/fetch"

const SESSION_SPAN_MS = 5 * 3_600_000

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : {}
}

function number(value: unknown): number | undefined {
  const n = Number(value)
  return value !== null && value !== "" && Number.isFinite(n) ? n : undefined
}

async function qbsEvent(
  connection: ProviderConnection,
  body: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const credential = connection.credentials[0]
  if (!credential)
    throw new QuickError(401, "Amazon Quick account has no session")
  const session = await quickSession(connection, credential)
  const tenant =
    session.tenantUrl || `https://${session.wsHost.replace(/^wss?:\/\//, "")}`
  const response = await oauthFetch(
    `${tenant.replace(/\/+$/, "")}/integration/quick-work/qbs-event`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.token}`,
        "x-amzn-qs-internal-trace-id": randomUUID(),
      },
      body: JSON.stringify(body),
    },
    { signal, proxyUrl: session.proxyUrl },
  )
  if (response.status === 401 || response.status === 403)
    throw new QuickError(401, "Amazon Quick sign-in expired")
  if (!response.ok)
    throw new QuickError(response.status, "Amazon Quick usage read failed")
  return record(await response.json())
}

/** A profile/usage bucket as a quota window; minutes, not percent. */
function bucketWindow(
  id: "session" | "monthly",
  raw: unknown,
  now: number,
): QuotaWindow | undefined {
  const bucket = record(raw)
  const used = number(bucket.used)
  const limit = number(bucket.limit)
  if (used === undefined || !limit || limit <= 0) return undefined
  const resetsAt = number(bucket.resets_at)
  const resumeIn = number(bucket.resume_in_minutes)
  const resetsAtMs =
    resetsAt ? resetsAt * 1000
    : resumeIn && resumeIn > 0 ? now + resumeIn * 60_000
    : undefined
  return {
    id,
    used: Math.min(1, Math.max(0, used / limit)),
    remaining: Math.max(0, limit - used),
    total: limit,
    unit: "units",
    ...(id === "session" && { spanMs: SESSION_SPAN_MS }),
    ...(resetsAtMs && { resetsAtMs }),
  }
}

export async function fetchQuickQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot | undefined> {
  const fetchedAt = Date.now()
  const data = await qbsEvent(
    connection,
    {
      eventType: "invokeAgent",
      eventBody: {
        invokeAgent: {
          path: "profile/usage",
          queryParams: { _method: "GET" },
          body: {},
        },
      },
    },
    signal,
  )
  let agent: unknown = record(data.eventResponse).invokeAgentResponse
  if (typeof agent === "string") {
    try {
      agent = JSON.parse(agent)
    } catch {
      agent = undefined
    }
  }
  let body: unknown = record(agent).body
  if (typeof body === "string") {
    try {
      body = JSON.parse(body)
    } catch {
      body = undefined
    }
  }
  const usage = record(body)
  const windows = [
    bucketWindow("session", usage.session, fetchedAt),
    bucketWindow("monthly", usage.monthly, fetchedAt),
  ].filter((window): window is QuotaWindow => window !== undefined)
  const plan = record(usage.subscription).subscription_type
  return {
    provider: "aws-quick",
    fetchedAt,
    unlimited: false,
    allowance:
      windows.length ?
        { state: "known", windows }
      : { state: "unknown", windows: [] },
    details: { ...(typeof plan === "string" && { plan }) },
  }
}

// Quota fast-fail, after magpie-aws-quick lib/handler.mjs: once a turn hits
// the usage limit, the account fails fast with 429 until its buckets refill,
// instead of burning a turn per request. The window starts at 15 minutes and
// is corrected by a profile/usage probe; while it runs, the buckets are
// re-probed every min(30, max(3, left/10)) minutes, only when requests come.
const cooldowns = new Map<string, { until: number; probedAt: number }>()
const probes = new Map<string, Promise<void>>()

/** When the exhausted buckets refill; 0 when none is exhausted, undefined when unknown. */
function exhaustedUntil(
  snapshot: ProviderQuotaSnapshot | undefined,
): number | undefined {
  if (snapshot?.allowance.state !== "known") return undefined
  let until = 0
  for (const window of snapshot.allowance.windows) {
    if ((window.remaining ?? 1) > 0) continue
    // A session bucket without a reset time gets 30 minutes, monthly a day.
    const fallback = (window.id === "session" ? 30 : 24 * 60) * 60_000
    until = Math.max(until, window.resetsAtMs ?? Date.now() + fallback)
  }
  return until
}

function probe(
  connection: ProviderConnection,
  apply: (until: number) => void,
): Promise<void> {
  const running = probes.get(connection.id)
  if (running) return running
  const next = fetchQuickQuota(connection)
    .then((snapshot) => {
      // A failed or empty probe must not read as recovery.
      const until = exhaustedUntil(snapshot)
      if (until !== undefined) apply(until)
    })
    .catch(() => undefined)
    .finally(() => probes.delete(connection.id))
  probes.set(connection.id, next)
  return next
}

export function markQuickExhausted(connection: ProviderConnection): void {
  const now = Date.now()
  const window = cooldowns.get(connection.id) ?? { until: 0, probedAt: now }
  window.until = Math.max(window.until, now + 15 * 60_000)
  window.probedAt = now
  cooldowns.set(connection.id, window)
  void probe(connection, (until) => {
    const current = cooldowns.get(connection.id)
    if (!current) return
    // Buckets with capacity: the limit was something else; rest briefly.
    current.until = until > Date.now() ? until : Date.now() + 5 * 60_000
    current.probedAt = Date.now()
  })
}

/** Milliseconds this account stays exhausted, 0 when it is usable. */
export async function quickCooldownMs(
  connection: ProviderConnection,
): Promise<number> {
  const window = cooldowns.get(connection.id)
  if (!window) return 0
  const left = window.until - Date.now()
  const interval = Math.min(30, Math.max(3, left / 600_000)) * 60_000
  if (left > 0 && Date.now() - window.probedAt >= interval) {
    window.probedAt = Date.now()
    await probe(connection, (until) => {
      if (until <= Date.now()) cooldowns.delete(connection.id)
      else window.until = until
    })
  }
  const remaining = (cooldowns.get(connection.id)?.until ?? 0) - Date.now()
  if (remaining > 0) return remaining
  cooldowns.delete(connection.id)
  return 0
}
