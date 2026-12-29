/**
 * Kiro quota: `Get-Usage-Limits` (or the API key's control-plane
 * `GetUsageLimits`) for the month's credits, free trial, bonuses, overage,
 * and an Identity Center account's two credit regions.
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import { getConnectionProxyUrl } from "~/lib/provider-connections"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"

import {
  markKiroRegionOverage,
  markKiroRegionSpent,
  resolveKiroAuth,
} from "~/services/kiro/account"
import { kiroStoredFromConnection } from "~/services/kiro/auth"
import {
  KIRO_CREDIT_REGIONS,
  kiroFirstProfile,
  kiroTwoRegions,
} from "~/services/kiro/constants"
import { kiroProfilesOf, kiroUsageLimits } from "~/services/kiro/http"
import {
  kiroRegionsUsage,
  readKiroUsage,
  type KiroRegionRead,
  type KiroUsageWindow,
} from "~/services/kiro/usage"
import type { KiroFetchOptions } from "~/services/kiro/types"

interface QuotaMapContext {
  hasOverage: boolean
}

const clamp = (value: number): number => Math.min(1, Math.max(0, value))

function regionSuffix(
  name: string,
): { base: string; region: string } | undefined {
  const match = /^(.*) \(([a-z0-9-]+)\)$/.exec(name)
  if (!match) return undefined
  return { base: match[1]!, region: match[2]! }
}

function toQuotaWindow(
  window: KiroUsageWindow,
  index: number,
  context: QuotaMapContext,
): QuotaWindow | undefined {
  if (window.amount === undefined && window.limit === undefined)
    return undefined
  const total =
    typeof window.limit === "number" && window.limit > 0 ?
      window.limit
    : undefined
  const remaining =
    typeof window.amount === "number" && total !== undefined ?
      Math.max(0, total - window.amount)
    : undefined
  const used = clamp(window.used / 100)
  const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN
  const expiresAtMs = window.runsOutAt ? Date.parse(window.runsOutAt) : NaN
  const region = regionSuffix(window.name)
  let id: string
  if (window.name === "Free trial") id = "free-trial"
  else if (window.name === "Credits + overage") id = "credits-overage"
  else if (window.runsOutAt || /bonus/i.test(window.name)) {
    id = `bonus-${index}`
  } else if (region) {
    id =
      region.base.startsWith("Overage") ?
        `overage-${region.region}`
      : `credits-${region.region}`
  } else if (window.name === "Overage") {
    id = "overage"
  } else if (window.aside && context.hasOverage) {
    id = "plan-credits"
  } else {
    id = "monthly"
  }
  return {
    id,
    used,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(total !== undefined ? { total } : {}),
    unit: "credits",
    ...(window.span ? { spanMs: window.span * 1000 } : {}),
    ...(Number.isFinite(resetsAtMs) && resetsAtMs > 0 ? { resetsAtMs } : {}),
    ...(Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? { expiresAtMs } : {}),
    ...(window.aside ? { aside: true } : {}),
  }
}

function windowsFromUsage(
  windows: Array<KiroUsageWindow>,
  context: QuotaMapContext,
): Array<QuotaWindow> {
  return windows
    .map((window, index) => toQuotaWindow(window, index, context))
    .filter((window): window is QuotaWindow => window !== undefined)
}

export async function fetchKiroQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const credential = connection.credentials[0]
  if (!credential) throw new Error("Kiro connection has no credential")
  const options: KiroFetchOptions = {
    signal,
    proxyUrl: getConnectionProxyUrl(connection),
  }
  const auth = await resolveKiroAuth(connection, credential, { signal })
  const stored = kiroStoredFromConnection(connection)
  const dual = kiroTwoRegions(stored.method, stored.builderID)
  let plan = ""
  let user = ""
  let regions: Array<{
    region: string
    full: boolean
    overage: boolean
    resetsAt: number
  }> = []
  let missing: Array<string> = []
  let windows: Array<QuotaWindow> = []

  if (dual) {
    let profiles = auth.profiles ?? stored.profiles ?? {}
    if (Object.keys(profiles).length === 0) {
      try {
        profiles = await kiroProfilesOf(
          { ...stored, access: auth.token },
          options,
        )
        if (Object.keys(profiles).length > 0) {
          const live = connection
          const primary = kiroFirstProfile(profiles)
          if (primary) {
            // Context is updated by the next quota refresh persist path.
            const context = live.credentials[0]?.context
            if (context) {
              context.profileArn = primary
              context.profileArnUsEast1 = profiles["us-east-1"] ?? ""
              context.profileArnEuCentral1 = profiles["eu-central-1"] ?? ""
            }
          }
        }
      } catch {
        // fall back to single region reads
      }
    }
    const reads: Array<KiroRegionRead> = await Promise.all(
      KIRO_CREDIT_REGIONS.map(async (region) => {
        const profile = profiles[region]
        if (!profile) return { region, missing: true }
        try {
          return {
            region,
            l: await kiroUsageLimits(
              { ...auth, region, profile },
              true,
              options,
            ),
          }
        } catch (error) {
          return { region, error }
        }
      }),
    )
    const turned = reads.filter(
      (read) =>
        read.error instanceof Error
        && (read.error as { status?: number }).status === 403,
    )
    if (turned.length > 0) {
      try {
        const renewed = await resolveKiroAuth(connection, credential, {
          forceRefresh: true,
          failedAccessToken: auth.token,
          signal,
        })
        for (const read of turned) {
          const profile = profiles[read.region]
          if (!profile) continue
          try {
            read.l = await kiroUsageLimits(
              { ...renewed, region: read.region, profile },
              true,
              options,
            )
            delete read.error
          } catch (error) {
            read.error = error
          }
        }
      } catch {
        // keep the failed reads
      }
    }
    if (reads.every((read) => read.error || !read.l)) {
      const firstError = reads.find((read) => read.error)?.error
      throw firstError instanceof Error ? firstError : (
          new Error("Kiro read no credits")
        )
    }
    const result = kiroRegionsUsage(reads, Date.now())
    plan = result.usage.plan
    user = result.usage.user ?? ""
    regions = result.regions
    missing = result.missing
    if (auth.key) {
      for (const region of result.regions) {
        markKiroRegionSpent(
          auth.key,
          region.region,
          region.full ? region.resetsAt : -1,
        )
        markKiroRegionOverage(auth.key, region.region, region.overage)
      }
    }
    const hasOverage = result.usage.windows.some(
      (window) =>
        window.name === "Overage" || window.name === "Credits + overage",
    )
    windows = windowsFromUsage(result.usage.windows, { hasOverage })
  } else {
    const limits = await kiroUsageLimits(auth, true, options)
    const read = readKiroUsage(limits, Date.now())
    plan = read.usage.plan
    user = read.usage.user ?? ""
    const hasOverage = read.usage.windows.some(
      (window) => window.name === "Overage",
    )
    windows = windowsFromUsage(read.usage.windows, { hasOverage })
  }

  if (user && stored.loginProvider) {
    user = `${user} (${stored.loginProvider})`
  }
  return {
    fetchedAt: Date.now(),
    provider: "kiro",
    unlimited: false,
    allowance: {
      state: windows.length > 0 ? "known" : "unknown",
      windows,
    },
    details: {
      kiro: {
        ...(plan ? { plan } : {}),
        ...(user ? { user } : {}),
        ...(regions.length > 0 ? { regions } : {}),
        ...(missing.length > 0 ? { missing } : {}),
      },
    },
  }
}
