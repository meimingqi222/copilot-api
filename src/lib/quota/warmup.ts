import type { ProviderConnection } from "~/lib/provider-connections"
import type { WarmupPool, WarmupTarget } from "~/lib/quota/warmup-targets"

import { HTTPError } from "~/lib/error"
import { createLogger } from "~/lib/logger"
import {
  getMutableProviderConnection,
  isCredentialAvailable,
  listAccountManagedConnections,
  persistProviderConnections,
} from "~/lib/provider-connections"
import { refreshManagedQuota } from "~/lib/quota/refresh"
import {
  FIVE_HOUR_WINDOW_MS,
  isWarmableProtocol,
  WARMUP_TARGETS,
  warmupTargetsForProtocol,
} from "~/lib/quota/warmup-targets"
import {
  acquireRouteTargetSlot,
  routeTargetLoad,
} from "~/lib/route-target/load"
import { sanitizeDiagnosticSnippet } from "~/lib/security-sanitizer"
import { getSystemSettings } from "~/lib/system-config"
import { IR_WIRES } from "~/services/ir/types"

const logger = createLogger("quota")

let running = false
let lastCheck = 0
// Skips used to return silently, which made "warmed nothing" indistinguishable
// from "never ran". Report every reason once per window: the ticker fires
// every 30 seconds, so repeating a reason would bury the single line that
// explains why nothing was sent.
const reportedSkips = new Map<string, string>()

function warmupCandidates(
  connection: ProviderConnection,
  target: WarmupTarget,
) {
  return (connection.models ?? []).filter(
    (model) =>
      model.enabled
      && model.endpoints.includes(target.endpoint)
      && (target.acceptsModel?.(model.upstreamId) ?? true),
  )
}

/**
 * Version numbers in a model ID, ignoring 8-digit snapshot dates:
 * `claude-3-5-haiku-20241022` → [3, 5], `claude-haiku-4-5` → [4, 5].
 */
function modelVersion(id: string): Array<number> {
  return (id.match(/\d+/g) ?? []).filter((run) => run.length <= 4).map(Number)
}

/** Newest first: compares version numbers, then the full ID (snapshot date). */
function newerModelFirst(a: string, b: string): number {
  const left = modelVersion(a)
  const right = modelVersion(b)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (right[index] ?? 0) - (left[index] ?? 0)
    if (diff !== 0) return diff
  }
  return b.localeCompare(a, undefined, { numeric: true })
}

export function getAccountWarmupModels() {
  const catalog = {} as Record<
    WarmupPool,
    Array<{ id: string; name: string; recommended: boolean }>
  >
  for (const target of WARMUP_TARGETS) {
    const models = new Map<
      string,
      { id: string; name: string; recommended: boolean }
    >()
    const families = target.lowCostFamilies
    for (const connection of listAccountManagedConnections()) {
      if (!connection.enabled || connection.protocol !== target.protocol)
        continue
      for (const model of warmupCandidates(connection, target)) {
        if (!models.has(model.upstreamId))
          models.set(model.upstreamId, {
            id: model.upstreamId,
            name: model.name || model.upstreamId,
            recommended: families.some((family) =>
              family.test(model.upstreamId),
            ),
          })
      }
    }
    const rank = (id: string) => {
      const index = families.findIndex((family) => family.test(id))
      return index < 0 ? families.length : index
    }
    catalog[target.pool] = [...models.values()].sort(
      (a, b) =>
        rank(a.id) - rank(b.id)
        || (rank(a.id) < families.length ?
          newerModelFirst(a.id, b.id)
        : a.id.localeCompare(b.id)),
    )
  }
  return catalog
}

function selectModel(connection: ProviderConnection, target: WarmupTarget) {
  const configured = getSystemSettings().accountWarmup.models[target.pool]
  const candidates = warmupCandidates(connection, target)
  if (configured)
    return candidates.find((model) => model.upstreamId === configured)
  // The account's model list is in upstream order, not version order, so the
  // first match could be an older generation of the family.
  for (const family of target.lowCostFamilies) {
    const model = candidates
      .filter((entry) => family.test(entry.upstreamId))
      .sort((a, b) => newerModelFirst(a.upstreamId, b.upstreamId))[0]
    if (model) return model
  }
  return undefined
}

function noModelReason(target: WarmupTarget) {
  const configured = getSystemSettings().accountWarmup.models[target.pool]
  return configured ?
      `configured warmup model ${configured} is not an enabled ${target.endpoint} model on this account`
    : `no enabled low-cost ${target.endpoint} model matched the ${target.pool} pool`
}

