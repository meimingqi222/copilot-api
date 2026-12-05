/**
 * Claude 订阅额度的 `anthropic-ratelimit-unified-*` 响应头。
 *
 * Anthropic 直连时把 5 小时 / 7 天额度放在这些头里；登录 claude.ai 的 Claude
 * Code 会把它们显示在状态栏，claude-hud 一类工具也读它们。经网关后这些头没了，
 * 所以由我们按账号已知的额度补上：每个窗口一个 0–1 的占比和 Unix 秒的重置
 * 时间，与 Anthropic 的写法一致。
 *
 * 注意：Claude Code 只有在登录 claude.ai 时才读这些头；以 API key 接入网关的
 * Claude Code 会忽略它们（magpie 01e66e0f 实测）。
 */

import type { Context } from "hono"

import {
  getMutableProviderConnection,
  getProviderConnection,
} from "~/lib/provider-connections"
import { enrichQuotaDetails } from "~/lib/quota/cycles"
import { applyOAuthQuotaSnapshot } from "~/lib/quota"
import { claudeAllowance } from "~/lib/quota/fetchers/claude"
import { mergeQuotaAllowance } from "~/lib/quota/allowance"
import type { ClaudeUsagePayload } from "~/lib/quota/parsers"
import type { UsageIdentity } from "~/lib/usage"

/** 响应头里的窗口名 → 额度详情里的键。 */
const WINDOWS = [
  ["5h", "five_hour"],
  ["7d", "seven_day"],
] as const

interface StoredWindow {
  utilization?: unknown
  resets_at?: unknown
  status?: unknown
}

function windowStatus(value: unknown): string | undefined {
  return (
      value === "allowed" || value === "allowed_warning" || value === "rejected"
    ) ?
      value
    : undefined
}

/** 按账号已知的额度给出这些头；没有可用的窗口就是空对象。 */
export function claudeLimitHeaders(
  details: Record<string, unknown> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!details) return headers
  for (const [name, key] of WINDOWS) {
    const window = details[key] as StoredWindow | null | undefined
    if (
      !window
      || typeof window.utilization !== "number"
      || !Number.isFinite(window.utilization)
    )
      continue
    const reset =
      typeof window.resets_at === "string" ? Date.parse(window.resets_at) : NaN
    if (!Number.isFinite(reset)) continue
    const share = Math.min(1, Math.max(0, window.utilization))
    headers[`anthropic-ratelimit-unified-${name}-utilization`] = String(share)
    headers[`anthropic-ratelimit-unified-${name}-reset`] = String(
      Math.floor(reset / 1000),
    )
    const status = windowStatus(window.status)
    if (status) headers[`anthropic-ratelimit-unified-${name}-status`] = status
  }
  return headers
}

/** 把服务这次请求的凭据已知的额度写进响应头。 */
export function applyClaudeLimitHeaders(
  c: Context,
  identity: UsageIdentity | undefined,
): void {
  if (!identity) return
  const connection = getProviderConnection(identity.connectionId)
  const credential =
    connection?.credentials.find((item) => item.id === identity.credentialId)
    ?? connection?.credentials[0]
  for (const [name, value] of Object.entries(
    claudeLimitHeaders(credential?.quota?.details),
  ))
    c.header(name, value)
}

/** Claude Code `rate_limit_event` 的 `rate_limit_info`（宽松类型）。 */
export interface ClaudeRateLimitInfo {
  status?: unknown
  rateLimitType?: unknown
  utilization?: unknown
  resetsAt?: unknown
  unifiedWindows?: Record<
    string,
    { utilization?: unknown; resetsAt?: unknown; status?: unknown } | undefined
  >
}

/**
 * Claude Code 每轮都会报一次额度（`rate_limit_event`），比定时刷新的快照新。
 * 把它记进凭据的额度详情，下一个请求的响应头和管理面板都用上新数字。
 * 只改内存，持久化交给下一次额度刷新；事件只能判定耗尽，解除等待只认轮询。
 */
export function recordClaudeRateLimit(
  connectionId: string,
  credentialId: string,
  info: ClaudeRateLimitInfo | undefined,
): void {
  if (!info) return
  const connection = getMutableProviderConnection(connectionId)
  const credential =
    connection?.credentials.find((item) => item.id === credentialId)
    ?? connection?.credentials[0]
  if (!connection || !credential) return
  const details: Record<string, unknown> = {
    ...credential.quota?.details,
  }
  const measured: ClaudeUsagePayload = {}
  for (const [, key] of WINDOWS) {
    const representative = info.rateLimitType === key ? info : undefined
    const window = info.unifiedWindows?.[key] ?? representative
    if (!window) continue
    const utilization =
      (
        typeof window.utilization === "number"
        && Number.isFinite(window.utilization)
      ) ?
        window.utilization
      : undefined
    const reset =
      typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) ?
        new Date(window.resetsAt * 1000)
      : undefined
    const resetsAt =
      reset && Number.isFinite(reset.getTime()) ?
        reset.toISOString()
      : undefined
    if (utilization === undefined && resetsAt === undefined) continue
    measured[key] = {
      ...(utilization !== undefined ? { utilization } : {}),
      ...(resetsAt !== undefined ? { resets_at: resetsAt } : {}),
    }
    details[key] = {
      ...(details[key] as object | undefined),
      ...measured[key],
      // A fresh reading for this window supersedes its previous status, even when omitted.
      status: windowStatus(window.status ?? representative?.status),
    }
  }
  if (Object.keys(measured).length === 0) return
  const { _quotaWindows: _stale, ...plain } = details
  const snapshot = {
    ...credential.quota,
    unlimited: credential.quota?.unlimited ?? false,
    // Keep the poll's timestamp: the poll interval runs from it, and only the
    // poll reports the model-specific weekly windows.
    fetchedAt: credential.quota?.fetchedAt ?? Date.now(),
    provider: credential.quota?.provider ?? "claude",
    details: enrichQuotaDetails("claude", plain),
  }
  // Secondary events update their own allowance, never account-wide waits.
  if (credential !== connection.credentials[0]) {
    credential.quota = {
      ...snapshot,
      allowance: mergeQuotaAllowance(
        { ...claudeAllowance(measured, connection), partial: true },
        credential.quota?.allowance,
      ),
    }
    return
  }
  applyOAuthQuotaSnapshot(connection, {
    ...snapshot,
    allowance: { ...claudeAllowance(measured, connection), partial: true },
  })
}
