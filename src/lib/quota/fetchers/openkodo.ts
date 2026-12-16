/**
 * OpenKodo 额度：`GET /api/plugin/usage`（Bearer `ok_live_` key）。
 *
 * 套餐不是可按任意模型换算的余额，所以 5 小时、7 天和套餐周期都按已用比例
 * 给出（`*_used_pct`，0–100；缺失时用 micros 用量/上限回退）。5h/7d 是从套餐
 * 起点算起的固定块，`resets_*_at` 缺失时用旧字段 `oldest_*` + 窗口长度。
 * 每模型的 5 小时请求上限是计数，单独成窗并只匹配该模型。
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import { asNumber, asRecord } from "~/lib/json-shape"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"
import { fetchOpenKodoUsage } from "~/services/openkodo/client"

const FIVE_HOURS_MS = 5 * 60 * 60_000
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000
const PLAN_SPAN_MS = 30 * 24 * 60 * 60_000

/** ISO strings or epoch seconds/milliseconds. */
function timeMs(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined
  const n = asNumber(value)
  if (
    n !== undefined
    && (typeof value === "number" || /^\d+$/.test(String(value).trim()))
  ) {
    if (n <= 0) return undefined
    return n < 1e12 ? n * 1000 : n
  }
  if (typeof value !== "string") return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).getUTCFullYear() > 1 ?
      ms
    : undefined
}

function share(
  body: Record<string, unknown>,
  pctField: string,
  used: unknown,
  limit: unknown,
): number | undefined {
  const pct = asNumber(body[pctField])
  if (pct !== undefined) return Math.min(1, Math.max(0, pct / 100))
  const total = asNumber(limit) ?? 0
  if (total <= 0) return undefined
  return Math.min(1, Math.max(0, (asNumber(used) ?? 0) / total))
}

function blockReset(
  resets: unknown,
  start: unknown,
  spanMs: number,
): number | undefined {
  const reset = timeMs(resets)
  if (reset !== undefined) return reset
  const begin = timeMs(start)
  return begin === undefined ? undefined : begin + spanMs
}

export function openKodoQuotaWindows(raw: unknown): Array<QuotaWindow> {
  const d = asRecord(raw) ?? {}
  const windows: Array<QuotaWindow> = []
  const add = (
    id: string,
    used: number | undefined,
    spanMs: number,
    resetsAtMs: number | undefined,
  ) => {
    if (used === undefined) return
    windows.push({
      id,
      used,
      unit: "percent",
      spanMs,
      ...(resetsAtMs !== undefined && { resetsAtMs }),
    })
  }
  add(
    "5h",
    share(d, "window_5h_used_pct", d.cost_5h_micros, d.credits_per_5h_micros),
    FIVE_HOURS_MS,
    blockReset(d.resets_5h_at, d.oldest_5h, FIVE_HOURS_MS),
  )
  add(
    "7d",
    share(d, "window_7d_used_pct", d.cost_7d_micros, d.credits_per_week_micros),
    SEVEN_DAYS_MS,
    blockReset(d.resets_7d_at, d.oldest_7d, SEVEN_DAYS_MS),
  )
  const included = asNumber(d.credits_included_micros) ?? 0
  add(
    "monthly",
    share(
      d,
      "plan_used_pct",
      included - (asNumber(d.credits_remaining_micros) ?? 0),
      included,
    ),
    PLAN_SPAN_MS,
    timeMs(d.period_end),
  )

  const modelWindow = asRecord(d.model_window)
  const limit = asNumber(modelWindow?.limit ?? d.requests_limit_5h) ?? 0
  if (limit > 0) {
    const used = Math.max(0, asNumber(modelWindow?.used ?? d.requests_5h) ?? 0)
    const model =
      typeof modelWindow?.model === "string" && modelWindow.model.trim() ?
        modelWindow.model.trim()
      : undefined
    windows.push({
      id: "requests-5h",
      used: Math.min(1, used / limit),
      remaining: Math.max(0, limit - used),
      total: limit,
      unit: "requests",
      spanMs: FIVE_HOURS_MS,
      // Without a model name the cap's pool is unknown; keep it off routing.
      ...(model ? { scope: { models: [model] } } : { aside: true }),
    })
  }
  return windows
}

export async function fetchOpenKodoQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const key = connection.credentials[0]?.value
  if (!key) throw new Error("OpenKodo account has no API key")
  const raw = await fetchOpenKodoUsage(key, {
    proxyUrl: getConnectionProxyUrl(connection),
    signal,
  })
  const windows = openKodoQuotaWindows(raw)
  return {
    fetchedAt: Date.now(),
    provider: "openkodo",
    unlimited: false,
    allowance: { state: windows.length ? "known" : "unknown", windows },
    details: { openkodo: raw },
  }
}
