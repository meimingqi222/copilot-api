// 使用统计查询函数（从 stats-store.ts 拆分而来，纯代码移动，无逻辑变更）

import { Database } from "bun:sqlite"

import type {
  TimestampRangeUsage,
  UsageDayRow,
  UsageDayStats,
  UsageModelRow,
  UsageModelStats,
  UsageProviderRow,
  UsageProviderStats,
  ProviderAccountUsage,
  UsageRawRow,
} from "~/lib/stats/types"

import { HTTPError } from "~/lib/error"
import { getProviderConnection } from "~/lib/provider-connections/state"

/**
 * 同一 connection 下全部 credential id（in-memory 连接表反查）。
 * stats.db 里没有 connection 表，只能走内存态；连接表为空时
 * 仍保留 connection id，查询退化为单 id 查。
 */
export function usageAccountIds(connectionId: string): Array<string> {
  const conn = getProviderConnection(connectionId)
  return [
    ...new Set([
      connectionId,
      ...(conn?.credentials.map((cred) => cred.id) ?? []),
    ]),
  ]
}

function queryUsageDayRows(
  db: Database,
  filters: {
    accountId?: string
    userId?: string
    startDate?: string
    endDate?: string
  },
): Array<UsageDayRow> {
  let query = `
    SELECT
      date,
      SUM(request_count) as requests,
      SUM(prompt_tokens) as prompt_tokens,
      SUM(completion_tokens) as completion_tokens,
      SUM(cache_read_tokens) as cache_read_tokens,
      SUM(cache_write_tokens) as cache_write_tokens,
      SUM(CASE WHEN cache_unknown = 1 THEN prompt_tokens ELSE 0 END)
        as cache_unknown_prompt_tokens,
      SUM(total_tokens) as total_tokens,
      SUM(cost) as cost
    FROM usage_stats
    WHERE 1=1
  `
  const params: Array<string> = []

  if (filters.accountId) {
    const ids = usageAccountIds(filters.accountId)
    query += ` AND account_id IN (${ids.map(() => "?").join(",")})`
    params.push(...ids)
  }
  if (filters.userId) {
    query += " AND user_id = ?"
    params.push(filters.userId)
  }
  if (filters.startDate) {
    query += " AND date >= ?"
    params.push(filters.startDate)
  }
  if (filters.endDate) {
    query += " AND date <= ?"
    params.push(filters.endDate)
  }

  query += " GROUP BY date ORDER BY date DESC"

  const stmt = db.prepare(query)
  return stmt.all(...params) as Array<UsageDayRow>
}

interface UsageDateModelRow extends UsageModelRow {
  date: string
}

function queryUsageModelsGroupedByDate(
  db: Database,
  filters: {
    accountId?: string
    userId?: string
    startDate?: string
    endDate?: string
  },
): Map<string, Record<string, UsageModelStats>> {
  let query = `
    SELECT
      date,
      model,
      SUM(request_count) as requests,
      SUM(prompt_tokens) as prompt_tokens,
      SUM(completion_tokens) as completion_tokens,
      SUM(cache_read_tokens) as cache_read_tokens,
      SUM(cache_write_tokens) as cache_write_tokens,
      SUM(CASE WHEN cache_unknown = 1 THEN prompt_tokens ELSE 0 END)
        as cache_unknown_prompt_tokens,
      SUM(total_tokens) as total_tokens,
      SUM(cost) as cost
    FROM usage_stats
    WHERE 1=1
  `
  const params: Array<string> = []
  if (filters.accountId) {
    const ids = usageAccountIds(filters.accountId)
    query += ` AND account_id IN (${ids.map(() => "?").join(",")})`
    params.push(...ids)
  }
  if (filters.userId) {
    query += " AND user_id = ?"
    params.push(filters.userId)
  }
  if (filters.startDate) {
    query += " AND date >= ?"
    params.push(filters.startDate)
  }
  if (filters.endDate) {
    query += " AND date <= ?"
    params.push(filters.endDate)
  }
  query += " GROUP BY date, model"

  const modelRows = db.prepare(query).all(...params) as Array<UsageDateModelRow>
  const byDate = new Map<string, Record<string, UsageModelStats>>()

  for (const row of modelRows) {
    let models = byDate.get(row.date)
    if (!models) {
      models = {}
      byDate.set(row.date, models)
    }
    models[row.model] = {
      requests: row.requests,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      cacheUnknownPromptTokens: row.cache_unknown_prompt_tokens,
      totalTokens: row.total_tokens,
      cost: row.cost,
    }
  }

  return byDate
}

