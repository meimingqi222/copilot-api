/**
 * Gemini App quota: `RobinService/GetUsageInfo` over the App's gRPC channel.
 *
 * Google reports each window's used share and when it rolls over. A live
 * Pro account returned "Current usage" (the 5-hour window) and
 * "Weekly limit". Other rows keep Google's title as their id.
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"
import { fetchGeminiAppUsage } from "~/services/gemini-app/transport"
import type { GeminiAppUsageRow } from "~/services/gemini-app/wire"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"

const WINDOW_IDS: Record<string, string> = {
  "current usage": "five-hour",
  "weekly limit": "weekly",
}

export function geminiAppQuotaWindows(
  rows: Array<GeminiAppUsageRow>,
): Array<QuotaWindow> {
  const rank = (title: string): number => {
    const key = title.trim().toLowerCase()
    return (
      key === "current usage" ? 0
      : key === "weekly limit" ? 1
      : 2
    )
  }
  return rows
    .filter((row) => row.used !== undefined)
    .map((row, index) => ({ row, index, rank: rank(row.title) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ row }) => ({
      id: WINDOW_IDS[row.title.trim().toLowerCase()] ?? row.title.trim(),
      used: row.used!,
      unit: "percent" as const,
      ...(row.refreshesAtMs ? { resetsAtMs: row.refreshesAtMs } : {}),
    }))
}

export async function fetchGeminiAppQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const credential = connection.credentials[0]
  const token =
    credential
    && (await ensureOAuthConnectionAccessToken(connection, credential))
  if (!token) throw new Error("Gemini App sign-in has no access token")
  const rows = await fetchGeminiAppUsage({
    token,
    proxyUrl: getConnectionProxyUrl(connection),
    signal,
  })
  const windows = geminiAppQuotaWindows(rows)
  const snapshot: ProviderQuotaSnapshot = {
    fetchedAt: Date.now(),
    provider: "gemini-app",
    unlimited: false,
    allowance: { state: windows.length ? "known" : "unknown", windows },
    details: { geminiApp: { rows } },
  }
  if (!windows.length) return snapshot
  const remaining = Math.min(...windows.map((w) => 100 * (1 - w.used!)))
  return {
    ...snapshot,
    premiumInteractionsRemaining: Math.round(remaining),
    premiumInteractionsTotal: 100,
  }
}
