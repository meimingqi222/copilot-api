/**
 * Fireworks Nexus 额度：`GET /v1/accounts/{a}/users/{u}/nexusPlanUsage`。
 *
 * 响应里的 `rollingWindow`（5 小时窗口）与 `monthly`（月度套餐）各带
 * `usedPercent`（0–100，可略超 100）与 `startTime` / `endTime`。两者都按
 * 已用比例成为约束窗口；没测到时 `allowance.state` 为 `unknown`。
 */
import type { ProviderConnection } from "~/lib/provider-connections"
import {
  getConnectionProxyUrl,
  getCredentialContextString,
} from "~/lib/provider-connections"
import { asNumber, asRecord } from "~/lib/json-shape"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"
import {
  fetchFireworksNexusPlanUsage,
  resolveFireworksNexusUser,
  verifyFireworksNexusKey,
  type FireworksNexusPlanUsage,
} from "~/services/fireworks-nexus/client"

const FIVE_HOURS_MS = 5 * 60 * 60_000
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000

function timeMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function usedShare(
  window: Record<string, unknown> | undefined,
): number | undefined {
  const percent = asNumber(window?.usedPercent)
  if (percent === undefined) return undefined
  return Math.min(1, Math.max(0, percent / 100))
}

export function fireworksNexusQuotaWindows(raw: unknown): Array<QuotaWindow> {
  const usage = asRecord(raw) as FireworksNexusPlanUsage | undefined
  const windows: Array<QuotaWindow> = []
  const add = (
    id: string,
    window: Record<string, unknown> | undefined,
    spanMs: number,
  ) => {
    const used = usedShare(window)
    if (used === undefined) return
    const end = timeMs(window?.endTime)
    const start = timeMs(window?.startTime)
    windows.push({
      id,
      used,
      unit: "percent",
      spanMs:
        start !== undefined && end !== undefined && end > start ?
          end - start
        : spanMs,
      ...(end !== undefined && { resetsAtMs: end }),
    })
  }
  add("5h", asRecord(usage?.rollingWindow), FIVE_HOURS_MS)
  add("monthly", asRecord(usage?.monthly), THIRTY_DAYS_MS)
  return windows
}

export async function fetchFireworksNexusQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const key = connection.credentials[0]?.value
  if (!key) throw new Error("Fireworks Nexus account has no API key")
  const options = {
    proxyUrl: getConnectionProxyUrl(connection),
    signal: signal ?? AbortSignal.timeout(15_000),
  }
  let userResource = getCredentialContextString(connection, "nexusUser")
  let usage: FireworksNexusPlanUsage | undefined
  if (userResource) {
    try {
      usage = await fetchFireworksNexusPlanUsage(key, userResource, options)
    } catch {
      // A stale stored user resource falls back to resolving the key again.
      userResource = undefined
    }
  }
  if (!userResource) {
    const identity = await verifyFireworksNexusKey(key, options)
    userResource = await resolveFireworksNexusUser(key, identity, options)
    if (userResource) {
      usage = await fetchFireworksNexusPlanUsage(key, userResource, options)
    }
  }
  const windows = fireworksNexusQuotaWindows(usage)
  return {
    fetchedAt: Date.now(),
    provider: "fireworks-nexus",
    unlimited: false,
    allowance: {
      state: windows.length > 0 ? "known" : "unknown",
      windows,
    },
    details: { fireworksNexus: usage ?? {} },
  }
}
