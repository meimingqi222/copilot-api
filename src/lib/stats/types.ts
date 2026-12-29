// 统计存储相关的类型定义（从 stats-store.ts 拆分而来，纯类型，无逻辑变更）

import type { RequestPerformance } from "~/lib/request-performance"

export interface UsageStats {
  date: string
  accountId: string
  /** Supplementary upstream consumption contributes no client request. */
  requestCount?: number
  userId?: string
  apiKeyId?: string
  model: string
  provider?: string
  connectionId?: string
  credentialId?: string
  promptTokens: number
  completionTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Upstream did not count this call's cache; leave it out of hit rates. */
  cacheUnknown?: boolean
  totalTokens: number
  cost?: number
  timestamp: number
  ttftMs?: number
  tps?: number
  streaming?: boolean
  performance?: RequestPerformance
}

export type UsageModelStats = {
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Prompt tokens of calls whose upstream counted no cache. */
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
}

export type UsageDayStats = {
  date: string
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
  models: Record<string, UsageModelStats>
}

export type UsageIntervalStats = {
  slotTs: number
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
  models: Record<string, UsageModelStats>
}

export type TimestampRangeUsage = {
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
  models: Record<string, UsageModelStats>
}

export type UsageDayRow = {
  date: string
  requests: number
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cache_unknown_prompt_tokens: number
  total_tokens: number
  cost: number
}

export type UsageModelRow = {
  model: string
  requests: number
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cache_unknown_prompt_tokens: number
  total_tokens: number
  cost: number
}

export type UsageProviderRow = {
  provider: string | null
  account_id: string
  model: string
  requests: number
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cache_unknown_prompt_tokens: number
  total_tokens: number
  cost: number
}

/** Per-request usage row for timestamp-range aggregation (grouped in JS). */
export type UsageRawRow = {
  request_count?: number
  connection_id?: string | null
  performance_json?: string | null
  model: string
  account_id: string
  user_id: string | null
  api_key_id?: string | null
  provider: string | null
  prompt_tokens: number
  completion_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  cache_unknown: number | null
  total_tokens: number
  cost: number
  timestamp: number
  ttft_ms: number | null
  tps: number | null
  streaming: number | null
}

/** Per-account rollup nested under a provider, for by-provider aggregation. */
export type ProviderAccountUsage = {
  label: string
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
  models: Record<string, UsageModelStats>
}

/** Persistent web session row in stats.db. */
export interface UserSessionRecord {
  tokenHash: string
  userId: string
  createdAt: number
  expiresAt: number
  clientIp?: string
  userAgent?: string
}

/** By-provider aggregation: provider id -> provider totals + nested accounts. */
export type UsageProviderStats = {
  label: string
  requests: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUnknownPromptTokens: number
  totalTokens: number
  cost: number
  accounts: Record<string, ProviderAccountUsage>
}
