import { Hono } from "hono"

import { logStore } from "~/lib/log-store"
import { getRemainingCooldownSeconds } from "~/lib/rate-limit"
import {
  getConnectionAuthError,
  getConnectionAuthStatus,
  getConnectionCooldownUntil,
  getConnectionLastRateLimitReason,
  getConnectionProvider,
  getConnectionQuotaInfo,
  getConnectionRoutability,
  isAccountManagedConnection,
  isConnectionAvailable,
  listAccountManagedConnectionsForOwner,
  listProviderConnectionsForOwner,
  refreshConnectionAvailability,
} from "~/lib/provider-connections"
import { actorOwnerUserId, hasAdminRole } from "~/lib/request-auth"
import { state } from "~/lib/state"
import { statsStore } from "~/lib/stats-store"
import { countedInputTokens } from "~/lib/stats/cache-counting"
import {
  addDays,
  resolveTimeZone,
  startOfDayMs,
  todayInTimeZone,
} from "~/lib/stats/timezone"
import { recentTraces } from "~/lib/trace-bus"
import { listUserApiKeys } from "~/lib/users"

export const dashboardApiRoutes = new Hono()

interface AggregatedQuota {
  allAccountsUnlimited: boolean
  totalChatRemaining: number
  totalChatTotal: number
  totalPremiumRemaining: number
  totalPremiumTotal: number
}

// Aggregate quota info across enabled accounts owned by caller
function aggregateQuotaInfo(ownerUserId?: string): AggregatedQuota {
  const result: AggregatedQuota = {
    allAccountsUnlimited: true,
    totalChatRemaining: 0,
    totalChatTotal: 0,
    totalPremiumRemaining: 0,
    totalPremiumTotal: 0,
  }

  for (const conn of listAccountManagedConnectionsForOwner(ownerUserId)) {
    if (!conn.enabled) continue
    const qi = getConnectionQuotaInfo(conn)
    if (!qi) continue

    if (!qi.unlimited) {
      result.allAccountsUnlimited = false
    }
    if (
      typeof qi.chatRemaining === "number"
      && typeof qi.chatTotal === "number"
    ) {
      result.totalChatRemaining += qi.chatRemaining
      result.totalChatTotal += qi.chatTotal
    }
    if (
      typeof qi.premiumInteractionsRemaining === "number"
      && typeof qi.premiumInteractionsTotal === "number"
    ) {
      result.totalPremiumRemaining += qi.premiumInteractionsRemaining
      result.totalPremiumTotal += qi.premiumInteractionsTotal
    }
  }

  return result
}

// Get active account quota info (legacy Copilot compat)
function getActiveQuotaInfo(ownerUserId?: string) {
  const enabled = listAccountManagedConnectionsForOwner(ownerUserId)
    .filter((c) => c.enabled)
    .sort((a, b) => a.priority - b.priority)
  return enabled[0] ? getConnectionQuotaInfo(enabled[0]) : undefined
}

function buildActiveAccountQuota(
  activeQuotaInfo: ReturnType<typeof getActiveQuotaInfo>,
) {
  return {
    unlimited: activeQuotaInfo?.unlimited ?? false,
    premiumRemaining: activeQuotaInfo?.premiumInteractionsRemaining ?? null,
    premiumTotal: activeQuotaInfo?.premiumInteractionsTotal ?? null,
    chatRemaining: activeQuotaInfo?.chatRemaining ?? null,
    chatTotal: activeQuotaInfo?.chatTotal ?? null,
    completionsRemaining: activeQuotaInfo?.completionsRemaining ?? null,
    completionsTotal: activeQuotaInfo?.completionsTotal ?? null,
  } as const
}

function buildTotalQuota(aggregated: AggregatedQuota) {
  return {
    unlimited: aggregated.allAccountsUnlimited,
    premiumRemaining: aggregated.totalPremiumRemaining || null,
    premiumTotal: aggregated.totalPremiumTotal || null,
    chatRemaining: aggregated.totalChatRemaining || null,
    chatTotal: aggregated.totalChatTotal || null,
  } as const
}

