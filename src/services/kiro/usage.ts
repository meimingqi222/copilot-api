import { asNumber, asRecord } from "~/lib/json-shape"

import { kiroPlanName } from "./constants"

export interface KiroUsageWindow {
  name: string
  /** Percent used (0..100+), as Kiro reports it. */
  used: number
  display: string
  amount?: number
  limit?: number
  unit?: string
  resetsAt?: string
  /** Window span in seconds. */
  span?: number
  aside?: boolean
  credits?: boolean
  runsOutAt?: string
  runsOut?: number
}

export interface KiroUsageRead {
  usage: {
    plan: string
    user?: string
    windows: Array<KiroUsageWindow>
  }
  plan?: KiroUsageWindow
  stop?: KiroUsageWindow
}

export interface KiroRegionRead {
  region: string
  l?: Record<string, unknown>
  error?: unknown
  missing?: boolean
}

export interface KiroRegionStateSummary {
  region: string
  full: boolean
  overage: boolean
  resetsAt: number
}

export interface KiroRegionsUsage {
  usage: {
    plan: string
    user?: string
    windows: Array<KiroUsageWindow>
  }
  regions: Array<KiroRegionStateSummary>
  missing: Array<string>
}

const BONUS_GONE = new Set(["EXPIRED", "REVOKED", "CANCELLED", "CANCELED"])
const BONUS_KNOWN = new Set(["ACTIVE", "EXHAUSTED"])
const ON_BONUS = { aside: true, credits: true }
const REMIND_SHARE = 80

const num = (value: unknown): number => asNumber(value) ?? 0

/** Go's %g, as the Kiro card displays limits. */
function goG(x: number): string {
  const [mantissa, exponent] = x.toExponential().split("e")
  const exp = Number(exponent)
  if (exp < -4 || exp >= 6) {
    return `${mantissa}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`
  }
  return String(x)
}

const count = (used: number, limit: number): string =>
  `${used.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")} / ${goG(limit)}`

const at = (secs: number): string | undefined =>
  secs > 0 ? new Date(Math.trunc(secs) * 1000).toISOString() : undefined

const overageOn = (l: Record<string, unknown> | undefined): boolean => {
  const config = asRecord(l?.overageConfiguration)
  return (
    String(config?.overageStatus ?? "").toUpperCase() === "ENABLED"
    || config?.overageEnabled === true
  )
}

