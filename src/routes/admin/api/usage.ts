import { Hono, type Context } from "hono"

import type { ProviderConnection } from "~/lib/provider-connections"
import {
  connectionPricingProvider,
  resolveConnectionModelPricing,
} from "~/lib/connection-pricing"

import { forwardError, HTTPError } from "~/lib/error"
import { createTtlCache } from "~/lib/ttl-cache"
import {
  getOwnedProviderConnection,
  isAccountManagedConnection,
  listAccountManagedConnectionsForOwner,
  listProviderConnections,
  listProviderConnectionsForOwner,
} from "~/lib/provider-connections"
import { hasEnabledCredential } from "~/lib/provider-connections/anonymous-credential"
import {
  actorOwnerUserId,
  hasAdminRole,
  isRestrictedNonAdmin,
} from "~/lib/request-auth"
import { readJsonBody } from "~/lib/request-body"
import { recordTraceError } from "~/lib/request-log"
import { state } from "~/lib/state"
import { onStateChange } from "~/lib/state-events"
import { countedInputTokens } from "~/lib/stats/cache-counting"
import {
  PROVIDER_LABELS,
  providerBucketLabel,
  providerSummaryLabel,
} from "~/lib/stats/provider-labels"
import { usageAccountIds } from "~/lib/stats/queries"
import {
  bucketRowsByInterval,
  groupRowsByProvider,
  groupRowsByViewerDate,
} from "~/lib/stats/range-query"
import { statsStore } from "~/lib/stats-store"
import {
  addDays,
  formatDateInTimeZone,
  resolveTimeZone,
  startOfDayMs,
  todayInTimeZone,
  weekdayInTimeZone,
} from "~/lib/stats/timezone"
import type { UsageRawRow } from "~/lib/stats/types"
import { listUserApiKeys } from "~/lib/users"

/**
 * Map each exposed model id to the provider of the highest-priority account
 * that serves it, mirroring the priority resolution in `cacheModels()`.
 * Used to give pricing lookups a provider hint so they hit the correct
 * models.dev bucket instead of falling back to the global (provider-agnostic)
 * lookup, which can return stale data from an unrelated provider.
 */
const MODEL_HINTS_TTL_MS = 5_000

/**
 * The pricing endpoints below each call `buildModelProviderHints()` once per
 * request, and every call walks every connection and every model. Connections
 * change rarely, so a short TTL stops one page load from rebuilding an
 * identical map three times. Callers only read the returned map.
 */
let modelHintsCache:
  | { at: number; hints: Map<string, ProviderConnection> }
  | undefined
let pricingResponseCache:
  | {
      at: number
      pricingRevision: number
      modelsRef: typeof state.models
      payload: {
        pricing: Record<string, PricingEntryResponse>
        sources: Record<
          string,
          "manual" | "models-dev" | "devin-official" | "builtin" | "unmatched"
        >
        providers: Record<string, string>
      }
    }
  | undefined

interface PricingEntryResponse {
  promptPricePer1k: number
  completionPricePer1k: number
  cacheReadPricePer1k: number
  cacheWritePricePer1k: number
  contextThresholdTokens: number | null
  extendedPromptPricePer1k: number | null
  extendedCompletionPricePer1k: number | null
  extendedCacheReadPricePer1k: number | null
  extendedCacheWritePricePer1k: number | null
}

onStateChange("models-stale", () => {
  modelHintsCache = undefined
  pricingResponseCache = undefined
  summaryCache.clear()
})

function buildModelProviderHints(): Map<string, ProviderConnection> {
  const now = Date.now()
  if (modelHintsCache && now - modelHintsCache.at < MODEL_HINTS_TTL_MS)
    return modelHintsCache.hints
  const hints = buildModelProviderHintsUncached()
  modelHintsCache = { at: now, hints }
  return hints
}

function buildModelProviderHintsUncached(): Map<string, ProviderConnection> {
  const hints = new Map<string, ProviderConnection>()
  const connections = listProviderConnections()
  const eligible = (conn: ProviderConnection) =>
    conn.enabled && hasEnabledCredential(conn)
  // Mirror the exposed catalog (buildCatalogFromConnections / routing):
  // account-managed connections in priority order own their enabled models
  // first; ids not claimed there are filled from the other exposed models. A
  // disabled connection, an all-disabled credential set, a disabled/hidden
  // model or a banned account must never define a public model's channel.
  const accountManaged = connections
    .map((conn, originalIndex) => ({ conn, originalIndex }))
    .filter(({ conn }) => isAccountManagedConnection(conn) && eligible(conn))
    .sort((left, right) => {
      if (left.conn.priority !== right.conn.priority) {
        return left.conn.priority - right.conn.priority
      }
      return left.originalIndex - right.originalIndex
    })

  for (const { conn } of accountManaged) {
    for (const model of conn.models ?? []) {
      if (model.enabled === false || model.hidden) continue
      if (!hints.has(model.publicId)) hints.set(model.publicId, conn)
    }
  }
  for (const conn of connections) {
    if (!eligible(conn)) continue
    const accountManagedConn = isAccountManagedConnection(conn)
    for (const model of conn.models ?? []) {
      if (accountManagedConn) {
        if (model.enabled === false || model.hidden) continue
      } else if (!model.enabled || model.hidden) {
        continue
      }
      for (const id of [model.publicId, ...(model.aliases ?? [])]) {
        if (!hints.has(id)) hints.set(id, conn)
      }
    }
  }
  return hints
}

