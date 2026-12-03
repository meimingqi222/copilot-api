/**
 * Step Plan 额度读数。
 *
 * - `QueryStepPlanRateLimit`：5 小时 / 每周窗口，以及订阅与加油包积分桶；
 * - `ListMyCreditGrants`：活动赠送的积分（每日领取的那笔）；
 * - `GetStepPlanStatus`：套餐名称与到期时间。
 *
 * 官方 UI 把活动赠额、加油包和订阅额度分开显示，并给活动赠额标「优先」。
 * 请求按 StepCode 桌面端通道出站时（见 services/stepfun/model-request），
 * 可用赠额就是优先计费池；只有待生效赠额时旁列展示。订阅/加油包按最早
 * 到期者作为积分约束池。
 */

import type { ProviderConnection } from "~/lib/provider-connections"
import type { ProviderQuotaSnapshot, QuotaWindow } from "~/lib/quota/types"
import { asNumber, asRecord, asTrimmedString } from "~/lib/json-shape"

import {
  readStepfunSession,
  resolveStepfunRegion,
  stepfunDashboardCall,
  stepfunFetchOptions,
} from "~/services/oauth/stepfun"

interface StepfunCreditBucket {
  type?: number
  creditTotal?: number
  creditResidual?: number
  nextResetAtMs?: number
  expiresAtMs?: number
}

interface StepfunGrant {
  seriesCode?: string
  name: string
  creditTotal?: number
  creditUsed?: number
  creditResidual?: number
  expireAtMs?: number
  usableNow: boolean
  nextUsableAtMs?: number
}

function epochSeconds(value: unknown): number | undefined {
  const seconds = asNumber(value)
  if (seconds === undefined || seconds <= 0) return undefined
  const ms = Math.round(seconds * 1000)
  return Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime()) ?
      ms
    : undefined
}

function positiveCount(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed !== undefined && parsed >= 0 ? parsed : undefined
}

function fraction(value: unknown): number | undefined {
  const parsed = asNumber(value)
  if (parsed === undefined || !Number.isFinite(parsed)) return undefined
  return Math.min(1, Math.max(0, parsed))
}

function creditWindow(
  buckets: ReadonlyArray<StepfunCreditBucket>,
  id: string,
): QuotaWindow | undefined {
  if (buckets.length === 0) return undefined
  let total = 0
  let remaining = 0
  let hasAmount = false
  const expiries: Array<number> = []
  const resets: Array<number> = []
  for (const bucket of buckets) {
    total += bucket.creditTotal ?? 0
    remaining += bucket.creditResidual ?? 0
    hasAmount ||=
      bucket.creditTotal !== undefined || bucket.creditResidual !== undefined
    if (bucket.expiresAtMs !== undefined) expiries.push(bucket.expiresAtMs)
    if (bucket.nextResetAtMs !== undefined) resets.push(bucket.nextResetAtMs)
  }
  if (!hasAmount) return undefined
  const expiresAtMs = expiries.length > 0 ? Math.min(...expiries) : undefined
  const resetsAtMs =
    (
      resets.length === buckets.length
      && resets.every((value) => value === resets[0])
    ) ?
      resets[0]
    : undefined
  return {
    id,
    ...(total > 0 ?
      {
        used: Math.max(0, Math.min(1, 1 - remaining / total)),
        remaining,
        total,
      }
    : { remaining }),
    unit: "credits",
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  }
}

/**
 * 活动赠额分「现在可用」与「待生效」两批展示。请求按 StepCode 桌面端通道
 * 出站后赠额就是可路由额度：有可用余额时它就是优先计费的约束池（官方
 * 也标「优先」）；只有待生效赠额时旁列展示，并带上最早生效时间。
 */
function activityCreditsWindow(
  grants: ReadonlyArray<StepfunGrant>,
  now: number,
): { window?: QuotaWindow; routable: boolean } {
  const current = grants.filter(
    (grant) => grant.expireAtMs === undefined || grant.expireAtMs > now,
  )
  if (current.length === 0) return { routable: false }
  const usable = current.filter((grant) => grant.usableNow)
  const pending = current.filter((grant) => !grant.usableNow)
  const counted = usable.length > 0 ? usable : pending
  let total = 0
  let remaining = 0
  let hasAmount = false
  const expiries: Array<number> = []
  for (const grant of counted) {
    total += grant.creditTotal ?? 0
    remaining += grant.creditResidual ?? 0
    hasAmount ||=
      grant.creditTotal !== undefined || grant.creditResidual !== undefined
    if (grant.expireAtMs !== undefined) expiries.push(grant.expireAtMs)
  }
  if (!hasAmount) return { routable: false }
  const expiresAtMs = expiries.length > 0 ? Math.min(...expiries) : undefined
  const nextUsableAt = Math.min(
    ...pending.flatMap((grant) =>
      grant.nextUsableAtMs !== undefined && grant.nextUsableAtMs > now ?
        [grant.nextUsableAtMs]
      : [],
    ),
  )
  return {
    window: {
      id: "stepfun-activity",
      ...(total > 0 ?
        {
          used: Math.max(0, Math.min(1, 1 - remaining / total)),
          remaining,
          total,
        }
      : { remaining }),
      unit: "credits",
      priority: true,
      // 只有可用批才有路由意义；待生效批旁列展示。
      aside: usable.length === 0 || remaining <= 0,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(usable.length === 0 && Number.isFinite(nextUsableAt) ?
        { resetsAtMs: nextUsableAt }
      : {}),
    },
    routable: usable.length > 0 && remaining > 0,
  }
}