function usageDayRowToStats(row: UsageDayRow): Omit<UsageDayStats, "models"> {
  return {
    date: row.date,
    requests: row.requests,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheUnknownPromptTokens: row.cache_unknown_prompt_tokens,
    totalTokens: row.total_tokens,
    cost: row.cost,
  }
}

export function getUsageStatsForUserData(
  db: Database,
  userId: string,
  startDate?: string,
  endDate?: string,
): Array<UsageDayStats> {
  const filters = { userId, startDate, endDate }
  const rows = queryUsageDayRows(db, filters)
  if (rows.length === 0) return []
  const modelsByDate = queryUsageModelsGroupedByDate(db, filters)

  return rows.map((row) => ({
    ...usageDayRowToStats(row),
    models: modelsByDate.get(row.date) ?? {},
  }))
}

export function getUsageStatsData(
  db: Database,
  accountId?: string,
  startDate?: string,
  endDate?: string,
): Array<UsageDayStats> {
  const filters = { accountId, startDate, endDate }
  const rows = queryUsageDayRows(db, filters)
  if (rows.length === 0) return []
  const modelsByDate = queryUsageModelsGroupedByDate(db, filters)

  return rows.map((row) => ({
    ...usageDayRowToStats(row),
    models: modelsByDate.get(row.date) ?? {},
  }))
}

/**
 * Aggregate usage by provider -> account -> model directly from the DB.
 * Does NOT depend on the live account registry, so usage from deleted
 * accounts (provider backfilled/known) is still grouped under its provider.
 * Rows with a NULL provider (pre-migration, unbackfillable) map to "unknown".
 */
export function getUsageStatsByProviderData(
  db: Database,
  startDate?: string,
  endDate?: string,
): Record<string, UsageProviderStats> {
  let query = `
    SELECT
      provider,
      account_id,
      model,
      SUM(request_count) as requests,
      SUM(prompt_tokens) as prompt_tokens,
      SUM(completion_tokens) as completion_tokens,
      SUM(cache_read_tokens) as cache_read_tokens,
      SUM(cache_write_tokens) as cache_write_tokens,
      SUM(CASE WHEN cache_unknown = 1 THEN prompt_tokens ELSE 0 END)
        as cache_unknown_prompt_tokens,
      SUM(total_tokens) as total_tokens,
      SUM(cost) as cost
    FROM usage_stats
    WHERE 1=1
  `
  const params: Array<string> = []
  if (startDate) {
    query += " AND date >= ?"
    params.push(startDate)
  }
  if (endDate) {
    query += " AND date <= ?"
    params.push(endDate)
  }
  query += " GROUP BY provider, account_id, model"

  const rows = db.prepare(query).all(...params) as Array<UsageProviderRow>

  const result: Record<string, UsageProviderStats> = {}
  const ensureProvider = (providerKey: string): UsageProviderStats => {
    if (!(providerKey in result)) {
      result[providerKey] = {
        label: providerKey,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheUnknownPromptTokens: 0,
        totalTokens: 0,
        cost: 0,
        accounts: {},
      }
    }
    return result[providerKey]
  }
  const ensureAccount = (
    provider: UsageProviderStats,
    accountId: string,
  ): ProviderAccountUsage => {
    if (!(accountId in provider.accounts)) {
      provider.accounts[accountId] = {
        label: accountId,
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheUnknownPromptTokens: 0,
        totalTokens: 0,
        cost: 0,
        models: {},
      }
    }
    return provider.accounts[accountId]
  }

  for (const row of rows) {
    const providerKey = row.provider ?? "unknown"
    const provider = ensureProvider(providerKey)
    const account = ensureAccount(provider, row.account_id)
    const metrics = {
      requests: row.requests,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      cacheUnknownPromptTokens: row.cache_unknown_prompt_tokens,
      totalTokens: row.total_tokens,
      cost: row.cost,
    }
    provider.requests += metrics.requests
    provider.promptTokens += metrics.promptTokens
    provider.completionTokens += metrics.completionTokens
    provider.cacheReadTokens += metrics.cacheReadTokens
    provider.cacheWriteTokens += metrics.cacheWriteTokens
    provider.cacheUnknownPromptTokens += metrics.cacheUnknownPromptTokens
    provider.totalTokens += metrics.totalTokens
    provider.cost += metrics.cost
    account.requests += metrics.requests
    account.promptTokens += metrics.promptTokens
    account.completionTokens += metrics.completionTokens
    account.cacheReadTokens += metrics.cacheReadTokens
    account.cacheWriteTokens += metrics.cacheWriteTokens
    account.cacheUnknownPromptTokens += metrics.cacheUnknownPromptTokens
    account.totalTokens += metrics.totalTokens
    account.cost += metrics.cost
    account.models[row.model] = metrics
  }

  return result
}