export const usageApiRoutes = new Hono()

/**
 * 已删除连接的 `provider` 列兜底名：连接不在了，拿不到真实上游，只能退回
 * protocol 标签（活着的连接在调用方已经先用 connection.name 点名）。
 */
function providerLabel(providerId: string): string {
  return PROVIDER_LABELS[providerId] ?? providerId
}

type UsageMetricsBase = {
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Prompt tokens of calls whose upstream counted no cache (left out of the rate). */
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
}

type UsageMetrics = UsageMetricsBase & {
  inputTokens: number
  cacheHitRate: number | null
}

type UsageSeriesEntryBase = UsageMetricsBase & {
  date: string
  models: Record<string, UsageMetricsBase>
}

interface UsageOwnerScope {
  ownerId?: string
  isAdmin: boolean
  userId?: string
  apiKeyId?: string
  ownedAccountIds?: Array<string>
  includeLegacyNullUser?: boolean
}

function resolveUsageOwnerScope(c: Context): UsageOwnerScope {
  const ownerId = actorOwnerUserId(c)
  const isAdmin = hasAdminRole(c)
  const apiKeyId = c.req.query("apiKeyId")?.trim() || undefined
  if (!ownerId) {
    return { isAdmin, apiKeyId }
  }
  const ownedAccountIds = listProviderConnectionsForOwner(ownerId).map(
    (conn) => conn.id,
  )
  return {
    ownerId,
    isAdmin,
    userId: ownerId,
    apiKeyId,
    ownedAccountIds,
    includeLegacyNullUser: isAdmin && !apiKeyId,
  }
}