function scheduleAt(now: number) {
  const config = getSystemSettings().accountWarmup
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: config.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now)
  const fields = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  )
  const minute = Number(fields.hour) * 60 + Number(fields.minute)
  let since = Infinity
  let until = Infinity
  for (const time of config.times) {
    const [hour, minutes] = time.split(":").map(Number)
    const delta = minute - (hour * 60 + minutes)
    since = Math.min(since, (delta + 1440) % 1440)
    until = Math.min(until, (1440 - delta) % 1440)
  }
  // A missed daily start takes priority over reserving the next one.
  const elapsed = since * 60_000 + (now % 60_000)
  return {
    start: now - elapsed,
    hold: elapsed > 3600_000 && until * 60_000 < FIVE_HOUR_WINDOW_MS,
  }
}

function ineligibleReason(connection: ProviderConnection): string | undefined {
  if (!getSystemSettings().accountWarmup.enabled)
    return "account warmup is disabled"
  if (getMutableProviderConnection(connection.id) !== connection)
    return "connection is no longer managed here"
  if (!connection.enabled) return "connection is disabled"
  if (!isWarmableProtocol(connection.protocol))
    return `protocol ${connection.protocol} is not warmed`
  const credential = connection.credentials[0]
  if (credential === undefined) return "connection has no credential"
  if (!isCredentialAvailable(credential))
    return `credential is resting (status ${credential.status ?? "unknown"})`
  const busy = IR_WIRES.find(
    (endpoint) =>
      routeTargetLoad(`${connection.id}::${credential.id}::${endpoint}`) !== 0,
  )
  if (busy) return `connection is busy on ${busy}`
  return undefined
}

/** Test-only: the per-window report dedupe is process state, so tests must clear it. */
export function resetWarmupReportingForTest(): void {
  reportedSkips.clear()
  lastCheck = 0
}

/**
 * Report a skipped warmup once per window and remember why. `lastSkip` is
 * durable on purpose: the in-memory dedupe map dies with the process and the
 * log rotates away, so a no-op would otherwise be undiagnosable after a
 * restart.
 */
async function reportSkip(
  connection: ProviderConnection,
  slot: string | number,
  pool: WarmupPool,
  reason: string,
): Promise<void> {
  const key = `${connection.id}::${pool}`
  const report = `${slot}::${reason}`
  if (reportedSkips.get(key) === report) return
  reportedSkips.set(key, report)
  logger.info(
    `Account warmup skipped for "${connection.name}" (${pool}): ${reason}`,
  )
  const previous = connection.metadata?.accountWarmup as
    | Record<string, unknown>
    | undefined
  connection.metadata ??= {}
  connection.metadata.accountWarmup = {
    ...previous,
    lastSkip: { slot: String(slot), pool, reason, at: Date.now() },
  }
  await persistProviderConnections()
}

function pendingSkipKey(now: number): string {
  return `pending:${Math.floor(now / (30 * 60_000))}`
}

/**
 * Why a warm-up reply means the request did not go through, if it does. The
 * three senders return different reply shapes, but only these two markers say
 * the upstream refused or aborted the turn.
 */
function warmupFailure(response: unknown): string | undefined {
  if (typeof response !== "object" || response === null) return undefined
  if ("error" in response && response.error)
    return "Upstream warmup returned an error"
  if (
    "status" in response
    && ["failed", "cancelled"].includes(String(response.status))
  )
    return "Upstream warmup did not complete"
  return undefined
}

interface WarmupAttempt {
  slot: string
  attemptedAt: number
  status: string
}

