// 统计存储核心类（从 stats-store.ts 拆分而来，纯代码移动，无逻辑变更）
// StatsStore 作为门面，将各子模块的函数组合为带状态的实例方法。

import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import path from "node:path"

import type {
  ContextTierPricingPer1k,
  ResolvedModelPricing,
} from "~/lib/models-dev"
import type {
  TimestampRangeUsage,
  UsageDayStats,
  UsageIntervalStats,
  UsageProviderStats,
  UsageStats,
  UserSessionRecord,
} from "~/lib/stats/types"

import { PATHS } from "~/lib/paths"
import {
  computePerformanceDetails,
  type PerformanceDetail,
} from "~/lib/stats/performance-detail"
import { deleteConfig, getConfig, setConfig } from "~/lib/stats/config"
import { getUsageStatsByIntervalData } from "~/lib/stats/interval"
import {
  deleteModelPricing,
  getAllModelPricing,
  getModelPricing,
  getManualModelPricing,
  hasManualModelPricing,
  resolveModelPricing,
  setModelPricing,
} from "~/lib/stats/pricing"
import {
  getUsageByTimestampRangeData,
  getUsageStatsByProviderData,
  getUsageStatsData,
  getUsageStatsForUserData,
  queryUsageRawRows,
} from "~/lib/stats/queries"
import {
  bucketRowsByInterval,
  computePerformanceByModel,
  computePerformanceByProviderModel,
  computePerformanceSummary,
  computePerformanceTrend,
  type PerformanceTrendResult,
  groupRowsByProvider,
  groupRowsByViewerDate,
} from "~/lib/stats/range-query"
import {
  createTables,
  runConnectionDependentMigrations,
} from "~/lib/stats/schema"
import { runPerformanceBundle } from "~/lib/stats/performance-runner"

type PreparedStmt = ReturnType<Database["prepare"]>

interface CachedStatements {
  db: Database
  upsertDailyStats: PreparedStmt
  insertRequestStats: PreparedStmt
  insertUsageStats: PreparedStmt
  recordCountsTx: (
    date: string,
    timestamp: number,
    accountId: string,
    requests: number,
    errors: number,
  ) => void
}

class StatsStore {
  private db: Database | null = null
  private cachedStatements: CachedStatements | null = null
  private isTestMode = false
  private usageRevision = 0
  private requestCountRevision = 0
  private pricingRevision = 0

  getUsageRevision(): number {
    return this.usageRevision
  }

  getRequestCountRevision(): number {
    return this.requestCountRevision
  }

  getPricingRevision(): number {
    return this.pricingRevision
  }