// Get usage statistics with date range
usageApiRoutes.get("/", (c) => {
  try {
    const scope = resolveUsageOwnerScope(c)
    const accountId = c.req.query("accountId")
    if (
      accountId
      && scope.ownerId
      && !getOwnedProviderConnection(accountId, scope.ownerId)
    ) {
      return c.json({ error: "Account not found." }, 404)
    }
    const requestedStartDate = c.req.query("startDate")
    const requestedEndDate = c.req.query("endDate")
    const range = c.req.query("range")
    const month = c.req.query("month")
    const tz = c.req.query("tz")

    const { startMs, endMs, timeZone, startDate, endDate } = resolveDateRange({
      range,
      month,
      startDate: requestedStartDate,
      endDate: requestedEndDate,
      tz,
    })

    const stats = statsStore.getUsageStatsByTimeRange({
      accountId,
      userId: scope.userId,
      apiKeyId: scope.apiKeyId,
      ownedAccountIds: scope.ownedAccountIds,
      includeLegacyNullUser: scope.includeLegacyNullUser,
      startMs,
      endMs,
      tz: timeZone,
    })

    return c.json({ stats, period: { startDate, endDate, timeZone } })
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})

type PricingTierSource = {
  contextTierAbove?: {
    thresholdTokens: number
    promptPricePer1k: number
    completionPricePer1k: number
    cacheReadPricePer1k: number
    cacheWritePricePer1k: number
  } | null
}

function toExtended(resolved: PricingTierSource): {
  contextThresholdTokens: number | null
  extendedPromptPricePer1k: number | null
  extendedCompletionPricePer1k: number | null
  extendedCacheReadPricePer1k: number | null
  extendedCacheWritePricePer1k: number | null
} {
  return {
    contextThresholdTokens: resolved.contextTierAbove?.thresholdTokens ?? null,
    extendedPromptPricePer1k:
      resolved.contextTierAbove?.promptPricePer1k ?? null,
    extendedCompletionPricePer1k:
      resolved.contextTierAbove?.completionPricePer1k ?? null,
    extendedCacheReadPricePer1k:
      resolved.contextTierAbove?.cacheReadPricePer1k ?? null,
    extendedCacheWritePricePer1k:
      resolved.contextTierAbove?.cacheWritePricePer1k ?? null,
  }
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null
  }
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

// Get model pricing
usageApiRoutes.get("/pricing", (c) => {
  const now = Date.now()
  const pricingRevision = statsStore.getPricingRevision()
  if (
    pricingResponseCache
    && pricingResponseCache.pricingRevision === pricingRevision
    && pricingResponseCache.modelsRef === state.models
    && now - pricingResponseCache.at < MODEL_HINTS_TTL_MS
  ) {
    return c.json(pricingResponseCache.payload)
  }

  const pricing: Record<string, PricingEntryResponse> = {}
  const sources: Record<
    string,
    "manual" | "models-dev" | "devin-official" | "builtin" | "unmatched"
  > = {}

  for (const item of statsStore.getAllModelPricing()) {
    pricing[item.model] = {
      promptPricePer1k: item.promptPricePer1k,
      completionPricePer1k: item.completionPricePer1k,
      cacheReadPricePer1k: item.cacheReadPricePer1k,
      cacheWritePricePer1k: item.cacheWritePricePer1k,
      ...toExtended(item),
    }
    sources[item.model] = "manual"
  }

  const providerHints = buildModelProviderHints()
  if (state.models?.data) {
    for (const model of state.models.data) {
      if (Object.hasOwn(pricing, model.id)) {
        continue
      }
      const connection = providerHints.get(model.id)
      const resolved =
        connection ?
          resolveConnectionModelPricing(connection, model.id)
        : statsStore.resolveModelPricing(model.id)
      if (resolved) {
        pricing[model.id] = {
          promptPricePer1k: resolved.promptPricePer1k,
          completionPricePer1k: resolved.completionPricePer1k,
          cacheReadPricePer1k: resolved.cacheReadPricePer1k,
          cacheWritePricePer1k: resolved.cacheWritePricePer1k,
          ...toExtended(resolved),
        }
        sources[model.id] = resolved.source
        continue
      }
      pricing[model.id] = {
        promptPricePer1k: 0,
        completionPricePer1k: 0,
        cacheReadPricePer1k: 0,
        cacheWritePricePer1k: 0,
        contextThresholdTokens: null,
        extendedPromptPricePer1k: null,
        extendedCompletionPricePer1k: null,
        extendedCacheReadPricePer1k: null,
        extendedCacheWritePricePer1k: null,
      }
      sources[model.id] = "unmatched"
    }
  }

  // Deduplicate pricing entries in O(N): a bare model id is redundant when a
  // provider-prefixed version exists, except when the bare id is manual and
  // no prefixed version is manual.
  const prefixedAny = new Set<string>()
  const prefixedManual = new Set<string>()
  const allIds = Object.keys(pricing)
  for (const otherId of allIds) {
    const slash = otherId.lastIndexOf("/")
    if (slash < 0) continue
    const bare = otherId.slice(slash + 1)
    prefixedAny.add(bare)
    if (sources[otherId] === "manual") {
      prefixedManual.add(bare)
    }
  }
  const toRemove = new Set<string>()
  for (const id of allIds) {
    if (id.includes("/")) continue
    if (
      sources[id] === "manual" ? prefixedManual.has(id) : prefixedAny.has(id)
    ) {
      toRemove.add(id)
    }
  }

  const filteredPricing: Record<string, PricingEntryResponse> = {}
  const filteredSources: typeof sources = {}
  const filteredProviders: Record<string, string> = {}
  for (const id of allIds) {
    if (toRemove.has(id)) continue
    filteredPricing[id] = pricing[id]
    filteredSources[id] = sources[id]
    const hint = providerHints.get(id)
    if (hint) {
      filteredProviders[id] = connectionPricingProvider(hint)
    } else if (id.includes("/")) {
      filteredProviders[id] = id.split("/")[0]
    }
  }

  const payload = {
    pricing: filteredPricing,
    sources: filteredSources,
    providers: filteredProviders,
  }
  pricingResponseCache = {
    at: now,
    pricingRevision,
    modelsRef: state.models,
    payload,
  }
  return c.json(payload)
})

// Update model pricing (admin only)
usageApiRoutes.put("/pricing/:model{.+}", async (c) => {
  if (isRestrictedNonAdmin(c)) {
    return c.json(
      { error: "Forbidden. Admin role required to update model pricing." },
      403,
    )
  }
  const model = decodeURIComponent(c.req.param("model"))
  let body: {
    promptPricePer1k?: number
    completionPricePer1k?: number
    cacheReadPricePer1k?: number
    cacheWritePricePer1k?: number
    contextThresholdTokens?: number | null
    extendedPromptPricePer1k?: number | null
    extendedCompletionPricePer1k?: number | null
    extendedCacheReadPricePer1k?: number | null
    extendedCacheWritePricePer1k?: number | null
  }

  try {
    body = await readJsonBody(c.req.raw)
  } catch {
    return c.json({ error: "Invalid JSON payload." }, 400)
  }

  const connection = buildModelProviderHints().get(model)
  const existing =
    connection ?
      resolveConnectionModelPricing(connection, model)
    : statsStore.getModelPricing(model)
  // 阈值区分“字段缺席”（沿用已有分档）与“显式清空”（null/非法值→无分档），
  // 与其他按 `?? existing` 合并的字段保持一致。
  let normalizedThreshold: number | null
  if (body.contextThresholdTokens === undefined) {
    normalizedThreshold = existing?.contextTierAbove?.thresholdTokens ?? null
  } else {
    const parsed = toNullableNumber(body.contextThresholdTokens)
    normalizedThreshold =
      parsed !== null && parsed > 0 ? Math.floor(parsed) : null
  }

  statsStore.setModelPricing(model, {
    promptPricePer1k: body.promptPricePer1k ?? existing?.promptPricePer1k ?? 0,
    completionPricePer1k:
      body.completionPricePer1k ?? existing?.completionPricePer1k ?? 0,
    cacheReadPricePer1k:
      body.cacheReadPricePer1k ?? existing?.cacheReadPricePer1k ?? 0,
    cacheWritePricePer1k:
      body.cacheWritePricePer1k ?? existing?.cacheWritePricePer1k ?? 0,
    contextThresholdTokens: normalizedThreshold,
    extendedPromptPricePer1k:
      toNullableNumber(body.extendedPromptPricePer1k)
      ?? existing?.contextTierAbove?.promptPricePer1k
      ?? null,
    extendedCompletionPricePer1k:
      toNullableNumber(body.extendedCompletionPricePer1k)
      ?? existing?.contextTierAbove?.completionPricePer1k
      ?? null,
    extendedCacheReadPricePer1k:
      toNullableNumber(body.extendedCacheReadPricePer1k)
      ?? existing?.contextTierAbove?.cacheReadPricePer1k
      ?? null,
    extendedCacheWritePricePer1k:
      toNullableNumber(body.extendedCacheWritePricePer1k)
      ?? existing?.contextTierAbove?.cacheWritePricePer1k
      ?? null,
  })

  return c.json({
    pricing: statsStore.getModelPricing(model),
  })
})

// Reset (delete) manual model pricing back to default (admin only)
usageApiRoutes.delete("/pricing/:model{.+}", (c) => {
  if (isRestrictedNonAdmin(c)) {
    return c.json(
      { error: "Forbidden. Admin role required to reset model pricing." },
      403,
    )
  }
  const model = decodeURIComponent(c.req.param("model"))
  statsStore.deleteModelPricing(model)
  const providerHints = buildModelProviderHints()
  const connection = providerHints.get(model)
  const resolved =
    connection ?
      resolveConnectionModelPricing(connection, model)
    : statsStore.resolveModelPricing(model)
  return c.json({
    ok: true,
    pricing:
      resolved ?
        {
          promptPricePer1k: resolved.promptPricePer1k,
          completionPricePer1k: resolved.completionPricePer1k,
          cacheReadPricePer1k: resolved.cacheReadPricePer1k,
          cacheWritePricePer1k: resolved.cacheWritePricePer1k,
          ...toExtended(resolved),
        }
      : {
          promptPricePer1k: 0,
          completionPricePer1k: 0,
          cacheReadPricePer1k: 0,
          cacheWritePricePer1k: 0,
          contextThresholdTokens: null,
          extendedPromptPricePer1k: null,
          extendedCompletionPricePer1k: null,
          extendedCacheReadPricePer1k: null,
          extendedCacheWritePricePer1k: null,
        },
    source: resolved?.source ?? "unmatched",
  })
})

// Resolve a date range from query params (days are viewer-timezone days).
// Supported `range` values:
//   - "today"      : today only
//   - "last1h"     : rolling 1 hour ending now (live view; ~1-minute buckets)
//   - "last6h"     : rolling 6 hours ending now (~2-minute buckets)
//   - "week"       : current ISO-style week (Monday→today)
//   - "month"      : current calendar month (1st → today)
//   - "lastMonth"  : previous calendar month (full)
//   - "last7d"     : rolling 7 days ending today
//   - "last30d"    : rolling 30 days ending today
//   - "all"        : no bounds
// `month=YYYY-MM` selects an arbitrary calendar month and overrides `range`.
// Explicit `startDate`/`endDate` always override.
// `tz` is an IANA timezone name from the browser; day boundaries are UTC
// instants ([startMs, endMs)) in that zone so stats match the viewer's days
// even when the server runs in another timezone.
function resolveDateRange(opts: {
  range?: string
  month?: string
  startDate?: string
  endDate?: string
  tz?: string
}): {
  startDate: string
  endDate: string
  startMs: number
  endMs: number
  timeZone: string
} {
  const timeZone = resolveTimeZone(opts.tz)
  if (opts.startDate && opts.endDate) {
    assertValidDate(opts.startDate, "startDate")
    assertValidDate(opts.endDate, "endDate")
    return withBounds(opts.startDate, opts.endDate, timeZone)
  }

  if (opts.month && /^\d{4}-\d{2}$/.test(opts.month)) {
    const [yearStr, monthStr] = opts.month.split("-")
    const year = Number.parseInt(yearStr, 10)
    const monthIdx = Number.parseInt(monthStr, 10)
    if (monthIdx < 1 || monthIdx > 12) {
      throw new HTTPError(
        `Invalid month "${opts.month}". Expected YYYY-MM with MM in 01-12.`,
        new Response(null, { status: 400 }),
      )
    }
    const start = `${yearStr}-${monthStr}-01`
    const nextMonth =
      monthIdx === 12 ?
        `${year + 1}-01-01`
      : `${yearStr}-${String(monthIdx + 1).padStart(2, "0")}-01`
    return withBounds(start, addDays(nextMonth, -1), timeZone)
  }

  const today = todayInTimeZone(timeZone)
  const range = opts.range ?? "today"

  switch (range) {
    case "today": {
      return withBounds(today, today, timeZone)
    }
    case "last1h":
    case "last6h": {
      // Rolling window ending "now" so the right edge tracks live traffic.
      // Buckets align to absolute boundaries (alignMs defaults to 0), so the
      // x-axis does not jitter as the window slides.
      const hours = range === "last1h" ? 1 : 6
      const endMs = Date.now()
      const startMs = endMs - hours * 3_600_000
      return {
        startDate: formatDateInTimeZone(startMs, timeZone),
        endDate: formatDateInTimeZone(endMs, timeZone),
        startMs,
        endMs,
        timeZone,
      }
    }
    case "week": {
      const weekday = weekdayInTimeZone(today) // 0=Sun..6=Sat
      const offsetToMonday = (weekday + 6) % 7
      return withBounds(addDays(today, -offsetToMonday), today, timeZone)
    }
    case "month": {
      return withBounds(`${today.slice(0, 7)}-01`, today, timeZone)
    }
    case "lastMonth": {
      const year = Number.parseInt(today.slice(0, 4), 10)
      const monthIdx = Number.parseInt(today.slice(5, 7), 10)
      const prevStart =
        monthIdx === 1 ?
          `${year - 1}-12-01`
        : `${year}-${String(monthIdx - 1).padStart(2, "0")}-01`
      return withBounds(
        prevStart,
        addDays(`${today.slice(0, 7)}-01`, -1),
        timeZone,
      )
    }
    case "last7d": {
      return withBounds(addDays(today, -6), today, timeZone)
    }
    case "last30d": {
      return withBounds(addDays(today, -29), today, timeZone)
    }
    case "all": {
      return {
        startDate: "1970-01-01",
        endDate: today,
        startMs: 0,
        endMs: startOfDayMs(addDays(today, 1), timeZone),
        timeZone,
      }
    }
    default: {
      const start = opts.startDate ?? today
      assertValidDate(start, "startDate")
      return withBounds(start, today, timeZone)
    }
  }
}

/** Reject malformed YYYY-MM-DD input before it becomes a NaN bound. */
function assertValidDate(value: string, name: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HTTPError(
      `Invalid ${name} "${value}". Expected YYYY-MM-DD.`,
      new Response(null, { status: 400 }),
    )
  }
  const [yearStr, monthStr, dayStr] = value.split("-")
  const year = Number.parseInt(yearStr, 10)
  const month = Number.parseInt(monthStr, 10)
  const day = Number.parseInt(dayStr, 10)
  const roundTrips =
    month >= 1
    && month <= 12
    && day >= 1
    && day <= 31
    && new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day
  if (!roundTrips) {
    throw new HTTPError(
      `Invalid ${name} "${value}". Expected a real calendar date.`,
      new Response(null, { status: 400 }),
    )
  }
}