/**
 * Maximum per-request rows pulled into JS for timestamp-range regrouping.
 * Ranges that exceed it (e.g. `range=all` on a large instance) get a 413
 * instead of loading the whole table into memory.
 */
const MAX_USAGE_RAW_ROWS = 200_000

class UsageRangeTooLargeError extends HTTPError {
  constructor(rowLimit: number) {
    super(
      `Usage range too large: exceeds ${rowLimit} rows. `
        + `Narrow the range or pick a single month.`,
      new Response(null, { status: 413 }),
    )
    this.name = "UsageRangeTooLargeError"
  }
}

function appendOwnerUsageScope(
  whereParts: Array<string>,
  params: Array<string | number>,
  filter: {
    userId?: string
    apiKeyId?: string
    ownedAccountIds?: Array<string>
    includeLegacyNullUser?: boolean
  },
): void {
  if (filter.userId) {
    if (
      filter.includeLegacyNullUser
      && filter.ownedAccountIds
      && filter.ownedAccountIds.length > 0
    ) {
      const expanded = expandUsageAccountIds(filter.ownedAccountIds)
      const placeholders = expanded.map(() => "?").join(",")
      whereParts.push(
        `AND (user_id = ? OR (user_id IS NULL AND account_id IN (${placeholders})))`,
      )
      params.push(filter.userId, ...expanded)
    } else if (filter.includeLegacyNullUser) {
      whereParts.push("AND (user_id = ? OR user_id IS NULL)")
      params.push(filter.userId)
    } else {
      whereParts.push("AND user_id = ?")
      params.push(filter.userId)
    }
  }
  if (filter.apiKeyId) {
    whereParts.push("AND api_key_id = ?")
    params.push(filter.apiKeyId)
  }
}

export function expandUsageAccountIds(
  connectionIds: Array<string>,
): Array<string> {
  const out = new Set<string>()
  for (const id of connectionIds) {
    for (const expanded of usageAccountIds(id)) out.add(expanded)
  }
  return [...out]
}

interface UsageRawRowFilter {
  accountId?: string
  userId?: string
  apiKeyId?: string
  ownedAccountIds?: Array<string>
  includeLegacyNullUser?: boolean
  model?: string
  provider?: string
  connectionId?: string
  startMs: number
  endMs: number
  /**
   * Include `ttft_ms`, `tps`, `performance_json`, `streaming`. Callers that
   * only aggregate tokens/cost/requests should pass `false` to skip reading
   * the `performance_json` blob on every row.
   */
  includePerformance?: boolean
}

/**
 * Fetch per-request rows in a UTC instant range for viewer-timezone
 * grouping in JS. Callers regroup by `timestamp`, never by the
 * server-local `date` column. Throws UsageRangeTooLargeError (413) when
 * the range holds more than MAX_USAGE_RAW_ROWS rows.
 */