/**
 * 普通 Step Plan API 的订阅额度和加油包按官方文档优先扣先到期的额度。
 */
function activePlanCreditPool(
  subscription: QuotaWindow | undefined,
  topup: QuotaWindow | undefined,
): string | undefined {
  const candidates = [topup, subscription].filter(
    (window): window is QuotaWindow => (window?.remaining ?? 0) > 0,
  )
  candidates.sort(
    (left, right) =>
      (left.expiresAtMs ?? Number.POSITIVE_INFINITY)
      - (right.expiresAtMs ?? Number.POSITIVE_INFINITY),
  )
  return candidates[0]?.id ?? subscription?.id ?? topup?.id
}

function parseBuckets(
  payload: Record<string, unknown>,
): Array<StepfunCreditBucket> {
  const credit = asRecord(
    payload.plan_credit_rate_limit ?? payload.planCreditRateLimit,
  )
  const raw = credit?.credit_buckets ?? credit?.creditBuckets
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    const bucket = asRecord(entry)
    if (!bucket) return []
    return [
      {
        type: asNumber(bucket.type),
        creditTotal: positiveCount(bucket.credit_total ?? bucket.creditTotal),
        creditResidual: positiveCount(
          bucket.credit_residual ?? bucket.creditResidual,
        ),
        nextResetAtMs: epochSeconds(bucket.next_reset_at ?? bucket.nextResetAt),
        expiresAtMs: epochSeconds(bucket.expire_at ?? bucket.expireAt),
      },
    ]
  })
}

function parseGrants(payload: Record<string, unknown>): {
  grants: Array<StepfunGrant>
  total?: { total?: number; remaining?: number }
} {
  const grants = (Array.isArray(payload.grants) ? payload.grants : []).flatMap(
    (entry) => {
      const grant = asRecord(entry)
      const name = asTrimmedString(grant?.name)
      if (!grant || !name) return []
      return [
        {
          seriesCode: asTrimmedString(grant.series_code ?? grant.seriesCode),
          name,
          creditTotal: positiveCount(grant.credit_total ?? grant.creditTotal),
          creditUsed: positiveCount(grant.credit_used ?? grant.creditUsed),
          creditResidual: positiveCount(
            grant.credit_residual ?? grant.creditResidual,
          ),
          expireAtMs: epochSeconds(grant.expire_at ?? grant.expireAt),
          usableNow: grant.usable_now === true || grant.usableNow === true,
          nextUsableAtMs: epochSeconds(
            grant.next_usable_at ?? grant.nextUsableAt,
          ),
        },
      ]
    },
  )
  const total = asRecord(payload.total)
  return {
    grants,
    total:
      total ?
        {
          total: positiveCount(total.credit_total ?? total.creditTotal),
          remaining: positiveCount(
            total.credit_residual ?? total.creditResidual,
          ),
        }
      : undefined,
  }
}

function fiveHourWindow(
  payload: Record<string, unknown>,
): QuotaWindow | undefined {
  const left = fraction(
    payload.five_hour_usage_left_rate ?? payload.fiveHourUsageLeftRate,
  )
  const resetsAtMs = epochSeconds(
    payload.five_hour_usage_reset_time ?? payload.fiveHourUsageResetTime,
  )
  if (left === undefined || resetsAtMs === undefined) return undefined
  return {
    id: "five-hour",
    used: 1 - left,
    unit: "percent",
    spanMs: 5 * 60 * 60 * 1000,
    resetsAtMs,
  }
}

function weeklyWindow(
  payload: Record<string, unknown>,
): QuotaWindow | undefined {
  const left = fraction(
    payload.weekly_usage_left_rate ?? payload.weeklyUsageLeftRate,
  )
  const resetsAtMs = epochSeconds(
    payload.weekly_usage_reset_time ?? payload.weeklyUsageResetTime,
  )
  if (left === undefined || resetsAtMs === undefined) return undefined
  return {
    id: "weekly",
    used: 1 - left,
    unit: "percent",
    spanMs: 7 * 24 * 60 * 60 * 1000,
    resetsAtMs,
  }
}

