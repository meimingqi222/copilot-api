/**
 * Croli 额度：`GET ds.croli.net/credits/v1/account/balance`（Bearer JWT）。
 *
 * 返回积分余额 `balance` 和每日免费额度 `trial`。聊天先用免费额度，用完再
 * 扣积分，所以只有两者都为 0 才算耗尽：免费额度还有时积分窗口不参与路由，
 * 免费额度用完但还有积分时免费窗口不参与路由。
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import { asNumber, asRecord } from "~/lib/json-shape"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"
import { fetchCroliBalance } from "~/services/croli/client"

function timeMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

export function croliQuotaWindows(raw: unknown): Array<QuotaWindow> {
  const body = asRecord(raw) ?? {}
  const balance = asNumber(body.balance)
  const trial = asRecord(body.trial)
  const limit = asNumber(trial?.dailyLimitCredits)
  const remaining =
    asNumber(trial?.remainingCredits)
    ?? (limit !== undefined ?
      limit - (asNumber(trial?.usedCredits) ?? 0)
    : undefined)
  const windows: Array<QuotaWindow> = []
  const hasTrial = trial?.active === true && remaining !== undefined
  if (hasTrial) {
    windows.push({
      id: "daily-pool",
      remaining: Math.max(0, remaining),
      ...(limit !== undefined && limit > 0 ? { total: limit } : {}),
      unit: "credits",
      resetsAtMs: timeMs(trial.nextResetAt),
      expiresAtMs: timeMs(trial.endsAt),
      ...(remaining <= 0 && (balance ?? 0) > 0 ? { aside: true } : {}),
    })
  }
  if (balance !== undefined) {
    windows.push({
      id: "credits",
      remaining: Math.max(0, balance),
      unit: "credits",
      ...(hasTrial && remaining > 0 ? { aside: true } : {}),
    })
  }
  return windows
}

export async function fetchCroliQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const token = connection.credentials[0]?.value
  if (!token) throw new Error("Croli sign-in has no access token")
  const raw = await fetchCroliBalance(token, {
    proxyUrl: getConnectionProxyUrl(connection),
    signal,
  })
  const windows = croliQuotaWindows(raw)
  return {
    fetchedAt: Date.now(),
    provider: "croli",
    unlimited: false,
    allowance: { state: windows.length ? "known" : "unknown", windows },
    details: { croli: raw },
  }
}