interface DashboardAlert {
  id: string
  type: "cooldown" | "auth_error" | "exhausted"
  level: "error" | "warning" | "info"
  actionable: boolean
  connectionId: string
  connectionName: string
  provider: string
  isAccountManaged: boolean
  targetView: "accounts" | "connections" | "quotas"
  /** English fallback text for API consumers that do not speak the UI's i18n. */
  title: string
  message: string
  /**
   * The admin UI renders the alert in the reader's language from these keys;
   * `title`/`message` stay as English fallbacks so the JSON stays usable.
   */
  titleKey: string
  messageKey: string
  messageParams?: Record<string, string | number>
  cooldownRemainingMs?: number
}

interface DashboardFleetItem {
  id: string
  name: string
  provider: string
  protocol: string
  enabled: boolean
  status: "healthy" | "cooldown" | "error" | "exhausted" | "disabled"
  statusMessage?: string
  statusKey?: string
  statusParams?: Record<string, string | number>
  cooldownRemainingMs?: number
  modelsCount: number
  todayRequests: number
  quotaInfo?: {
    unlimited?: boolean
    chatRemaining?: number | null
    chatTotal?: number | null
    premiumRemaining?: number | null
    premiumTotal?: number | null
  } | null
}

function collectFleetAndAlerts(
  now: number,
  requestCounts: Map<string, { requests: number; errors: number }>,
  ownerUserId?: string,
) {
  const connections = listProviderConnectionsForOwner(ownerUserId)
  const alerts: Array<DashboardAlert> = []
  const fleetItems: Array<DashboardFleetItem> = []

  let healthyCount = 0
  let cooldownCount = 0
  let errorCount = 0
  let disabledCount = 0

  for (const conn of connections) {
    // Expired quota waits self-heal here too. Reading the raw exhaustedAt
    // mirror made a recovered account look spent until the next quota poll.
    refreshConnectionAvailability(conn, now)
    const cred = conn.credentials?.[0]
    // CodeBuddy's credit-reprobe timestamp is not an account-wide rate limit:
    // zero-credit models can still run. Only the pacing limiter blocks them.
    const creditExhausted =
      conn.protocol === "codebuddy-native" && cred?.status === "quota_exhausted"
    const cooldownUntil =
      creditExhausted ?
        now + getRemainingCooldownSeconds(conn.id) * 1000
      : getConnectionCooldownUntil(conn)
    const authStatus = getConnectionAuthStatus(conn)
    const authError = getConnectionAuthError(conn)
    // The same state machine admission uses; a historical exhaustedAt alone no
    // longer marks a currently usable account as quota exhausted.
    const quotaExhausted =
      creditExhausted
      || getConnectionRoutability(conn).reason === "quota_exhausted"
    const reason =
      cred?.lastError
      ?? cred?.lastRateLimitReason
      ?? getConnectionLastRateLimitReason(conn)
    const provider = (getConnectionProvider(conn) ?? conn.protocol) as string
    const quotaInfo = getConnectionQuotaInfo(conn)
    const accountStats = requestCounts.get(conn.id)
    const isAccountManaged = isAccountManagedConnection(conn)

    let status: DashboardFleetItem["status"] = "healthy"
    let statusMessage: string | undefined
    let statusKey: string | undefined
    let statusParams: Record<string, string | number> | undefined
    let cooldownRemainingMs: number | undefined

    if (!conn.enabled) {
      status = "disabled"
      disabledCount += 1
    } else if (cooldownUntil && cooldownUntil > now) {
      status = "cooldown"
      cooldownRemainingMs = cooldownUntil - now
      const seconds = Math.max(1, Math.ceil(cooldownRemainingMs / 1000))
      statusMessage =
        reason ?
          `${reason} (cooldown ${seconds}s left)`
        : `Rate limited, cooling down (${seconds}s left)`
      statusKey =
        reason ? "dashboard.fleet.cooldownReason" : "dashboard.fleet.cooldown"
      statusParams = { seconds, reason: reason ?? "" }
      cooldownCount += 1
      alerts.push({
        id: `cooldown-${conn.id}`,
        type: "cooldown",
        level: "warning",
        actionable: false,
        connectionId: conn.id,
        connectionName: conn.name,
        provider,
        isAccountManaged,
        targetView: isAccountManaged ? "accounts" : "connections",
        title: `${conn.name} is cooling down`,
        titleKey: "dashboard.alert.cooldownTitle",
        message: statusMessage,
        messageKey:
          reason ?
            "dashboard.alert.cooldownReason"
          : "dashboard.alert.cooldown",
        messageParams: { name: conn.name, seconds, reason: reason ?? "" },
        cooldownRemainingMs,
      })
    } else if (
      authError
      || authStatus === "failed"
      || cred?.status === "auth_error"
    ) {
      status = "error"
      statusMessage = authError || "Authentication failed (401/403)"
      statusKey = "dashboard.fleet.authFailed"
      statusParams = { detail: authError || "401/403" }
      errorCount += 1
      alerts.push({
        id: `auth-${conn.id}`,
        type: "auth_error",
        level: "error",
        actionable: true,
        connectionId: conn.id,
        connectionName: conn.name,
        provider,
        isAccountManaged,
        targetView: isAccountManaged ? "accounts" : "connections",
        title: `${conn.name} authentication failed`,
        titleKey: "dashboard.alert.authTitle",
        message: statusMessage,
        messageKey: "dashboard.alert.authDetail",
        messageParams: {
          name: conn.name,
          detail: authError || "401/403",
        },
      })
    } else if (quotaExhausted) {
      status = "exhausted"
      statusMessage =
        creditExhausted ?
          "Credits exhausted; free models are unaffected"
        : "Quota exhausted"
      statusKey =
        creditExhausted ?
          "dashboard.fleet.creditExhausted"
        : "dashboard.fleet.quotaExhausted"
      errorCount += 1
      alerts.push({
        id: `exhausted-${conn.id}`,
        type: "exhausted",
        level: "info",
        actionable: false,
        connectionId: conn.id,
        connectionName: conn.name,
        provider,
        isAccountManaged,
        targetView: "quotas",
        title: `${conn.name} quota exhausted`,
        titleKey: "dashboard.alert.exhaustedTitle",
        message: statusMessage,
        messageKey:
          creditExhausted ?
            "dashboard.alert.exhaustedCredit"
          : "dashboard.alert.exhaustedMessage",
        messageParams: { name: conn.name },
      })
    } else {
      healthyCount += 1
    }

    fleetItems.push({
      id: conn.id,
      name: conn.name,
      provider,
      protocol: conn.protocol,
      enabled: conn.enabled,
      status,
      statusMessage,
      statusKey,
      statusParams,
      cooldownRemainingMs,
      modelsCount: conn.models?.length ?? 0,
      todayRequests: accountStats?.requests ?? 0,
      quotaInfo:
        quotaInfo ?
          {
            unlimited: quotaInfo.unlimited,
            chatRemaining: quotaInfo.chatRemaining,
            chatTotal: quotaInfo.chatTotal,
            premiumRemaining: quotaInfo.premiumInteractionsRemaining,
            premiumTotal: quotaInfo.premiumInteractionsTotal,
          }
        : null,
    })
  }

  // 真正需要处理的异常排在最前，状态提醒排在后
  alerts.sort((a, b) => {
    if (a.actionable !== b.actionable) {
      return a.actionable ? -1 : 1
    }
    return 0
  })

  return {
    alerts,
    fleet: {
      total: connections.length,
      healthy: healthyCount,
      cooldown: cooldownCount,
      error: errorCount,
      disabled: disabledCount,
      items: fleetItems,
    },
  }
}