export function readKiroUsage(
  l: Record<string, unknown> | undefined,
  now = Date.now(),
): KiroUsageRead {
  const overage = overageOn(l)
  const windows: Array<KiroUsageWindow> = []
  let plan: KiroUsageWindow | undefined
  let stop: KiroUsageWindow | undefined
  const breakdown =
    Array.isArray(l?.usageBreakdownList) ? l.usageBreakdownList : []
  for (const raw of breakdown) {
    const u = asRecord(raw)
    if (!u) continue
    const trial = asRecord(u.freeTrialInfo)
    if (
      trial
      && String(trial.freeTrialStatus ?? "").toUpperCase() === "ACTIVE"
      && num(trial.usageLimitWithPrecision) > 0
    ) {
      const used = num(trial.currentUsageWithPrecision)
      const limit = num(trial.usageLimitWithPrecision)
      windows.push({
        name: "Free trial",
        used: (100 * used) / limit,
        resetsAt: at(num(trial.freeTrialExpiry)),
        display: count(used, limit),
        amount: used,
        limit,
        unit: "credits",
      })
    }
    const bonuses: Array<KiroUsageWindow> = []
    const spendable: Array<number> = []
    const rawBonuses = Array.isArray(u.bonuses) ? u.bonuses : []
    for (const rawBonus of rawBonuses) {
      const b = asRecord(rawBonus)
      if (!b) continue
      const used = num(b.currentUsage)
      const limit = num(b.usageLimit)
      const expires = num(b.expiresAt)
      const status = String(b.status ?? "").toUpperCase()
      if (
        !status
        || BONUS_GONE.has(status)
        || limit <= 0
        || (expires > 0 && expires * 1000 <= now)
      )
        continue
      const left = Math.max(0, limit - used)
      const said =
        BONUS_KNOWN.has(status) ? "" : (
          ` · ${status.toLowerCase().replaceAll("_", " ")}`
        )
      const live = left > 0 && status === "ACTIVE"
      bonuses.push({
        name:
          typeof b.displayName === "string" ? b.displayName : "Bonus credits",
        used: (100 * used) / limit,
        display: count(used, limit) + said,
        amount: used,
        limit,
        unit: "credits",
        ...(expires > 0 && live ?
          { runsOutAt: at(expires), runsOut: left }
        : {}),
        aside: true,
      })
      if (live) spendable.push(expires)
    }
    const used = num(u.currentUsageWithPrecision)
    const limit = num(u.usageLimitWithPrecision)
    const cap =
      overage ? num(u.overageCapWithPrecision) || num(u.overageCap) : 0
    const reset = at(num(u.nextDateReset) || num(l?.nextDateReset))
    const month = {
      resetsAt: reset,
      unit: "credits",
      span: 30 * 24 * 3600,
    }
    const name =
      (typeof u.displayNamePlural === "string" && u.displayNamePlural)
      || (typeof u.displayName === "string" && u.displayName)
      || "Credits"
    const left = spendable.length > 0
    const resetMs = Date.parse(reset ?? "")
    const onBonus =
      spendable.some((e) => e > 0 && resetMs > 0 && e * 1000 < resetMs) ?
        { aside: true }
      : ON_BONUS
    if (cap > 0) {
      const said =
        typeof u.currentOveragesWithPrecision === "number" ?
          u.currentOveragesWithPrecision
        : u.currentOverages
      const over =
        typeof said === "number" && Number.isFinite(said) ?
          said
        : Math.max(0, used - limit)
      const inPlan = Math.min(used, limit)
      plan =
        limit > 0 ?
          {
            name,
            used: (100 * inPlan) / limit,
            display: count(inPlan, limit),
            amount: inPlan,
            limit,
            ...month,
            aside: true,
          }
        : undefined
      stop = {
        name: "Overage",
        used: (100 * over) / cap,
        display: count(over, cap),
        amount: over,
        limit: cap,
        ...month,
        ...(over >= cap && left ? onBonus : {}),
      }
      windows.push(...(plan ? [plan] : []), stop)
      plan ??= stop
    } else if (limit > 0) {
      plan = stop = {
        name,
        used: (100 * used) / limit,
        display: count(used, limit),
        amount: used,
        limit,
        ...month,
        ...(used >= limit && left ? onBonus : {}),
      }
      windows.push(plan)
    }
    windows.push(...bonuses)
  }
  const userInfo = asRecord(l?.userInfo)
  const email = userInfo?.email
  const subscription = asRecord(l?.subscriptionInfo)
  return {
    usage: {
      plan: kiroPlanName(subscription?.subscriptionTitle),
      ...(typeof email === "string" && email ? { user: email } : {}),
      windows,
    },
    plan,
    stop,
  }
}

const ownWindow = (
  window: KiroUsageWindow,
  name: string,
  region: string,
): KiroUsageWindow => {
  const { credits: _credits, ...rest } = window
  return { ...rest, name: `${name} (${region})`, aside: true }
}