function withBounds(
  startDate: string,
  endDate: string,
  timeZone: string,
): {
  startDate: string
  endDate: string
  startMs: number
  endMs: number
  timeZone: string
} {
  return {
    startDate,
    endDate,
    startMs: startOfDayMs(startDate, timeZone),
    endMs: startOfDayMs(addDays(endDate, 1), timeZone),
    timeZone,
  }
}

function createUsageMetrics(): UsageMetricsBase {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheUnknownPromptTokens: 0,
    totalTokens: 0,
    cost: 0,
  }
}

function enrichUsageMetrics(metrics: UsageMetricsBase): UsageMetrics {
  const inputTokens = metrics.promptTokens + metrics.cacheReadTokens
  // Calls whose upstream counted no cache stay in the token totals but not
  // in the hit rate; otherwise they read as a 0% miss.
  const counted = countedInputTokens(metrics)
  const cacheHitRate = counted > 0 ? metrics.cacheReadTokens / counted : null

  return {
    ...metrics,
    inputTokens,
    cacheHitRate,
  }
}

function enrichMetricsMap(
  metricsMap: Record<string, UsageMetricsBase>,
): Record<string, UsageMetrics> {
  const enriched: Record<string, UsageMetrics> = {}
  for (const [key, metrics] of Object.entries(metricsMap)) {
    enriched[key] = enrichUsageMetrics(metrics)
  }
  return enriched
}

