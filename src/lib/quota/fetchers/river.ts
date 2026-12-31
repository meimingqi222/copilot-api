/**
 * River 托管账号的滚动用量限制：`GET /river-pilot/v1/account/limits`
 * （Bearer 会话 token），服务端只回百分比窗口，不含金额：
 * `{ windows: [{ id, label, used_percent, remaining_percent, resets_at?,
 * window_seconds? }], checked_at? }`。无窗口的账号回空数组，
 * 服务未开通则 404——两者都读作 unknown，不猜测。
 */

import { asNumber } from "~/lib/json-shape"
import {
  getConnectionProvider,
  getConnectionProxyUrl,
} from "~/lib/provider-connections"
import type { ProviderConnection } from "~/lib/provider-connections"
import type {
  ProviderQuotaSnapshot,
  QuotaAllowance,
  QuotaWindow,
} from "~/lib/quota/types"
import { oauthFetch } from "~/services/oauth/fetch"
import { ensureOAuthConnectionAccessToken } from "~/services/oauth/ensure-access-token"
import { riverBuildOf } from "~/services/oauth/river"
import { RIVER_LIMITS_URL, riverUserAgent } from "~/services/river/constants"

interface RiverLimitWindow {
  id?: unknown
  label?: unknown
  used_percent?: unknown
  remaining_percent?: unknown
  resets_at?: unknown
  window_seconds?: unknown
}

export function riverAllowance(payload: {
  windows?: Array<RiverLimitWindow>
}): QuotaAllowance {
  const windows: Array<QuotaWindow> = []
  for (const [index, item] of (payload.windows ?? []).entries()) {
    const usedPercent = asNumber(item.used_percent)
    const remainingPercent = asNumber(item.remaining_percent)
    const resetsAt =
      typeof item.resets_at === "string" ?
        Date.parse(item.resets_at)
      : undefined
    const spanSeconds = asNumber(item.window_seconds)
    const id =
      typeof item.id === "string" && item.id ? item.id : `window-${index}`
    windows.push({
      id,
      unit: "percent",
      ...(usedPercent !== undefined ?
        { used: Math.max(0, Math.min(1, usedPercent / 100)) }
      : remainingPercent !== undefined ?
        { used: Math.max(0, Math.min(1, 1 - remainingPercent / 100)) }
      : {}),
      ...(spanSeconds !== undefined && spanSeconds > 0 ?
        { spanMs: spanSeconds * 1000 }
      : {}),
      ...(resetsAt !== undefined && Number.isFinite(resetsAt) ?
        { resetsAtMs: resetsAt }
      : {}),
    })
  }
  const known = windows.some((w) => w.used !== undefined)
  return { state: known ? "known" : "unknown", windows }
}

export async function fetchRiverQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  if (getConnectionProvider(connection) !== "river") {
    throw new Error("fetchRiverQuota requires a River OAuth connection")
  }
  const credential = connection.credentials[0]
  const accessToken =
    credential ?
      await ensureOAuthConnectionAccessToken(connection, credential)
    : undefined
  if (!accessToken) {
    return {
      fetchedAt: Date.now(),
      allowance: { state: "unknown", windows: [] },
      provider: "river",
      unlimited: false,
    }
  }
  const response = await oauthFetch(
    RIVER_LIMITS_URL,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "User-Agent": riverUserAgent(riverBuildOf(connection)),
      },
      signal,
    },
    { proxyUrl: getConnectionProxyUrl(connection) },
  ).catch(() => undefined)
  if (!response || !response.ok) {
    return {
      fetchedAt: Date.now(),
      allowance: { state: "unknown", windows: [] },
      provider: "river",
      unlimited: false,
    }
  }
  const payload = (await response.json()) as {
    windows?: Array<RiverLimitWindow>
  }
  return {
    fetchedAt: Date.now(),
    allowance: riverAllowance(payload),
    provider: "river",
    unlimited: false,
    details: { windows: payload.windows ?? [] },
  }
}