async function warmConnection(
  connection: ProviderConnection,
  now: number,
  target: WarmupTarget,
): Promise<void> {
  const { pool } = target
  const pending = pendingSkipKey(now)
  const ineligible = ineligibleReason(connection)
  if (ineligible) return reportSkip(connection, pending, pool, ineligible)
  const model = selectModel(connection, target)
  if (!model)
    return reportSkip(connection, pending, pool, noModelReason(target))
  const previous = connection.metadata?.accountWarmup as
    | (Partial<WarmupAttempt> & {
        pools?: Partial<Record<WarmupPool, WarmupAttempt>>
      })
    | undefined
  const last = previous?.pools ? previous.pools[pool] : previous
  // An idle reset can slide with every poll or appear only after the send.
  // Even a timeout may have started a billed window.
  if (
    last?.attemptedAt
    && last.status !== "skipped"
    && now - last.attemptedAt < FIVE_HOUR_WINDOW_MS
  )
    return
  // Discovery and models-stale listeners can rebuild equivalent model objects.
  // Capture the wire identity so replacements pass and in-place changes do not.
  const upstreamId = model.upstreamId
  const snapshot = await refreshManagedQuota(connection, { force: true })
  if (!snapshot)
    return reportSkip(connection, pending, pool, "quota read returned nothing")
  const { details } = snapshot
  if (!details)
    return reportSkip(
      connection,
      pending,
      pool,
      "quota read returned no window details",
    )
  const checkedAt = Date.now()
  if (checkedAt - snapshot.fetchedAt > 60_000)
    return reportSkip(connection, pending, pool, "quota read is stale")
  const decision = target.checkWindow({ snapshot, details, now: checkedAt })
  if (typeof decision === "string")
    return reportSkip(connection, pending, pool, decision)
  const { slot } = decision
  if (
    slot.startsWith("window:")
    && last?.slot === slot
    && last.status !== "skipped"
  )
    return
  if (scheduleAt(checkedAt).hold) return
  const changed =
    ineligibleReason(connection)
    ?? (selectModel(connection, target)?.upstreamId === upstreamId ?
      undefined
    : "the model selection changed")
  if (changed) return reportSkip(connection, slot, pool, changed)
  const attempt = {
    slot,
    attemptedAt: Date.now(),
    model: upstreamId,
    status: "pending",
    error: undefined as string | undefined,
  }
  connection.metadata ??= {}
  connection.metadata.accountWarmup = {
    ...attempt,
    pools: { ...previous?.pools, [pool]: attempt },
  }
  // Record before sending: a timeout or restart must not replay a billed request.
  await persistProviderConnections()
  const late =
    ineligibleReason(connection)
    ?? (selectModel(connection, target)?.upstreamId === upstreamId ?
      undefined
    : "the model selection changed")
  if (late) {
    attempt.status = "skipped"
    attempt.error = `not sent: ${late}`
    logger.info(
      `Account warmup skipped for "${connection.name}" (${pool}): not sent, ${late}`,
    )
    Object.assign(connection.metadata.accountWarmup as object, attempt)
    await persistProviderConnections()
    return
  }
  const credential = connection.credentials[0]
  const release = acquireRouteTargetSlot(
    `${connection.id}::${credential.id}::${target.endpoint}`,
  )
  if (!release) return
  const signal = AbortSignal.timeout(30_000)
  try {
    const failure = warmupFailure(
      await target.send({ connection, credential, model: upstreamId, signal }),
    )
    if (failure) throw new Error(failure)
    attempt.status = "succeeded"
    logger.info(
      `Account warmup succeeded for "${connection.name}" (${upstreamId})`,
    )
  } catch (error) {
    attempt.status = "failed"
    // The upstream body is the only place the real reason lives: a generic
    // "Failed to create Codex responses" is not diagnosable on its own.
    attempt.error = sanitizeDiagnosticSnippet(
      error instanceof HTTPError ?
        `HTTP ${error.response.status} ${error.responseBody || "(unreadable)"}`
      : error instanceof Error ? error.message
      : String(error),
      300,
    )
    logger.warn(
      `Account warmup failed for "${connection.name}": ${attempt.error}`,
    )
  } finally {
    release()
    Object.assign(connection.metadata.accountWarmup as object, attempt)
    await persistProviderConnections()
  }
}

export async function runAccountWarmups(now = Date.now()): Promise<void> {
  if (!getSystemSettings().accountWarmup.enabled) return
  if (running) return
  const { start, hold } = scheduleAt(now)
  if (now - lastCheck < 5 * 60_000 && start <= lastCheck) return
  lastCheck = now
  if (hold) return
  running = true
  try {
    const managed = listAccountManagedConnections()
    const connections = managed.filter((connection) =>
      isWarmableProtocol(connection.protocol),
    )
    // Sequential sends avoid a burst of synthetic requests across all accounts.
    for (const connection of connections) {
      try {
        for (const target of warmupTargetsForProtocol(connection.protocol))
          await warmConnection(connection, now, target)
      } catch (error) {
        logger.warn(
          `Account warmup skipped for "${connection.name}": ${sanitizeDiagnosticSnippet(error instanceof Error ? error.message : String(error), 300)}`,
        )
      }
    }
  } finally {
    running = false
  }
}