function mergeUsageMetrics(
  target: UsageMetricsBase,
  source: UsageMetricsBase,
): void {
  target.requests += source.requests
  target.promptTokens += source.promptTokens
  target.completionTokens += source.completionTokens
  target.cacheReadTokens += source.cacheReadTokens
  target.cacheWriteTokens += source.cacheWriteTokens
  target.cacheUnknownPromptTokens += source.cacheUnknownPromptTokens
  target.totalTokens += source.totalTokens
  target.cost += source.cost
}

function createUsageSeriesEntry(date: string): UsageSeriesEntryBase {
  return {
    date,
    ...createUsageMetrics(),
    models: {},
  }
}

function getOrCreateSeriesEntry(
  timeSeriesMap: Record<string, UsageSeriesEntryBase>,
  date: string,
): UsageSeriesEntryBase {
  if (date in timeSeriesMap) {
    return timeSeriesMap[date]
  }

  return createUsageSeriesEntry(date)
}

function getOrCreateMetrics(
  metricsMap: Record<string, UsageMetricsBase>,
  key: string,
): UsageMetricsBase {
  if (key in metricsMap) {
    return metricsMap[key]
  }

  return createUsageMetrics()
}

function aggregateModelUsage(
  target: Record<string, UsageMetricsBase>,
  source: Record<string, UsageMetricsBase>,
): void {
  for (const [model, usage] of Object.entries(source)) {
    const summary = getOrCreateMetrics(target, model)
    mergeUsageMetrics(summary, usage)
    target[model] = summary
  }
}

// Helper: Aggregate usage statistics
function aggregateStats(allStats: ReturnType<typeof statsStore.getUsageStats>) {
  const totals = createUsageMetrics()
  const timeSeriesMap: Record<string, UsageSeriesEntryBase> = {}
  const byModel: Record<string, UsageMetricsBase> = {}

  for (const stat of allStats) {
    mergeUsageMetrics(totals, stat)

    const timeSeriesEntry = getOrCreateSeriesEntry(timeSeriesMap, stat.date)
    timeSeriesMap[stat.date] = timeSeriesEntry
    mergeUsageMetrics(timeSeriesEntry, stat)
    aggregateModelUsage(timeSeriesEntry.models, stat.models)
    aggregateModelUsage(byModel, stat.models)
  }

  const timeSeries = Object.values(timeSeriesMap)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((entry) => ({
      ...enrichUsageMetrics(entry),
      models: enrichMetricsMap(entry.models),
    }))

  return {
    totals: enrichUsageMetrics(totals),
    timeSeries,
    byModel: enrichMetricsMap(byModel),
  }
}