/** Sum an Identity Center account's credit regions into one weighed window. */
export function kiroRegionsUsage(
  reads: Array<KiroRegionRead>,
  now = Date.now(),
): KiroRegionsUsage {
  const shown: Array<KiroUsageWindow> = []
  const ownOf: Array<Array<KiroUsageWindow>> = []
  const failed: Array<KiroUsageWindow> = []
  const off: Array<KiroUsageWindow> = []
  const regions: Array<KiroRegionStateSummary> = []
  const missing: Array<string> = []
  let amount = 0
  let limit = 0
  let inPlan = 0
  let ofPlan = 0
  let resets = 0
  let first: KiroUsageRead["usage"] | undefined
  let monthName: string | undefined
  let anyOver = false
  let allOver = true
  let onCredits = false
  let setAside = false
  let lapsing = false
  let overAmount = 0
  let overLimit = 0
  for (const r of reads) {
    const name = `Credits (${r.region})`
    if (r.error) {
      failed.push({ name, used: 0, display: "couldn't be read", aside: true })
      continue
    }
    if (!r.l) {
      missing.push(r.region)
      off.push({ name, used: 0, display: "not enabled", aside: true })
      continue
    }
    const { usage: u, plan, stop } = readKiroUsage(r.l, now)
    first ??= u
    if (!stop) continue
    if (!plan) continue
    const over = stop !== plan
    anyOver ||= over
    allOver &&= over
    monthName ??= plan.name
    const own = (w: KiroUsageWindow, n: string) => ownWindow(w, n, r.region)
    const resetsAt = Date.parse(stop.resetsAt ?? "")
    regions.push({
      region: r.region,
      full: (stop.amount ?? 0) >= (stop.limit ?? 0),
      overage: over && (plan.amount ?? 0) >= (plan.limit ?? 0),
      resetsAt: resetsAt > 0 ? resetsAt : 0,
    })
    onCredits ||= stop.credits === true
    setAside ||= stop.aside === true
    lapsing ||= stop.aside === true && stop.credits !== true
    amount += stop.amount ?? 0
    limit += stop.limit ?? 0
    inPlan += plan.amount ?? 0
    ofPlan += plan.limit ?? 0
    if (over) {
      overAmount += stop.amount ?? 0
      overLimit += stop.limit ?? 0
    }
    if (resetsAt > 0 && (!resets || resetsAt < resets)) resets = resetsAt
    ownOf.push([own(plan, plan.name), ...(over ? [own(stop, stop.name)] : [])])
  }
  const mixed = anyOver && !allOver
  if (mixed) {
    amount = inPlan + overAmount
    limit = ofPlan + overLimit
  }
  if (ownOf.length > 1) shown.unshift(...ownOf.flat())
  const windows: Array<KiroUsageWindow> = []
  const resetsAt = resets ? { resetsAt: new Date(resets).toISOString() } : {}
  if (limit > 0) {
    if (anyOver && ofPlan > 0) {
      windows.push({
        name: monthName ?? "Credits",
        used: (100 * inPlan) / ofPlan,
        ...resetsAt,
        display: count(inPlan, ofPlan),
        amount: inPlan,
        limit: ofPlan,
        unit: "credits",
        span: 30 * 24 * 3600,
        aside: true,
      })
    }
    let display = count(amount, limit)
    if (missing.length && (100 * amount) / limit >= REMIND_SHARE) {
      display += ` · ${missing.join(", ")} not enabled: ask your admin to enable it`
    }
    const full = amount >= limit
    windows.push({
      name:
        allOver ? "Overage"
        : mixed ? "Credits + overage"
        : (monthName ?? "Credits"),
      used: (100 * amount) / limit,
      ...resetsAt,
      display,
      amount,
      limit,
      unit: "credits",
      span: 30 * 24 * 3600,
      ...(full && (onCredits || setAside) ? { aside: true } : {}),
      ...(full && onCredits && !lapsing ? { credits: true } : {}),
    })
  }
  windows.push(
    ...shown,
    ...failed,
    ...off,
    ...(first?.windows ?? []).filter((w) => !w.span),
  )
  const { windows: _windows, ...who } = first ?? { plan: "" }
  return { usage: { ...who, windows }, regions, missing }
}

export function kiroUsageOf(
  l: Record<string, unknown> | undefined,
  now = Date.now(),
): KiroUsageRead["usage"] {
  return readKiroUsage(l, now).usage
}