export async function fetchStepfunQuota(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const fetchedAt = Date.now()
  const region = resolveStepfunRegion(connection)
  const session = readStepfunSession(connection)
  if (!session) {
    return {
      fetchedAt,
      unlimited: false,
      provider: "stepfun",
      allowance: { state: "unknown", windows: [] },
      details: {
        stepfun: {
          region,
          session: "missing",
        },
      },
    }
  }

  const options = stepfunFetchOptions(connection, signal)
  const call = (method: string) =>
    stepfunDashboardCall(connection, method, {}, options).catch((error) => {
      if (error instanceof Error) throw error
      throw new Error(String(error))
    })

  const results = await Promise.allSettled([
    call("GetStepPlanStatus"),
    call("QueryStepPlanRateLimit"),
    call("ListMyCreditGrants"),
    call("QueryAccountBalance"),
  ])
  const [statusResult, rateResult, grantsResult, balanceResult] = results
  const errors: Array<string> = []
  for (const result of results) {
    if (result.status === "rejected") {
      errors.push(
        result.reason instanceof Error ?
          result.reason.message
        : String(result.reason),
      )
    }
  }
  const status = statusResult.status === "fulfilled" ? statusResult.value : {}
  const rate = rateResult.status === "fulfilled" ? rateResult.value : {}
  const grantsPayload =
    grantsResult.status === "fulfilled" ? grantsResult.value : {}
  const balance =
    balanceResult.status === "fulfilled" ? balanceResult.value : undefined

  const subscription = asRecord(status.subscription)
  const subscribed =
    subscription !== undefined && Object.keys(subscription).length > 0
  const planName =
    asTrimmedString(subscription?.name)
    ?? asTrimmedString(asRecord(status.plan_definition)?.name)
  const planExpiresAtMs = epochSeconds(subscription?.expired_at)
  const autoRenew = subscription?.auto_renew === true
  const planDefinition = asRecord(status.plan_definition)
  const supportModels =
    Array.isArray(planDefinition?.support_models) ?
      (planDefinition.support_models as Array<unknown>).filter(
        (value): value is string => typeof value === "string",
      )
    : []

  const buckets = parseBuckets(rate)
  const { grants, total } = parseGrants(grantsPayload)
  const windows: Array<QuotaWindow> = []
  const fiveHour = fiveHourWindow(rate)
  if (fiveHour) windows.push(fiveHour)
  const weekly = weeklyWindow(rate)
  if (weekly) windows.push(weekly)
  const activity = activityCreditsWindow(grants, Date.now())
  const subscriptionWindow = creditWindow(
    buckets.filter((bucket) => bucket.type === 1),
    "stepfun-subscription",
  )
  const topup = creditWindow(
    buckets.filter((bucket) => bucket.type === 2),
    "stepfun-topup",
  )
  if (activity.window) windows.push(activity.window)
  if (topup) windows.push(topup)
  if (subscriptionWindow) windows.push(subscriptionWindow)
  // 官方给活动赠额标「优先」：有可用赠额时它就是被先扣的约束池，否则按
  // 最早到期挑订阅/加油包。活动窗口自己已按可用批标了 aside。
  const activeId =
    activity.routable ? "stepfun-activity" : (
      activePlanCreditPool(subscriptionWindow, topup)
    )
  for (const window of windows) {
    if (window.unit !== "credits" || window.id === "stepfun-activity") {
      continue
    }
    window.aside = window.id !== activeId
  }
  // 桌面端通道下活动赠额可路由；只有待生效赠额时仍按无可用额度处理。
  // 已订阅但额度查询失败时保留 unknown，避免误判为耗尽。
  const hasPlanCredit =
    subscriptionWindow !== undefined || topup !== undefined || activity.routable
  const allowanceState =
    hasPlanCredit ? "known"
    : subscribed ? "unknown"
    : "not-included"

  return {
    fetchedAt,
    unlimited: false,
    provider: "stepfun",
    allowance: { state: allowanceState, windows },
    details: {
      stepfun: {
        region,
        subscribed,
        ...(planName ? { planName } : {}),
        ...(planExpiresAtMs !== undefined ? { planExpiresAtMs } : {}),
        autoRenew,
        ...(supportModels.length > 0 ? { supportModels } : {}),
        creditBuckets: buckets,
        grants,
        ...(total ? { total } : {}),
        ...(balance ?
          {
            balanceCents: asNumber(balance.balance),
            costMonthCents: asNumber(balance.cost_month),
            costYesterdayCents: asNumber(balance.cost_yesterday),
          }
        : {}),
        campaign: connection.metadata?.stepfunCampaign,
        ...(errors.length > 0 ? { errors } : {}),
      },
    },
  }
}