function addRawRowToMetrics(target: UsageMetricsBase, row: UsageRawRow): void {
  target.requests += row.request_count ?? 1
  target.promptTokens += row.prompt_tokens
  target.completionTokens += row.completion_tokens
  target.cacheReadTokens += row.cache_read_tokens
  target.cacheWriteTokens += row.cache_write_tokens
  if (row.cache_unknown === 1) {
    target.cacheUnknownPromptTokens += row.prompt_tokens
  }
  target.totalTokens += row.total_tokens
  target.cost += row.cost
}

function addRawRowToBucket(
  bucket: {
    totals: UsageMetricsBase
    models: Record<string, UsageMetricsBase>
  },
  row: UsageRawRow,
): void {
  addRawRowToMetrics(bucket.totals, row)
  const modelKey = row.model || "unknown"
  const modelSummary = getOrCreateMetrics(bucket.models, modelKey)
  addRawRowToMetrics(modelSummary, row)
  bucket.models[modelKey] = modelSummary
}

// Helper: Aggregate by account in memory from one shared row scan.
function aggregateByAccountFromRows(
  rows: Array<UsageRawRow>,
  managedConnections: Array<ProviderConnection>,
) {
  const buckets = new Map<
    string,
    {
      label: string
      totals: UsageMetricsBase
      models: Record<string, UsageMetricsBase>
    }
  >()
  const accountIdToConns = new Map<string, Array<string>>()

  for (const conn of managedConnections) {
    buckets.set(conn.id, {
      label: conn.name,
      totals: createUsageMetrics(),
      models: {},
    })
    for (const id of usageAccountIds(conn.id)) {
      const list = accountIdToConns.get(id)
      if (list) list.push(conn.id)
      else accountIdToConns.set(id, [conn.id])
    }
  }

  for (const row of rows) {
    const connIds = accountIdToConns.get(row.account_id)
    if (!connIds) continue
    for (const connId of connIds) {
      const bucket = buckets.get(connId)
      if (bucket) addRawRowToBucket(bucket, row)
    }
  }

  const byAccount: Record<
    string,
    UsageMetrics & {
      label: string
      models: Record<string, UsageMetrics>
    }
  > = {}
  for (const [id, bucket] of buckets) {
    byAccount[id] = {
      label: bucket.label,
      ...enrichUsageMetrics(bucket.totals),
      models: enrichMetricsMap(bucket.models),
    }
  }
  return byAccount
}

function aggregateByUserFromRows(
  rows: Array<UsageRawRow>,
  scope: UsageOwnerScope,
  targetUsers: typeof state.users,
) {
  const buckets = new Map<
    string,
    {
      username: string
      totals: UsageMetricsBase
      models: Record<string, UsageMetricsBase>
    }
  >()
  for (const user of targetUsers) {
    buckets.set(user.id, {
      username: user.username,
      totals: createUsageMetrics(),
      models: {},
    })
  }

  const singleOwnerBucket =
    scope.ownerId ? buckets.get(scope.ownerId) : undefined
  for (const row of rows) {
    if (scope.ownerId) {
      if (singleOwnerBucket) addRawRowToBucket(singleOwnerBucket, row)
    } else if (row.user_id) {
      const bucket = buckets.get(row.user_id)
      if (bucket) addRawRowToBucket(bucket, row)
    }
  }

  const byUser: Record<
    string,
    UsageMetrics & {
      username: string
      models: Record<string, UsageMetrics>
    }
  > = {}
  for (const [id, bucket] of buckets) {
    byUser[id] = {
      username: bucket.username,
      ...enrichUsageMetrics(bucket.totals),
      models: enrichMetricsMap(bucket.models),
    }
  }
  return byUser
}

function aggregateByApiKeyFromRows(
  rows: Array<UsageRawRow>,
  scope: UsageOwnerScope,
  apiKeys: ReturnType<typeof listUserApiKeys>,
) {
  const byApiKey: Record<
    string,
    UsageMetrics & {
      name: string
      keyPrefix: string
      enabled: boolean
      models: Record<string, UsageMetrics>
    }
  > = {}
  if (!scope.ownerId) return byApiKey

  const buckets = new Map<
    string,
    {
      name: string
      keyPrefix: string
      enabled: boolean
      totals: UsageMetricsBase
      models: Record<string, UsageMetricsBase>
    }
  >()
  for (const key of apiKeys) {
    if (scope.apiKeyId && key.id !== scope.apiKeyId) continue
    buckets.set(key.id, {
      name: key.name,
      keyPrefix: key.keyPrefix,
      enabled: key.enabled,
      totals: createUsageMetrics(),
      models: {},
    })
  }

  for (const row of rows) {
    if (row.user_id !== scope.ownerId || !row.api_key_id) continue
    const bucket = buckets.get(row.api_key_id)
    if (bucket) addRawRowToBucket(bucket, row)
  }

  for (const [id, bucket] of buckets) {
    byApiKey[id] = {
      name: bucket.name,
      keyPrefix: bucket.keyPrefix,
      enabled: bucket.enabled,
      ...enrichUsageMetrics(bucket.totals),
      models: enrichMetricsMap(bucket.models),
    }
  }
  return byApiKey
}