export function queryUsageRawRows(
  db: Database,
  filter: UsageRawRowFilter,
): Array<UsageRawRow> {
  const whereParts: Array<string> = []
  const filterParams: Array<string | number> = []
  if (filter.accountId) {
    const ids = usageAccountIds(filter.accountId)
    whereParts.push(`AND account_id IN (${ids.map(() => "?").join(",")})`)
    filterParams.push(...ids)
  }
  appendOwnerUsageScope(whereParts, filterParams, filter)
  if (filter.model) {
    whereParts.push("AND model = ?")
    filterParams.push(filter.model)
  }
  if (filter.connectionId) {
    whereParts.push("AND connection_id = ?")
    filterParams.push(filter.connectionId)
  } else if (filter.provider) {
    whereParts.push("AND provider = ?")
    filterParams.push(filter.provider)
  }
  const extraWhere = whereParts.join(" ")
  const perfColumns =
    filter.includePerformance === false ?
      `NULL AS ttft_ms,
      NULL AS tps,
      NULL AS performance_json,
      NULL AS streaming`
    : `ttft_ms,
      tps,
      performance_json,
      streaming`

  // Enforce the row budget with LIMIT MAX+1 in one pass instead of running a
  // separate COUNT(*) scan over the same rows before fetching them.
  const query = `
    SELECT
      model,
      account_id,
      request_count,
      connection_id,
      user_id,
      api_key_id,
      provider,
      prompt_tokens,
      completion_tokens,
      cache_read_tokens,
      cache_write_tokens,
      cache_unknown,
      total_tokens,
      cost,
      timestamp,
      ${perfColumns}
    FROM usage_stats
    WHERE timestamp >= ?
      AND timestamp < ?
      ${extraWhere}
    ORDER BY timestamp ASC
    LIMIT ${MAX_USAGE_RAW_ROWS + 1}
  `
  const stmt = db.prepare(query)
  const rows = stmt.all(
    filter.startMs,
    filter.endMs,
    ...filterParams,
  ) as Array<UsageRawRow>
  if (rows.length > MAX_USAGE_RAW_ROWS) {
    throw new UsageRangeTooLargeError(MAX_USAGE_RAW_ROWS)
  }
  return rows
}

export function getUsageByTimestampRangeData(
  db: Database,
  accountId: string,
  startMs: number,
  endMs: number,
): TimestampRangeUsage {
  const effectiveEndMs = Math.max(startMs, endMs)
  // usage 归属列历史上混写：老行 account_id = credential.id（credential_id
  // 为 NULL），新行 account_id = connection.id。同一 connection 的 usage
  // 必须按 credential 归一：先经 in-memory 的 connection → credential 映射
  // 展开 id 集合，再按 account_id IN 查。不能用 credential_id 列反查——
  // 老行该列恰恰是 NULL。
  const accountIds = usageAccountIds(accountId)
  const placeholders = accountIds.map(() => "?").join(",")
  const stmt = db.prepare(`
    SELECT
      model,
      SUM(request_count) as requests,
      SUM(prompt_tokens) as prompt_tokens,
      SUM(completion_tokens) as completion_tokens,
      SUM(cache_read_tokens) as cache_read_tokens,
      SUM(cache_write_tokens) as cache_write_tokens,
      SUM(CASE WHEN cache_unknown = 1 THEN prompt_tokens ELSE 0 END)
        as cache_unknown_prompt_tokens,
      SUM(total_tokens) as total_tokens,
      SUM(cost) as cost
    FROM usage_stats
    WHERE account_id IN (${placeholders})
      AND timestamp >= ?
      AND timestamp < ?
    GROUP BY model
  `)
  const rows = stmt.all(...accountIds, startMs, effectiveEndMs) as Array<{
    model: string
    requests: number
    prompt_tokens: number
    completion_tokens: number
    cache_read_tokens: number
    cache_write_tokens: number
    cache_unknown_prompt_tokens: number
    total_tokens: number
    cost: number
  }>

  const summary: TimestampRangeUsage = {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheUnknownPromptTokens: 0,
    totalTokens: 0,
    cost: 0,
    models: {},
  }

  for (const row of rows) {
    summary.requests += row.requests
    summary.promptTokens += row.prompt_tokens
    summary.completionTokens += row.completion_tokens
    summary.cacheReadTokens += row.cache_read_tokens
    summary.cacheWriteTokens += row.cache_write_tokens
    summary.cacheUnknownPromptTokens += row.cache_unknown_prompt_tokens
    summary.totalTokens += row.total_tokens
    summary.cost += row.cost
    summary.models[row.model] = {
      requests: row.requests,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      cacheUnknownPromptTokens: row.cache_unknown_prompt_tokens,
      totalTokens: row.total_tokens,
      cost: row.cost,
    }
  }

  return summary
}