  useTestDb(): void {
    this.cachedStatements = null
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // Ignore close errors on test reset.
      }
    }
    this.isTestMode = true
    this.db = new Database(":memory:")
    createTables(this.db)
    this.usageRevision++
    this.requestCountRevision++
    this.pricingRevision++
  }

  private ensureDb(): Database {
    if (this.db) return this.db
    if (this.isTestMode) {
      this.db = new Database(":memory:")
      createTables(this.db)
      return this.db
    }
    mkdirSync(path.dirname(PATHS.STATS_PATH), { recursive: true })
    this.db = new Database(PATHS.STATS_PATH)
    createTables(this.db)
    return this.db
  }

  private getStatements(db: Database): CachedStatements {
    if (this.cachedStatements?.db === db) {
      return this.cachedStatements
    }
    const upsertDailyStats = db.prepare(
      `INSERT INTO daily_stats (date, account_id, requests, errors)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(date, account_id) DO UPDATE SET
        requests = requests + excluded.requests,
        errors = errors + excluded.errors`,
    )
    const insertRequestStats = db.prepare(
      "INSERT INTO request_stats (timestamp, account_id, requests, errors) VALUES (?, ?, ?, ?)",
    )
    const insertUsageStats = db.prepare(`
      INSERT INTO usage_stats (
        date, account_id, user_id, api_key_id, model, provider, connection_id, credential_id,
        prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens,
        cache_unknown, total_tokens, cost, timestamp, ttft_ms, tps, streaming,
        performance_json, request_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const recordCountsTx = db.transaction(
      (
        date: string,
        timestamp: number,
        accountId: string,
        requests: number,
        errors: number,
      ) => {
        upsertDailyStats.run(date, accountId, requests, errors)
        insertRequestStats.run(timestamp, accountId, requests, errors)
      },
    )
    this.cachedStatements = {
      db,
      upsertDailyStats,
      insertRequestStats,
      insertUsageStats,
      recordCountsTx,
    }
    return this.cachedStatements
  }

  init(): void {
    this.ensureDb()
  }

  /**
   * Re-run connection-dependent migrations once managed connections are loaded.
   * `statsStore.init()` must run early (before logger setup), when connections
   * have not yet been read from disk.
   */
  runConnectionMigrations(): void {
    const db = this.ensureDb()
    runConnectionDependentMigrations(db)
  }

  /** Close the SQLite handle cleanly (checkpointing WAL on graceful shutdown). */
  close(): void {
    this.cachedStatements = null
    if (!this.db) return
    try {
      this.db.close()
    } catch {
      // Best-effort close on shutdown.
    }
    this.db = null
  }

  getDateString(timestamp = Date.now()): string {
    const date = new Date(timestamp)
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, "0")
    const d = String(date.getDate()).padStart(2, "0")
    return `${y}-${m}-${d}`
  }

  incrementRequests(accountId: string, timestamp?: number): void {
    this.recordRequestCounts(accountId, 1, 0, timestamp)
  }

  incrementRequestAndError(accountId: string, timestamp?: number): void {
    this.recordRequestCounts(accountId, 1, 1, timestamp)
  }

  incrementErrors(accountId: string, timestamp?: number): void {
    this.recordRequestCounts(accountId, 0, 1, timestamp)
  }

  private recordRequestCounts(
    accountId: string,
    requests: number,
    errors: number,
    timestamp = Date.now(),
  ): void {
    const db = this.ensureDb()
    const stmts = this.getStatements(db)
    stmts.recordCountsTx(
      this.getDateString(timestamp),
      timestamp,
      accountId,
      requests,
      errors,
    )
    this.requestCountRevision++
  }

  getRequestCountsInRange(startMs: number, endMs: number) {
    const db = this.ensureDb()
    const start = new Date(startMs)
    const nextDay = new Date(start)
    nextDay.setDate(nextDay.getDate() + 1)
    const wholeServerDay =
      start.getHours() === 0
      && start.getMinutes() === 0
      && start.getSeconds() === 0
      && start.getMilliseconds() === 0
      && nextDay.getTime() === endMs
    const rows = db
      .query(
        wholeServerDay ?
          "SELECT account_id, requests, errors FROM daily_stats WHERE date = ?"
        : `SELECT account_id, SUM(requests) AS requests, SUM(errors) AS errors
       FROM request_stats WHERE timestamp >= ? AND timestamp < ? GROUP BY account_id`,
      )
      .all(
        ...(wholeServerDay ? [this.getDateString(startMs)] : [startMs, endMs]),
      ) as Array<{ account_id: string; requests: number; errors: number }>
    const since = Number(getConfig(db, "request_stats_since") ?? 0)
    return {
      requests: rows.reduce((sum, row) => sum + row.requests, 0),
      errors: rows.reduce((sum, row) => sum + row.errors, 0),
      byAccount: new Map(
        rows.map((row) => [
          row.account_id,
          { requests: row.requests, errors: row.errors },
        ]),
      ),
      // Full server days can still use the exact legacy totals.
      sinceMs: !wholeServerDay && since > startMs ? since : null,
    }
  }

  getTodayStats(accountId: string): { requests: number; errors: number } {
    const db = this.ensureDb()
    const date = this.getDateString()
    const stmt = db.prepare(`
      SELECT requests, errors FROM daily_stats
      WHERE date = ? AND account_id = ?
    `)
    const row = stmt.get(date, accountId) as
      | { requests: number; errors: number }
      | undefined
    return row ?? { requests: 0, errors: 0 }
  }

  getTodayStatsAll(): Map<string, { requests: number; errors: number }> {
    const db = this.ensureDb()
    const date = this.getDateString()
    const stmt = db.prepare(`
      SELECT account_id, requests, errors FROM daily_stats
      WHERE date = ?
    `)
    const rows = stmt.all(date) as Array<{
      account_id: string
      requests: number
      errors: number
    }>
    const result = new Map<string, { requests: number; errors: number }>()
    for (const row of rows) {
      result.set(row.account_id, {
        requests: row.requests,
        errors: row.errors,
      })
    }
    return result
  }

  // Get total requests/errors across all accounts for today
  getTodayTotals(): { requests: number; errors: number } {
    const db = this.ensureDb()
    const date = this.getDateString()
    const stmt = db.prepare(`
      SELECT SUM(requests) as total_requests, SUM(errors) as total_errors
      FROM daily_stats
      WHERE date = ?
    `)
    const row = stmt.get(date) as
      | { total_requests: number | null; total_errors: number | null }
      | undefined
    return {
      requests: row?.total_requests ?? 0,
      errors: row?.total_errors ?? 0,
    }
  }

  // Usage statistics methods
  recordUsage(stats: UsageStats): void {
    const db = this.ensureDb()
    const { insertUsageStats } = this.getStatements(db)
    insertUsageStats.run(
      stats.date,
      stats.accountId,
      stats.userId ?? null,
      stats.apiKeyId ?? null,
      stats.model,
      stats.provider ?? null,
      stats.connectionId ?? null,
      stats.credentialId ?? null,
      stats.promptTokens,
      stats.completionTokens,
      stats.cacheReadTokens ?? 0,
      stats.cacheWriteTokens ?? 0,
      stats.cacheUnknown ? 1 : 0,
      stats.totalTokens,
      stats.cost ?? 0,
      stats.timestamp,
      stats.ttftMs ?? null,
      stats.tps ?? null,
      stats.streaming ? 1 : 0,
      stats.performance ? JSON.stringify(stats.performance) : null,
      stats.requestCount ?? 1,
    )
    this.usageRevision++
  }

  getUsageStatsForUser(
    userId: string,
    startDate?: string,
    endDate?: string,
  ): Array<UsageDayStats> {
    const db = this.ensureDb()
    return getUsageStatsForUserData(db, userId, startDate, endDate)
  }

  getUsageStats(
    accountId?: string,
    startDate?: string,
    endDate?: string,
  ): Array<UsageDayStats> {
    const db = this.ensureDb()
    return getUsageStatsData(db, accountId, startDate, endDate)
  }

  /**
   * Aggregate usage by provider -> account -> model directly from the DB.
   * Does NOT depend on the live account registry, so usage from deleted
   * accounts (provider backfilled/known) is still grouped under its provider.
   * Rows with a NULL provider (pre-migration, unbackfillable) map to "unknown".
   */
  getUsageStatsByProvider(
    startDate?: string,
    endDate?: string,
  ): Record<string, UsageProviderStats> {
    const db = this.ensureDb()
    return getUsageStatsByProviderData(db, startDate, endDate)
  }

  /**
   * Timestamp-range usage variants grouped in the viewer's timezone.
   * Prefer these over the `date`-column variants for display: `date` is
   * server-local, while these key off exact UTC instants.
   */
  getUsageStatsByTimeRange(options: {
    accountId?: string
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
    tz: string
  }): Array<UsageDayStats> {
    const db = this.ensureDb()
    const rows = queryUsageRawRows(db, {
      ...options,
      includePerformance: false,
    })
    return groupRowsByViewerDate(rows, options.tz)
  }

  getUsageRawRowsInRange(options: {
    accountId?: string
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
    includePerformance?: boolean
  }) {
    const db = this.ensureDb()
    return queryUsageRawRows(db, options)
  }

  getUsageStatsByProviderInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }): Record<string, UsageProviderStats> {
    const db = this.ensureDb()
    const rows = queryUsageRawRows(db, {
      ...options,
      includePerformance: false,
    })
    return groupRowsByProvider(rows)
  }

  getPerformanceDetailsInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }): PerformanceDetail[] {
    return computePerformanceDetails(
      queryUsageRawRows(this.ensureDb(), options),
    )
  }

  getPerformanceSummaryInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }) {
    return computePerformanceSummary(
      queryUsageRawRows(this.ensureDb(), options),
    )
  }

  getPerformanceByModelInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }): Array<{
    model: string
    requests: number
    streamingRequests: number
    avgTtftMs: number | null
    avgStreamingTps: number | null
    avgDecodeTps: number | null
    decodeSamples: number
    avgNonStreamingTps: number | null
  }> {
    const db = this.ensureDb()
    const rows = queryUsageRawRows(db, options)
    return computePerformanceByModel(rows)
  }

  getPerformanceByProviderModelInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }): Array<{
    provider: string
    model: string
    requests: number
    streamingRequests: number
    avgTtftMs: number | null
    avgStreamingTps: number | null
    avgDecodeTps: number | null
    decodeSamples: number
    avgNonStreamingTps: number | null
  }> {
    const db = this.ensureDb()
    const rows = queryUsageRawRows(db, options)
    return computePerformanceByProviderModel(rows)
  }

  /**
   * 全局汇总和三个性能视图共享一次原始行扫描。按时间范围拉行是主要成本，
   * 需要多个视图的调用方（/performance 端点）应改用这个方法，
   * 而不是分别调用三个 getter（各自重扫一遍）。
   */
  getPerformanceInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }) {
    const rows = queryUsageRawRows(this.ensureDb(), options)
    return runPerformanceBundle(rows)
  }

  getPerformanceTrendInRange(options: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
    intervalMinutes?: number
    model?: string
    provider?: string
  }): PerformanceTrendResult {
    const db = this.ensureDb()
    const durationHours = (options.endMs - options.startMs) / (3600 * 1000)
    let intervalMinutes = options.intervalMinutes
    if (!intervalMinutes || intervalMinutes <= 0) {
      if (durationHours <= 2) {
        intervalMinutes = 1
      } else if (durationHours <= 6) {
        intervalMinutes = 2
      } else if (durationHours <= 24) {
        intervalMinutes = 30
      } else if (durationHours <= 7 * 24) {
        intervalMinutes = 120
      } else {
        intervalMinutes = 1440
      }
    }

    const filter: Parameters<typeof queryUsageRawRows>[1] = {
      userId: options.userId,
      apiKeyId: options.apiKeyId,
      ownedAccountIds: options.ownedAccountIds,
      includeLegacyNullUser: options.includeLegacyNullUser,
      startMs: options.startMs,
      endMs: options.endMs,
      model: options.model,
    }
    if (options.provider) {
      if (options.provider.startsWith("connection:")) {
        filter.connectionId = options.provider.slice("connection:".length)
      } else {
        filter.provider = options.provider
      }
    }

    const rows = queryUsageRawRows(db, filter)
    return computePerformanceTrend({
      rows,
      startMs: options.startMs,
      endMs: options.endMs,
      intervalMinutes,
      model: options.model,
      provider: options.provider,
    })
  }

  getUsageStatsByIntervalInRange(options: {
    intervalMinutes: number
    accountId?: string
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
    startMs: number
    endMs: number
  }): Array<UsageIntervalStats> {
    const db = this.ensureDb()
    const rows = queryUsageRawRows(db, {
      ...options,
      includePerformance: false,
    })
    return bucketRowsByInterval({
      rows,
      intervalMs: options.intervalMinutes * 60 * 1000,
      alignMs: options.startMs,
    })
  }

  clearUsageStatsForTest(): void {
    this.useTestDb()
  }

  getUsageByTimestampRange(
    accountId: string,
    startMs: number,
    endMs: number,
  ): TimestampRangeUsage {
    const db = this.ensureDb()
    return getUsageByTimestampRangeData(db, accountId, startMs, endMs)
  }

  getUsageStatsByInterval(
    intervalMinutes: number,
    accountId?: string,
    date?: string,
  ): Array<UsageIntervalStats> {
    const db = this.ensureDb()
    const effectiveDate = date ?? this.getDateString()
    return getUsageStatsByIntervalData(
      db,
      intervalMinutes,
      effectiveDate,
      accountId,
    )
  }

  // Model pricing methods
  setModelPricing(
    model: string,
    pricing: {
      promptPricePer1k: number
      completionPricePer1k: number
      cacheReadPricePer1k?: number
      cacheWritePricePer1k?: number
      contextThresholdTokens?: number | null
      extendedPromptPricePer1k?: number | null
      extendedCompletionPricePer1k?: number | null
      extendedCacheReadPricePer1k?: number | null
      extendedCacheWritePricePer1k?: number | null
    },
  ): void {
    const db = this.ensureDb()
    setModelPricing(db, model, pricing)
    this.pricingRevision++
  }

  deleteModelPricing(model: string): boolean {
    const db = this.ensureDb()
    const deleted = deleteModelPricing(db, model)
    this.pricingRevision++
    return deleted
  }

  hasManualModelPricing(model: string): boolean {
    const db = this.ensureDb()
    return hasManualModelPricing(db, model)
  }

  getManualModelPricing(model: string): {
    promptPricePer1k: number
    completionPricePer1k: number
    cacheReadPricePer1k: number
    cacheWritePricePer1k: number
    contextTierAbove: ContextTierPricingPer1k | null
  } | null {
    const db = this.ensureDb()
    return getManualModelPricing(db, model)
  }

  resolveModelPricing(
    model: string,
    provider?: string,
  ): ResolvedModelPricing | null {
    const db = this.ensureDb()
    return resolveModelPricing(db, model, provider)
  }

  getModelPricing(
    model: string,
    provider?: string,
  ): {
    promptPricePer1k: number
    completionPricePer1k: number
    cacheReadPricePer1k: number
    cacheWritePricePer1k: number
    contextTierAbove: ContextTierPricingPer1k | null
    contextTiers?: Array<ContextTierPricingPer1k>
  } | null {
    const db = this.ensureDb()
    return getModelPricing(db, model, provider)
  }

  getAllModelPricing(): Array<{
    model: string
    promptPricePer1k: number
    completionPricePer1k: number
    cacheReadPricePer1k: number
    cacheWritePricePer1k: number
    contextTierAbove: ContextTierPricingPer1k | null
    updatedAt: number
  }> {
    const db = this.ensureDb()
    return getAllModelPricing(db)
  }

  getConfig(key: string): string | undefined {
    const db = this.ensureDb()
    return getConfig(db, key)
  }

  setConfig(key: string, value: string): void {
    const db = this.ensureDb()
    setConfig(db, key, value)
  }

  deleteConfig(key: string): void {
    const db = this.ensureDb()
    deleteConfig(db, key)
  }

  // Multi-user web sessions
  createSession(session: {
    tokenHash: string
    userId: string
    expiresAt: number
    clientIp?: string
    userAgent?: string
  }): void {
    const db = this.ensureDb()
    const now = Date.now()
    db.run(
      `INSERT OR REPLACE INTO user_sessions
        (token_hash, user_id, created_at, expires_at, client_ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        session.tokenHash,
        session.userId,
        now,
        session.expiresAt,
        session.clientIp ?? null,
        session.userAgent ?? null,
      ],
    )
  }

  getSession(tokenHash: string): UserSessionRecord | undefined {
    const db = this.ensureDb()
    const row = db
      .query(
        `SELECT token_hash, user_id, created_at, expires_at, client_ip, user_agent
         FROM user_sessions WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          token_hash: string
          user_id: string
          created_at: number
          expires_at: number
          client_ip: string | null
          user_agent: string | null
        }
      | undefined
    if (!row) return undefined
    if (row.expires_at <= Date.now()) {
      db.run("DELETE FROM user_sessions WHERE token_hash = ?", [tokenHash])
      return undefined
    }
    return {
      tokenHash: row.token_hash,
      userId: row.user_id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      clientIp: row.client_ip ?? undefined,
      userAgent: row.user_agent ?? undefined,
    }
  }

  deleteSession(tokenHash: string): void {
    const db = this.ensureDb()
    db.run("DELETE FROM user_sessions WHERE token_hash = ?", [tokenHash])
  }

  deleteSessionsForUser(userId: string, exceptTokenHash?: string): void {
    const db = this.ensureDb()
    if (exceptTokenHash) {
      db.run(
        "DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?",
        [userId, exceptTokenHash],
      )
    } else {
      db.run("DELETE FROM user_sessions WHERE user_id = ?", [userId])
    }
  }

  pruneExpiredSessions(now = Date.now()): void {
    const db = this.ensureDb()
    db.run("DELETE FROM user_sessions WHERE expires_at <= ?", [now])
  }
}

export const statsStore = new StatsStore()