// Helper: Aggregate by provider (account -> model nested under each provider)
// from one shared row scan.
function aggregateByProviderFromRows(
  rows: Array<UsageRawRow>,
  scope: UsageOwnerScope,
) {
  const raw = groupRowsByProvider(rows)
  const result: Record<
    string,
    UsageMetrics & {
      label: string
      accounts: Record<
        string,
        UsageMetrics & {
          label: string
          deleted?: boolean
          models: Record<string, UsageMetrics>
        }
      >
    }
  > = {}

  for (const [providerId, provider] of Object.entries(raw)) {
    const accounts: Record<
      string,
      UsageMetrics & {
        label: string
        deleted?: boolean
        models: Record<string, UsageMetrics>
      }
    > = {}
    for (const [accountId, account] of Object.entries(provider.accounts)) {
      const liveConnection = getOwnedProviderConnection(
        accountId,
        scope.ownerId,
      )
      accounts[accountId] = {
        label: liveConnection?.name ?? accountId,
        ...(liveConnection ? {} : { deleted: true }),
        ...enrichUsageMetrics({
          requests: account.requests,
          promptTokens: account.promptTokens,
          completionTokens: account.completionTokens,
          cacheReadTokens: account.cacheReadTokens,
          cacheWriteTokens: account.cacheWriteTokens,
          cacheUnknownPromptTokens: account.cacheUnknownPromptTokens,
          totalTokens: account.totalTokens,
          cost: account.cost,
        }),
        models: enrichMetricsMap(account.models),
      }
    }

    result[providerId] = {
      label: providerSummaryLabel(providerId, Object.keys(accounts)),
      ...enrichUsageMetrics({
        requests: provider.requests,
        promptTokens: provider.promptTokens,
        completionTokens: provider.completionTokens,
        cacheReadTokens: provider.cacheReadTokens,
        cacheWriteTokens: provider.cacheWriteTokens,
        cacheUnknownPromptTokens: provider.cacheUnknownPromptTokens,
        totalTokens: provider.totalTokens,
        cost: provider.cost,
      }),
      accounts,
    }
  }

  return result
}

function enrichIntervalSeries(
  series: ReturnType<typeof statsStore.getUsageStatsByInterval> | null,
) {
  if (!series) {
    return null
  }

  return series.map((slot) => ({
    slotTs: slot.slotTs,
    ...enrichUsageMetrics(slot),
    models: enrichMetricsMap(slot.models),
  }))
}

interface SummaryPayload {
  totals: UsageMetrics
  byAccount: ReturnType<typeof aggregateByAccountFromRows>
  byProvider: ReturnType<typeof aggregateByProviderFromRows>
  byUser: ReturnType<typeof aggregateByUserFromRows>
  byApiKey: ReturnType<typeof aggregateByApiKeyFromRows>
  byModel: Record<string, UsageMetrics>
  timeSeries: ReturnType<typeof aggregateStats>["timeSeries"]
  intervalSeries: ReturnType<typeof enrichIntervalSeries>
  period: { startDate: string; endDate: string; timeZone: string }
}

// ── /summary 短缓存 ─────────────────────────────────────────────
const summaryCache = createTtlCache<SummaryPayload>({
  ttlMs: 3_000,
  maxEntries: 64,
  revision: () => statsStore.getUsageRevision(),
})

function buildSummaryPayload(params: {
  scope: UsageOwnerScope
  startDate: string
  endDate: string
  startMs: number
  endMs: number
  timeZone: string
}): SummaryPayload {
  const { scope, startDate, endDate, startMs, endMs, timeZone } = params
  const managedConnections = listAccountManagedConnectionsForOwner(
    scope.ownerId,
  )
  const targetUsers =
    scope.ownerId ?
      state.users.filter((u) => u.id === scope.ownerId)
    : state.users
  const apiKeys = scope.ownerId ? listUserApiKeys(scope.ownerId) : []

  const connSig = managedConnections
    .map(
      (conn) =>
        `${conn.id}:${conn.name}:${conn.credentials.map((cred) => cred.id).join(",")}`,
    )
    .join("|")
  const userSig = targetUsers.map((u) => `${u.id}:${u.username}`).join("|")
  const keySig = apiKeys
    .map((k) => `${k.id}:${k.name}:${k.keyPrefix}:${k.enabled ? 1 : 0}`)
    .join("|")
  const cacheKey = `${scope.ownerId ?? "*"}:${scope.isAdmin ? 1 : 0}:${scope.apiKeyId ?? ""}:${startMs}:${endMs}:${timeZone}:${startDate === endDate ? 1 : 0}:${connSig}:${userSig}:${keySig}`

  return summaryCache.get(cacheKey, () => {
    // One lightweight SQLite scan (no performance_json) feeds every breakdown.
    const rows = statsStore.getUsageRawRowsInRange({
      userId: scope.userId,
      apiKeyId: scope.apiKeyId,
      ownedAccountIds: scope.ownedAccountIds,
      includeLegacyNullUser: scope.includeLegacyNullUser,
      startMs,
      endMs,
      includePerformance: false,
    })

    const allStats = groupRowsByViewerDate(rows, timeZone)
    const { totals, timeSeries, byModel } = aggregateStats(allStats)
    const byAccount = aggregateByAccountFromRows(rows, managedConnections)
    const byUser = aggregateByUserFromRows(rows, scope, targetUsers)
    const byApiKey = aggregateByApiKeyFromRows(rows, scope, apiKeys)
    const byProvider = aggregateByProviderFromRows(rows, scope)

    // Only show 15-minute interval breakdown when the range is a single day
    const intervalSeries = enrichIntervalSeries(
      startDate === endDate ?
        bucketRowsByInterval({
          rows,
          intervalMs: 15 * 60 * 1000,
          alignMs: startMs,
        })
      : null,
    )

    return {
      totals,
      byAccount,
      byProvider,
      byUser,
      byApiKey,
      byModel,
      timeSeries,
      intervalSeries,
      period: { startDate, endDate, timeZone },
    }
  })
}

