/**
 * OMP Pass (Stencil Cloud) 的额度读取。
 *
 * Cloud 的 `GET /v1/usage` 给出套餐和两个滚动窗口：5 小时（`rolling5h`）
 * 和周（`weekly7d`），每个窗口带 `usedFraction`（已用比例）和 `resetsAt`
 * （重置时刻，unix 秒或毫秒）。
 *
 * 这里只把**上游明确给出的**窗口写成额度：`usedFraction` 缺失就是未知，
 * 不补成 0；`state: "exhausted"` 时按已用满记。套餐不含额度（`exempt`）时
 * 标记为不限量，而不是「已用 0」。
 */

import type { ProviderQuotaSnapshot } from "~/lib/quota/types"
import type { QuotaAllowance, QuotaWindow } from "~/lib/quota/types"
import type { ProviderConnection } from "~/lib/provider-connections"

import { getConnectionProvider } from "~/lib/provider-connections"
import { fetchWithConnectionProxy } from "~/lib/quota/upstream-proxy"
import {
  ompPassClientIdentity,
  OMP_PASS_API_BASE_URL,
} from "~/services/oauth/omp-pass"

interface OmpPassUsageWindow {
  usedFraction?: unknown
  state?: unknown
  resetsAt?: unknown
}

interface OmpPassUsageBody {
  plan?: {
    name?: unknown
    status?: unknown
    exempt?: unknown
    launchGrantActive?: unknown
  }
  windows?: {
    rolling5h?: OmpPassUsageWindow
    weekly7d?: OmpPassUsageWindow
  }
  resets?: {
    available?: unknown
    credits?: Array<{ expiresAt?: unknown }>
  }
}

const WINDOWS: Array<{
  key: "rolling5h" | "weekly7d"
  id: string
  spanMs: number
}> = [
  { key: "rolling5h", id: "five-hour", spanMs: 5 * 3_600_000 },
  { key: "weekly7d", id: "weekly", spanMs: 7 * 24 * 3_600_000 },
]

/**
 * Cloud 的时间戳：unix 秒或毫秒。
 *
 * 小于 1e12 的是秒（1e12 毫秒是 2001 年，秒要到 33658 年才那么大）。
 */
function whenMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return undefined
  return value < 1e12 ? value * 1000 : value
}

function usedFractionOf(window: OmpPassUsageWindow): number | undefined {
  const used = window.usedFraction
  if (typeof used !== "number" || !Number.isFinite(used)) return undefined
  return Math.max(0, Math.min(1, used))
}

/**
 * The pass allowance.
 *
 * The 5-hour and weekly windows belong to the **paid pass**. The free pool
 * is metered separately upstream and Cloud does not report it here at all:
 * an account without a pass answers `plan.status: "none"` and carries no
 * windows, and a real request to a free model on such an account succeeds
 * (verified against Cloud).
 *
 * So the two pools are kept apart. The pass windows are scoped to the paid
 * models, and the free models get their own unlimited window scoped to them.
 * A depleted pass therefore holds back the paid models and never the free
 * ones, and a free-only account still reads as available instead of being
 * taken out of routing.
 */
export function ompPassAllowance(
  body: OmpPassUsageBody,
  pools: { paid: ReadonlyArray<string>; free: ReadonlyArray<string> } = {
    paid: [],
    free: [],
  },
): QuotaAllowance {
  const plan = body.plan ?? {}
  const exempt = plan.exempt === true
  const windows: Array<QuotaWindow> = []
  for (const entry of WINDOWS) {
    const window = body.windows?.[entry.key]
    if (!window) continue
    let used = usedFractionOf(window)
    if (window.state === "exhausted") used = Math.max(used ?? 0, 1)
    const resetsAtMs = whenMs(window.resetsAt)
    windows.push({
      id: entry.id,
      unit: "percent",
      spanMs: entry.spanMs,
      ...(used !== undefined ? { used } : {}),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      // Only the paid models spend this allowance. An empty list matches no
      // model at all, which is right for an account that has no paid model:
      // its free models must not inherit the pass windows.
      scope: { models: [...pools.paid] },
    })
  }
  // The free pool is not metered by the pass. It is reported as its own
  // unlimited window so that a free model reads as available while the pass
  // windows stay scoped to the paid models.
  if (pools.free.length > 0) {
    windows.push({
      id: "free-pool",
      unit: "percent",
      unlimited: true,
      scope: { models: [...pools.free] },
    })
  }
  return {
    state:
      exempt ? "unlimited"
      : windows.length > 0 ? "known"
      : "unknown",
    windows,
  }
}

/**
 * The connection's models, split by the pool that meters them.
 *
 * Cloud's roster marks each row's pool (`poolTier`: `free` or `included`),
 * and the discovery keeps that on the model mapping. The free pool is not
 * part of the pass allowance; the paid one is.
 */
function modelPoolsOf(connection: ProviderConnection): {
  paid: Array<string>
  free: Array<string>
} {
  const paid: Array<string> = []
  const free: Array<string> = []
  for (const model of connection.models ?? []) {
    const id = model.upstreamId
    if (typeof id !== "string" || !id) continue
    if (model.metadata?.poolTier === "free") free.push(id)
    else paid.push(id)
  }
  return { paid, free }
}

export async function fetchOmpPassQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  if (getConnectionProvider(connection) !== "omp-pass") {
    throw new Error("fetchOmpPassQuota requires an OMP Pass connection")
  }
  const credential = connection.credentials.at(0)
  const token = credential?.value
  if (!token) {
    throw new Error(
      "OMP Pass usage is unavailable: the saved sign-in is incomplete — sign in again",
    )
  }
  const response = await fetchWithConnectionProxy(
    connection,
    `${OMP_PASS_API_BASE_URL}/usage`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "X-Stencil-Client": ompPassClientIdentity(),
      },
      signal,
    },
  )
  if (!response.ok) {
    throw new Error(`OMP Pass usage request failed (HTTP ${response.status})`)
  }
  const body = (await response.json()) as OmpPassUsageBody
  const allowance = ompPassAllowance(body, modelPoolsOf(connection))
  const plan = body.plan ?? {}
  const resets = body.resets
  return {
    fetchedAt: Date.now(),
    provider: "omp-pass",
    unlimited: allowance.state === "unlimited",
    allowance,
    details: {
      "omp-pass": {
        plan:
          plan.status === "none" ? "No plan"
          : typeof plan.name === "string" ? plan.name
          : undefined,
        planStatus: plan.status,
        launchGrantActive: plan.launchGrantActive === true,
        bankedResets:
          typeof resets?.available === "number" ? resets.available : undefined,
      },
    },
  }
}