dashboardApiRoutes.get("/", (c) => {
  const now = Date.now()
  const tz = resolveTimeZone(c.req.query("tz"))
  const todayStr = todayInTimeZone(tz)
  const startOfDay = startOfDayMs(todayStr, tz)
  const endOfDay = startOfDayMs(addDays(todayStr, 1), tz)

  const ownerId = actorOwnerUserId(c)
  const isAdmin = hasAdminRole(c)
  const ownedAllConnections = listProviderConnectionsForOwner(ownerId)
  const ownedAccountIds = ownedAllConnections.map((conn) => conn.id)
  const usageOwnerFilter =
    ownerId ?
      {
        userId: ownerId,
        ownedAccountIds,
        includeLegacyNullUser: isAdmin,
      }
    : {}

  // 1. 基础汇总数据（按当前登录用户的号池严格隔离）
  const aggregated = aggregateQuotaInfo(ownerId)
  const activeQuotaInfo = getActiveQuotaInfo(ownerId)
  const activeUsers =
    isAdmin ? state.users.filter((u) => u.enabled).length
    : ownerId ? listUserApiKeys(ownerId).filter((k) => k.enabled).length
    : 0
  const totalUsers =
    isAdmin ? state.users.length
    : ownerId ? listUserApiKeys(ownerId).length
    : 0
  const rawTodayTotals = statsStore.getRequestCountsInRange(
    startOfDay,
    endOfDay,
  )
  const ownedIdSet = ownerId ? new Set(ownedAccountIds) : undefined
  const scopedByAccount = new Map<
    string,
    { requests: number; errors: number }
  >()
  let scopedRequests = 0
  let scopedErrors = 0
  for (const [accId, counts] of rawTodayTotals.byAccount) {
    if (ownedIdSet && !ownedIdSet.has(accId)) continue
    scopedByAccount.set(accId, counts)
    scopedRequests += counts.requests
    scopedErrors += counts.errors
  }
  const todayTotals = {
    requests: ownedIdSet ? scopedRequests : rawTodayTotals.requests,
    errors: ownedIdSet ? scopedErrors : rawTodayTotals.errors,
    byAccount: scopedByAccount,
    sinceMs: rawTodayTotals.sinceMs,
  }
  const connections = listAccountManagedConnectionsForOwner(ownerId)
  const activeAccounts = connections.filter((conn) =>
    isConnectionAvailable(conn),
  ).length
  const totalAccounts = connections.length

  // 2. 上游健康矩阵与告警
  const { alerts, fleet } = collectFleetAndAlerts(
    now,
    todayTotals.byAccount,
    ownerId,
  )

  // 3. 实时并发与请求追踪（仅展示当前用户的请求）
  const recentTraceRecords = recentTraces(50)
    .filter((t) => {
      if (!ownerId) return true
      if (t.userId === ownerId) return true
      return isAdmin && !t.userId
    })
    .slice(-10)
  const inFlightRequests = recentTraceRecords.filter((t) => t.inFlight).length
  const recentLiveTraces = recentTraceRecords
    .slice(-6)
    .reverse()
    .map((t) => ({
      requestId: t.requestId,
      timestamp: t.timestamp ?? now,
      inFlight: Boolean(t.inFlight),
      ok: t.ok,
      statusCode: t.statusCode,
      method: t.method ?? "POST",
      endpoint: t.endpoint,
      modelRequested: t.modelRequested ?? t.model ?? "unknown",
      modelUpstream: t.modelUpstream ?? t.modelResponse,
      connectionName: t.connectionName,
      provider: t.provider,
      latencyMs: t.latencyMs,
      ttftMs: t.ttftMs,
      generationTps: t.generationTps,
      isTranslated: Boolean(t.isTranslated),
    }))

  // 4. 今日 Token、成本与热门模型聚合
  const dayStats = statsStore.getUsageStatsByTimeRange({
    ...usageOwnerFilter,
    startMs: startOfDay,
    endMs: endOfDay,
    tz,
  })

  let promptTokens = 0
  let completionTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let cacheUnknownPromptTokens = 0
  let totalTokens = 0
  let cost = 0
  const modelUsageMap = new Map<
    string,
    { requests: number; totalTokens: number; cost: number }
  >()

  for (const day of dayStats) {
    promptTokens += day.promptTokens
    completionTokens += day.completionTokens
    cacheReadTokens += day.cacheReadTokens
    cacheWriteTokens += day.cacheWriteTokens
    cacheUnknownPromptTokens += day.cacheUnknownPromptTokens
    totalTokens += day.totalTokens
    cost += day.cost

    for (const [model, s] of Object.entries(day.models)) {
      const existing = modelUsageMap.get(model) || {
        requests: 0,
        totalTokens: 0,
        cost: 0,
      }
      existing.requests += s.requests
      existing.totalTokens += s.totalTokens
      existing.cost += s.cost
      modelUsageMap.set(model, existing)
    }
  }

  const counted = countedInputTokens({
    promptTokens,
    cacheReadTokens,
    cacheUnknownPromptTokens,
  })
  const cacheHitRate =
    counted > 0 ? Number(((cacheReadTokens / counted) * 100).toFixed(1)) : null

  const modelRequests = dayStats.reduce((sum, day) => sum + day.requests, 0)
  const topModels = [...modelUsageMap.entries()]
    .sort((left, right) => right[1].requests - left[1].requests)
    .slice(0, 5)
    .map(([model, s]) => ({
      model,
      requests: s.requests,
      totalTokens: s.totalTokens,
      cost: Number(s.cost.toFixed(4)),
      percentage:
        modelRequests > 0 ?
          Number(((s.requests / modelRequests) * 100).toFixed(1))
        : 0,
    }))

  // 5. 今日性能均值 (TTFT, TPS)
  const performance = statsStore.getPerformanceSummaryInRange({
    ...usageOwnerFilter,
    startMs: startOfDay,
    endMs: endOfDay,
  })
  const avgTtftMs =
    performance.avgTtftMs !== null ? Math.round(performance.avgTtftMs) : null
  const avgTps =
    performance.avgTps !== null ? Number(performance.avgTps.toFixed(1)) : null

  // 6. 过去 24 小时走势
  const past24hMs = now - 24 * 60 * 60 * 1000
  const hourlySlots = statsStore.getUsageStatsByIntervalInRange({
    ...usageOwnerFilter,
    intervalMinutes: 60,
    startMs: past24hMs,
    endMs: now,
  })
  const hourlyTrend = hourlySlots.map((slot) => {
    const hourStr =
      new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(slot.slotTs) + ":00"
    return {
      slotTs: slot.slotTs,
      hour: hourStr,
      requests: slot.requests,
      totalTokens: slot.totalTokens,
      cost: Number(slot.cost.toFixed(4)),
    }
  })

  const successRate =
    todayTotals.requests > 0 ?
      Number(
        (
          ((todayTotals.requests - todayTotals.errors) / todayTotals.requests)
          * 100
        ).toFixed(1),
      )
    : 100

  return c.json({
    // 旧字段保持 100% 兼容
    activeUsers,
    totalUsers,
    requestsToday: todayTotals.requests,
    errorsToday: todayTotals.errors,
    activeAccounts,
    totalAccounts,
    bufferSize:
      ownerId ?
        logStore.query({
          userId: ownerId,
          includeNullUserId: isAdmin,
          limit: 1,
        }).filteredTotal
      : logStore.count(),
    activeAccountQuota: buildActiveAccountQuota(activeQuotaInfo),
    totalQuota: buildTotalQuota(aggregated),

    // 新增增强态势指标
    metrics: {
      requestsToday: todayTotals.requests,
      errorsToday: todayTotals.errors,
      requestCountsSince: todayTotals.sinceMs,
      successRate,
      inFlightRequests,
      todayTokens: {
        promptTokens,
        completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        cost: Number(cost.toFixed(4)),
        cacheHitRate,
      },
      performance: {
        avgTtftMs,
        avgTps,
      },
    },
    alerts,
    fleet,
    hourlyTrend,
    topModels,
    recentTraces: recentLiveTraces,
  })
})