// Get summary statistics
usageApiRoutes.get("/summary", (c) => {
  try {
    const scope = resolveUsageOwnerScope(c)
    const range = c.req.query("range") || "today"
    const month = c.req.query("month")
    const requestedStartDate = c.req.query("startDate")
    const requestedEndDate = c.req.query("endDate")
    const tz = c.req.query("tz")
    const resolved = resolveDateRange({
      range,
      month,
      startDate: requestedStartDate,
      endDate: requestedEndDate,
      tz,
    })

    return c.json(
      buildSummaryPayload({
        scope,
        ...resolved,
      }),
    )
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})

// ── /performance 短缓存 ─────────────────────────────────────────
const perfCache = createTtlCache<
  ReturnType<typeof statsStore.getPerformanceInRange>
>({
  ttlMs: 2_000,
  maxEntries: 64,
  revision: () => statsStore.getUsageRevision(),
})

function getPerfBundle(startMs: number, endMs: number, scope: UsageOwnerScope) {
  const key = `${scope.ownerId ?? "*"}:${scope.apiKeyId ?? ""}:${startMs}:${endMs}`
  return perfCache.get(key, () =>
    statsStore.getPerformanceInRange({
      userId: scope.userId,
      apiKeyId: scope.apiKeyId,
      ownedAccountIds: scope.ownedAccountIds,
      includeLegacyNullUser: scope.includeLegacyNullUser,
      startMs,
      endMs,
    }),
  )
}

// Get per-model performance metrics (TTFT, TPS)
usageApiRoutes.get("/performance", async (c) => {
  try {
    const scope = resolveUsageOwnerScope(c)
    const range = c.req.query("range") || "today"
    const month = c.req.query("month")
    const requestedStartDate = c.req.query("startDate")
    const requestedEndDate = c.req.query("endDate")
    const tz = c.req.query("tz")
    const { startDate, endDate, startMs, endMs, timeZone } = resolveDateRange({
      range,
      month,
      startDate: requestedStartDate,
      endDate: requestedEndDate,
      tz,
    })

    // Share raw samples across the global summary and grouped views.
    const { summary, performance, details, byProvider } = await getPerfBundle(
      startMs,
      endMs,
      scope,
    )

    return c.json({
      summary,
      performance,
      details: details.map((row) => ({
        ...row,
        connectionName:
          getOwnedProviderConnection(
            row.connectionId,
            scope.ownerId,
          )?.name.trim() || providerLabel(row.provider),
      })),
      byProvider: byProvider.map((row) => ({
        ...row,
        providerLabel: providerBucketLabel(row.provider, row.providerId),
      })),
      period: { startDate, endDate, timeZone },
    })
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})

// ── /performance/trend 短缓存 ───────────────────────────────────
const trendCache = createTtlCache<
  ReturnType<typeof statsStore.getPerformanceTrendInRange>
>({
  ttlMs: 2_000,
  maxEntries: 64,
  revision: () => statsStore.getUsageRevision(),
})

function getPerfTrendBundle(options: {
  ownerId?: string
  userId?: string
  apiKeyId?: string
  ownedAccountIds?: Array<string>
  includeLegacyNullUser?: boolean
  startMs: number
  endMs: number
  intervalMinutes?: number
  model?: string
  provider?: string
}) {
  const key = `${options.ownerId ?? "*"}:${options.apiKeyId ?? ""}:${options.model ?? ""}:${options.provider ?? ""}:${options.startMs}:${options.endMs}:${options.intervalMinutes ?? 0}`
  return trendCache.get(key, () =>
    statsStore.getPerformanceTrendInRange(options),
  )
}

// Get performance trend time-series for a model or provider (TTFT, TPS)
usageApiRoutes.get("/performance/trend", async (c) => {
  try {
    const scope = resolveUsageOwnerScope(c)
    const model = c.req.query("model")
    const provider = c.req.query("provider")
    const range = c.req.query("range") || "today"
    const month = c.req.query("month")
    const requestedStartDate = c.req.query("startDate")
    const requestedEndDate = c.req.query("endDate")
    const tz = c.req.query("tz")
    const intervalParam = c.req.query("intervalMinutes")
    const intervalMinutes =
      intervalParam ? Number.parseInt(intervalParam, 10) : undefined

    const { startDate, endDate, startMs, endMs, timeZone } = resolveDateRange({
      range,
      month,
      startDate: requestedStartDate,
      endDate: requestedEndDate,
      tz,
    })

    const trend = getPerfTrendBundle({
      ownerId: scope.ownerId,
      userId: scope.userId,
      apiKeyId: scope.apiKeyId,
      ownedAccountIds: scope.ownedAccountIds,
      includeLegacyNullUser: scope.includeLegacyNullUser,
      startMs,
      endMs,
      intervalMinutes,
      model: model || undefined,
      provider: provider || undefined,
    })

    return c.json({
      ...trend,
      revision: statsStore.getUsageRevision(),
      period: { startDate, endDate, timeZone },
    })
  } catch (error) {
    recordTraceError(c, error)
    return forwardError(c, error)
  }
})
