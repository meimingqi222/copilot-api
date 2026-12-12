/**
 * ZCode 限时套餐领取（活动赠送的「周末鸡蛋」）。
 *
 * 领取本身只有一条链路：
 *
 *   `POST {zcode}/api/v1/zcode-plan/billing/claim` body `{plan_id}`
 *   —— 必须带 `X-Aliyun-Captcha-Verify-Param`（+ Region），否则 3007；
 *   验证码由 ~/services/zcode/captcha 在真 Chromium 里求。
 *
 * 可领列表只有一个投放源（见 fetchZcodeClaimPlans）：
 *
 *   `GET {zcode}/api/v1/marketing/touch?seq=N` —— 客户端那张「领取」
 *   卡片就是它。2026-10-30 起周末套餐只在这里出现；旧的
 *   `zcode-plan/billing/preview` 对任何账号都返回不带 data 的空包，
 *   客户端也已不再调用（app.asar 里只剩方法定义，没有调用方），所以
 *   这里不再请求它。
 *
 * 上游业务码：1001 套餐不存在 / 1002 活动结束 / 1003 已领过 / 1004 不符合
 * 条件 / 1005 今日名额用完（data.plan.ends_at 是名额恢复时间）/ 3001 参数错
 * / 3007 验证码被拒 / 401 未登录。1005 的恢复时间记进 connection.metadata
 * 的 holds，等待期内这个账号整轮跳过（省验证码与上游写流量），到恢复时间
 * 或一小时后自然重试。
 *
 * 自动轮（runZcodeClaimRound）由系统设置 zcodeAutoClaim 开关控制：调度器每 5
 * 分钟跳一次，每个账号默认 60 分钟才真检查一轮，周末活动窗口（北京时间周五
 * 18:00 → 周一 00:00）内收到 15 分钟。先取可领列表，再逐个领取未被 hold 的
 * 套餐。上游 429 带的 `Retry-After` 优先于常规间隔。
 */

import type { ProviderConnection } from "~/lib/provider-connections"

import { createLogger } from "~/lib/logger"
import {
  connectionProvider,
  getConnectionProxyUrl,
  listAccountManagedConnections,
  persistProviderConnections,
} from "~/lib/provider-connections"
import { refreshManagedQuota } from "~/lib/quota/refresh"
import { getSystemSettings } from "~/lib/system-config"
import { asRecord, asTrimmedStringOrEmpty } from "~/lib/json-shape"
import { oauthFetch } from "~/services/oauth/fetch"
import { resolveZcodeAppVersion, ZCODE_API } from "~/services/oauth/zcode"

import { getZcodeVerifyParam, invalidateZcodeVerifyParam } from "./captcha"
import {
  zcodeBillingHeaders,
  zcodeDeviceMid,
  zcodeJwtExpired,
  zcodeSessionJwt,
} from "./start-plan"

/** 「日志与诊断」里按子系统 zcode 过滤：领取轮与手动领取都走这条。 */
const logger = createLogger("zcode")

const BILLING_BASE = `${ZCODE_API}/api/v1/zcode-plan`
const CLAIM_STATE_KEY = "zcodeClaim"
const CLAIM_TIMEOUT_MS = 180_000
/** 平时每个账号 60 分钟检查一次。 */
const CLAIM_INTERVAL_MS = 60 * 60 * 1000
/**
 * 活动窗口内（北京时间周五 18:00 → 周一 00:00）收到 15 分钟一次。
 *
 * 周末套餐按北京时间投放：历史 plan id 是周五日期（`…-1127`、`…-1204`），
 * 实测开闸在 19:18 / 19:45 CST，而服务器常年跑在别的时区（ccs 是 US/Eastern），
 * 所以窗口按固定 +8 偏移算，不看宿主机时区。也不能更密——`marketing/touch`
 * 会回 429（2026-12-12 实测）。
 */
const CAMPAIGN_INTERVAL_MS = 15 * 60 * 1000
const ZCODE_TZ_OFFSET_MS = 8 * 60 * 60 * 1000
const FRIDAY = 5
const SATURDAY = 6
const SUNDAY = 0

/** 现在是否处在周末活动的投放窗口里（按北京时间判断）。 */
export function isZcodeCampaignWindow(now: number): boolean {
  const local = new Date(now + ZCODE_TZ_OFFSET_MS)
  const day = local.getUTCDay()
  if (day === SATURDAY || day === SUNDAY) return true
  return day === FRIDAY && local.getUTCHours() >= 18
}

/** 这个账号下一次检查的间隔：活动窗口内更密。 */
export function zcodeClaimIntervalMs(now: number): number {
  return isZcodeCampaignWindow(now) ? CAMPAIGN_INTERVAL_MS : CLAIM_INTERVAL_MS
}

interface ZcodeClaimGrant {
  name: string
  units: number
  period: string
}

interface ZcodeClaimPlan {
  planId: string
  name: string
  description: string
  priority: number
  grants: Array<ZcodeClaimGrant>
}

/**
 * 一次投放拉取的结果：套餐 + 投放条数。
 *
 * 两者分开是为了区分两种「空」：`deliveries: 0` 是上游真的没投（活动没开始 /
 * 已被领走），`deliveries: N, plans: 0` 才是抽取器不认新结构了 —— 后者是
 * 需要抓包复核的信号，早先只能靠猜。
 */
export interface ZcodeClaimFeed {
  plans: Array<ZcodeClaimPlan>
  deliveries: number
}

interface ZcodeClaimResult {
  planId: string
  planName: string
  grants: Array<ZcodeClaimGrant>
  startsAtMs?: number
  endsAtMs?: number
  serverTimeMs?: number
}

export interface ZcodeClaimState {
  /** 上次 preview 成功/失败的时间。 */
  checkedAt?: number
  /** 最近一次 preview 的结果。 */
  plans?: Array<ZcodeClaimPlan>
  /** planId → 名额恢复时间（1005 的 ends_at）。 */
  holds?: Record<string, number>
  lastError?: string
  lastErrorAt?: number
  lastClaim?: { planId: string; planName: string; at: number }
  /**
   * 最近一次看到「上游返回了包体但没有 data」的时间。
   *
   * 这是接口退役/改版的信号，不是「今天没活动」：2026-10-30 的
   * `billing/preview` 就是这样静默失效的。有它就会在额度卡片上提示，
   * 而不是让人以为账号不符合条件。
   */
  lastDrift?: { at: number; message: string }
  /**
   * 上一轮投放的形状：`deliveries` 是上游真的投了几条，`plans` 是抽取器认出
   * 几个套餐。空投放是常态（活动没开、或者已经被领走）；`deliveries > 0` 却
   * 抽不出套餐，才是抽取器不认新结构的信号。
   */
  lastFeed?: { at: number; deliveries: number; plans: number }
  /** 自动轮下次尝试时间。 */
  nextAttemptAt?: number
}

export class ZcodeClaimError extends Error {
  /** 上游业务码；-1 表示本地/网络错误。 */
  readonly code: number
  /** 1005 专用：名额恢复时间（毫秒）。 */
  readonly nextAtMs?: number

  constructor(message: string, code = -1, nextAtMs?: number) {
    super(message)
    this.name = "ZcodeClaimError"
    this.code = code
    this.nextAtMs = nextAtMs
  }
}

const FAIL_MESSAGES: Record<number, string> = {
  401: "Sign in to ZCode again before claiming.",
  1001: "This plan no longer exists.",
  1002: "The activity has ended or the plan is not available right now.",
  1003: "This plan has already been claimed.",
  1004: "This account is not eligible for the plan.",
  1005: "Today's claim quota is used up.",
  3001: "The claim was rejected (parameter error).",
  3007: "The captcha was rejected; it will be refreshed on the next attempt.",
}
function asNum(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function businessCode(body: Record<string, unknown>): number {
  const code = asNum(body.code)
  return code === undefined ? 0 : code
}

function failError(
  code: number,
  body: Record<string, unknown>,
): ZcodeClaimError {
  const base = FAIL_MESSAGES[code] ?? `ZCode rejected the claim (code ${code}).`
  const detail =
    asTrimmedStringOrEmpty(body.msg) || asTrimmedStringOrEmpty(body.message)
  const message =
    detail && !base.includes(detail) ? `${base} (${detail})` : base
  let nextAtMs: number | undefined
  if (code === 1005) {
    const ends = asNum(asRecord(asRecord(body.data)?.plan)?.ends_at)
    if (ends !== undefined && ends > 0) nextAtMs = Math.round(ends * 1000)
  }
  return new ZcodeClaimError(message, code, nextAtMs)
}

/** 解析 preview 的 data（也接受未拆包的 {data:{plans}}）。 */
function coercePlan(raw: unknown): ZcodeClaimPlan | undefined {
  const plan = asRecord(raw)
  if (!plan) return undefined
  const planId =
    asTrimmedStringOrEmpty(plan.plan_id) || asTrimmedStringOrEmpty(plan.planId)
  if (!planId) return undefined
  const grants: Array<ZcodeClaimGrant> = []
  // 存储态（metadata）里是已解析的 grants；上游是 entitlements。
  const stored = Array.isArray(plan.grants) ? plan.grants : []
  for (const rawGrant of stored) {
    const grant = asRecord(rawGrant)
    const name = asTrimmedStringOrEmpty(grant?.name)
    if (!grant || !name) continue
    grants.push({
      name,
      units: asNum(grant.units) ?? 0,
      period: asTrimmedStringOrEmpty(grant.period) || "one_time",
    })
  }
  for (const rawGrant of Array.isArray(plan.entitlements) ?
    plan.entitlements
  : []) {
    const grant = asRecord(rawGrant)
    if (!grant) continue
    if (asTrimmedStringOrEmpty(grant.meter) !== "model_usage") continue
    if (asTrimmedStringOrEmpty(grant.unit_type) !== "token") continue
    const name =
      asTrimmedStringOrEmpty(grant.show_name)
      || asTrimmedStringOrEmpty(grant.showName)
    if (!name) continue
    grants.push({
      name,
      units: asNum(grant.grant_units) ?? asNum(grant.grantUnits) ?? 0,
      period: asTrimmedStringOrEmpty(grant.period) || "one_time",
    })
  }
  return {
    planId,
    name: asTrimmedStringOrEmpty(plan.name) || planId,
    description: asTrimmedStringOrEmpty(plan.description),
    priority: asNum(plan.priority) ?? 0,
    grants,
  }
}

export function parseZcodeClaimPlans(raw: unknown): Array<ZcodeClaimPlan> {
  const root = asRecord(raw)
  if (!root) return []
  const nested = asRecord(root.data)?.plans
  const source =
    Array.isArray(root.plans) ? root.plans
    : Array.isArray(root.previews) ? root.previews
    : Array.isArray(nested) ? nested
    : []
  return source
    .map(coercePlan)
    .filter((plan): plan is ZcodeClaimPlan => plan !== undefined)
    .sort(comparePlans)
}

function requireJwt(connection: ProviderConnection): string {
  const jwt = zcodeSessionJwt(connection)
  if (!jwt) {
    throw new ZcodeClaimError(
      "This account has no ZCode session; sign in to ZCode again.",
    )
  }
  if (zcodeJwtExpired(jwt)) {
    throw new ZcodeClaimError(
      "ZCode's sign-in has expired; add the account again to claim plans.",
      401,
    )
  }
  return jwt
}

interface BillingResponse {
  status: number
  body: Record<string, unknown>
}

/** 领一个套餐：`POST {zcode-plan}/billing/claim`，头里带验证码参数。 */
async function claimRequest(
  connection: ProviderConnection,
  planId: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  appVersion: string,
): Promise<BillingResponse> {
  const proxyUrl = getConnectionProxyUrl(connection)
  const response = await oauthFetch(
    `${BILLING_BASE}/billing/claim`,
    {
      method: "POST",
      signal,
      headers: {
        ...zcodeBillingHeaders(appVersion),
        ...headers,
      },
      body: JSON.stringify({ plan_id: planId }),
    },
    proxyUrl ? { proxyUrl } : undefined,
  )
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = (JSON.parse(text) as Record<string, unknown>) ?? {}
  } catch {
    body = {}
  }
  return { status: response.status, body }
}

/**
 * 领取链路用的客户端版本：官方清单为准，常量兜底（见 resolveZcodeAppVersion）。
 * 上游按它投放活动套餐，钉死旧版会静默返回空列表。
 */
async function claimAppVersion(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<string> {
  const proxyUrl = getConnectionProxyUrl(connection)
  return resolveZcodeAppVersion({
    ...(signal ? { signal } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
  })
}

// ── 投放来源：营销活动（marketing/touch） ───────────────────────
//
// 2026-10-30 起周末套餐只走这条链路：`billing/preview` 返回
// `{code:0,msg:""}`（连 data 都没有），客户端也已不再调用它——app.asar 里
// `getManualClaimPlanPreviews` 只剩方法定义，没有任何渲染层调用方。
// 客户端弹的卡片来自 `GET /api/v1/marketing/touch?seq=N`：
//
//   data.deliveries[].banner.buttons[].action = {
//     type: "claim_zcode_plan", args: { plan_id } }
//   data.deliveries[].banner.background.args.zcode_plan = {
//     plan_id, name, priority, starts_at, ends_at, entitlements }
//
// deliveries 里还夹着 download / close 之类的无关动作，所以只挑带
// plan_id 的节点；真正的套餐详情（名字、grant_units）在 zcode_plan 里，
// 同一 plan_id 出现多次时取信息更全的那份。
const MARKETING_TOUCH_URL = `${ZCODE_API}/api/v1/marketing/touch`
const MARKETING_TIMEOUT_MS = 20_000
/**
 * 客户端把 seq 当「本次启动的第几次 touch」：`seq=String(fCe++)`，`fCe` 从 0
 * 开始，进程一重启就归零。我们一轮就是一次 touch，等价于一次启动，所以每轮
 * 都从 0 发。早先用的是模块级自增，服务端连续跑几十天会把 seq 顶到几百——
 * 一旦上游拿 seq 做投递游标/频次控制，那个账号就再也看不到投放了，而且这种
 * 失效是静默的（包体正常、deliveries 为空）。
 */
const MARKETING_SEQ = 0

/** 递归收集投放里的套餐节点（不依赖固定层级，上游改结构也不会漏）。 */
export function collectMarketingPlans(data: unknown): Array<ZcodeClaimPlan> {
  const byId = new Map<string, ZcodeClaimPlan>()
  const seen = new Set<unknown>()

  const keep = (plan: ZcodeClaimPlan) => {
    const previous = byId.get(plan.planId)
    if (!previous) {
      byId.set(plan.planId, plan)
      return
    }
    const richer =
      plan.grants.length > previous.grants.length
      || (previous.name === previous.planId && plan.name !== plan.planId)
    if (richer) byId.set(plan.planId, plan)
  }

  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    const record = asRecord(value)
    if (!record) return
    const planId =
      asTrimmedStringOrEmpty(record.plan_id)
      || asTrimmedStringOrEmpty(record.planId)
    if (planId) {
      const plan = coercePlan(record)
      if (plan) keep(plan)
    }
    for (const nested of Object.values(record)) walk(nested)
  }

  walk(data)
  return [...byId.values()].sort(comparePlans)
}

/**
 * `Retry-After`（秒数或 HTTP 日期）转成毫秒时间点；读不出来返回 undefined，
 * 让调用方退回默认退避。`marketing/touch` 在探测过密时回 429 并带这个头，
 * 忽略它就会比上游要求的更早重试。
 */
function retryAfterMs(raw: string | null): number | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Date.now() + Number(value) * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) && at > Date.now() ? at : undefined
}

async function fetchMarketingClaimPlans(
  connection: ProviderConnection,
  appVersion: string,
  signal?: AbortSignal,
): Promise<ZcodeClaimFeed> {
  const jwt = requireJwt(connection)
  const proxyUrl = getConnectionProxyUrl(connection)
  const response = await oauthFetch(
    `${MARKETING_TOUCH_URL}?seq=${MARKETING_SEQ}`,
    {
      method: "GET",
      signal: signal ?? AbortSignal.timeout(MARKETING_TIMEOUT_MS),
      headers: {
        ...zcodeBillingHeaders(appVersion),
        authorization: `Bearer ${jwt}`,
      },
    },
    proxyUrl ? { proxyUrl } : undefined,
  )
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = (JSON.parse(text) as Record<string, unknown>) ?? {}
  } catch {
    body = {}
  }
  if (!response.ok) {
    throw new ZcodeClaimError(
      `ZCode marketing feed failed (HTTP ${response.status}).`,
      -1,
      retryAfterMs(response.headers.get("retry-after")),
    )
  }
  const code = businessCode(body)
  if (code !== 0 && code !== 200) throw failError(code, body)
  if (!("data" in body)) {
    notePlanFeedDrift(connection)
    return { plans: [], deliveries: 0 }
  }
  clearPlanFeedDrift(connection)
  const data = asRecord(body.data)
  return {
    plans: collectMarketingPlans(data),
    deliveries: Array.isArray(data?.deliveries) ? data.deliveries.length : 0,
  }
}

/**
 * 上游返回了包体却没有 `data`：接口退役/改版的信号，不是「今天没活动」。
 * 2026-10-30 的 `billing/preview` 就是这样静默失效的——页面只会显示
 * 「暂无可领取套餐」，看上去跟账号不符合条件一模一样。
 */
const DRIFT_MESSAGE =
  "ZCode's plan feed answered without a payload - the endpoint may have moved (run bun run zcode:probe)"

function notePlanFeedDrift(connection: ProviderConnection): void {
  const state = readZcodeClaimState(connection)
  writeZcodeClaimState(connection, {
    ...state,
    lastDrift: { at: Date.now(), message: DRIFT_MESSAGE },
  })
  logger.warn(
    `ZCode plan feed drift for "${connection.name}": ${DRIFT_MESSAGE}`,
  )
}

/** 投放恢复成正常包体后清掉提示，避免旧告警一直挂着。 */
function clearPlanFeedDrift(connection: ProviderConnection): void {
  const state = readZcodeClaimState(connection)
  if (!state.lastDrift) return
  const { lastDrift: _drift, ...rest } = state
  writeZcodeClaimState(connection, rest)
}

function comparePlans(a: ZcodeClaimPlan, b: ZcodeClaimPlan): number {
  return b.priority - a.priority || a.planId.localeCompare(b.planId)
}

/**
 * 拉取投放（套餐 + 投放条数）。
 *
 * 只读营销活动投放：客户端也是这一条，billing/preview 已不再被任何人
 * 调用（上游对它返回不带 data 的空包，app.asar 里的取用方法也无人调用）。
 */
export async function fetchZcodeClaimFeed(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ZcodeClaimFeed> {
  // 会话已过期就别打网络：manifest 与投放都不必请求。
  requireJwt(connection)
  const appVersion = await claimAppVersion(connection, signal)
  return fetchMarketingClaimPlans(connection, appVersion, signal)
}

export async function fetchZcodeClaimPlans(
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<Array<ZcodeClaimPlan>> {
  return (await fetchZcodeClaimFeed(connection, signal)).plans
}
function planResult(
  body: Record<string, unknown>,
  planId: string,
  planName: string,
  grants: Array<ZcodeClaimGrant>,
): ZcodeClaimResult {
  const data = asRecord(body.data)
  const plan = asRecord(data?.plan)
  const ms = (value: unknown): number | undefined => {
    const seconds = asNum(value)
    return seconds !== undefined && seconds > 0 ?
        Math.round(seconds * 1000)
      : undefined
  }
  return {
    planId,
    planName,
    grants,
    startsAtMs: ms(plan?.starts_at),
    endsAtMs: ms(plan?.ends_at),
    serverTimeMs: ms(data?.server_time),
  }
}

/**
 * 领取一个套餐。planId 缺省时自动选优先级最高的可领套餐（先 preview）。
 * verifyParam 缺省时现场在 Chromium 里求验证码。
 */
export async function claimZcodePlan(
  connection: ProviderConnection,
  options: {
    planId?: string
    verifyParam?: string
    region?: string
    signal?: AbortSignal
  } = {},
): Promise<ZcodeClaimResult> {
  const jwt = requireJwt(connection)
  let planId = options.planId?.trim() ?? ""
  let planName = ""
  let grants: Array<ZcodeClaimGrant> = []
  if (planId) {
    // 手动领（WebUI 传 planId）时从最近的 preview 结果补名字与额度，
    // 否则成功回执里只剩一个 planId，UI 会显示「已领取 zcode-v3-…」。
    const known = readZcodeClaimState(connection).plans?.find(
      (plan) => plan.planId === planId,
    )
    if (known) {
      planName = known.name
      grants = known.grants
    }
  }
  if (!planId) {
    const plans = await fetchZcodeClaimPlans(connection, options.signal)
    if (plans.length === 0) {
      throw new ZcodeClaimError("There is no plan to claim right now.")
    }
    const best = plans[0]!
    planId = best.planId
    planName = best.name
    grants = best.grants
  }

  let verifyParam = options.verifyParam?.trim() ?? ""
  let region = options.region?.trim() ?? ""
  if (!verifyParam) {
    const token = await getZcodeVerifyParam({
      connection,
      signal: options.signal,
    })
    verifyParam = token.param
    region ||= token.region
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${jwt}`,
    "X-Aliyun-Captcha-Verify-Param": verifyParam,
    "X-Device-Mid": zcodeDeviceMid(),
  }
  if (region) headers["X-Aliyun-Captcha-Verify-Region"] = region

  const appVersion = await claimAppVersion(connection, options.signal)
  const response = await claimRequest(
    connection,
    planId,
    headers,
    options.signal ?? AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    appVersion,
  )

  const code = businessCode(response.body)
  if (code === 0 || code === 200) {
    if (!planName) planName = planId
    return planResult(response.body, planId, planName, grants)
  }
  if (code === 3007) invalidateZcodeVerifyParam()
  throw failError(code, response.body)
}

// ── 状态（connection.metadata.zcodeClaim） ──────────────────────

export function readZcodeClaimState(
  connection: ProviderConnection,
): ZcodeClaimState {
  const raw = asRecord(connection.metadata?.[CLAIM_STATE_KEY])
  if (!raw) return {}
  const state: ZcodeClaimState = {}
  if (typeof raw.checkedAt === "number") state.checkedAt = raw.checkedAt
  if (typeof raw.lastError === "string") state.lastError = raw.lastError
  if (typeof raw.lastErrorAt === "number") state.lastErrorAt = raw.lastErrorAt
  if (typeof raw.nextAttemptAt === "number") {
    state.nextAttemptAt = raw.nextAttemptAt
  }
  if (Array.isArray(raw.plans)) {
    state.plans = parseZcodeClaimPlans({ plans: raw.plans })
  }
  const holds = asRecord(raw.holds)
  if (holds) {
    state.holds = {}
    for (const [planId, value] of Object.entries(holds)) {
      const at = asNum(value)
      if (at !== undefined && at > 0) state.holds[planId] = at
    }
  }
  const lastClaim = asRecord(raw.lastClaim)
  if (lastClaim) {
    const planId = asTrimmedStringOrEmpty(lastClaim.planId)
    const at = asNum(lastClaim.at)
    if (planId && at !== undefined) {
      state.lastClaim = {
        planId,
        planName: asTrimmedStringOrEmpty(lastClaim.planName) || planId,
        at,
      }
    }
  }
  const lastDrift = asRecord(raw.lastDrift)
  if (lastDrift) {
    const at = asNum(lastDrift.at)
    const message = asTrimmedStringOrEmpty(lastDrift.message)
    if (at !== undefined && message) state.lastDrift = { at, message }
  }
  const lastFeed = asRecord(raw.lastFeed)
  if (lastFeed) {
    const at = asNum(lastFeed.at)
    const deliveries = asNum(lastFeed.deliveries)
    const plans = asNum(lastFeed.plans)
    if (at !== undefined && deliveries !== undefined && plans !== undefined) {
      state.lastFeed = { at, deliveries, plans }
    }
  }
  return state
}

export function writeZcodeClaimState(
  connection: ProviderConnection,
  state: ZcodeClaimState,
): void {
  connection.metadata ??= {}
  connection.metadata[CLAIM_STATE_KEY] = state
}

function activeHolds(
  state: ZcodeClaimState,
  now: number,
): Record<string, number> {
  const holds: Record<string, number> = {}
  for (const [planId, at] of Object.entries(state.holds ?? {})) {
    if (at > now) holds[planId] = at
  }
  return holds
}

/** zcode 连接是否值得打 billing（enabled / 凭据可用 / 有 JWT）。 */
export function isZcodeClaimCandidate(connection: ProviderConnection): boolean {
  if (connectionProvider(connection) !== "zcode") return false
  if (!connection.enabled) return false
  const credential = connection.credentials[0]
  if (!credential || credential.enabled === false) return false
  if (credential.status === "disabled" || credential.status === "auth_error") {
    return false
  }
  const jwt = zcodeSessionJwt(connection)
  return Boolean(jwt) && !zcodeJwtExpired(jwt)
}

// ── 自动领取轮 ──────────────────────────────────────────────────

let roundTask: Promise<void> | undefined

export function runZcodeClaimRound(now = Date.now()): Promise<void> {
  if (!getSystemSettings().zcodeAutoClaim) return Promise.resolve()
  if (roundTask) return roundTask
  const task = claimRound(now)
    .catch((error: unknown) => {
      logger.warn(
        `ZCode auto-claim round failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
    .finally(() => {
      roundTask = undefined
    })
  roundTask = task
  return task
}

async function claimRound(now: number): Promise<void> {
  const connections = listAccountManagedConnections().filter(
    isZcodeClaimCandidate,
  )
  if (connections.length === 0) return

  let changed = false
  for (const connection of connections) {
    const state = readZcodeClaimState(connection)
    if (state.nextAttemptAt !== undefined && now < state.nextAttemptAt) continue

    const holds = activeHolds(state, now)
    let plans: Array<ZcodeClaimPlan> = []
    try {
      const feed = await fetchZcodeClaimFeed(connection)
      const previousPlans = state.plans?.length ?? 0
      plans = feed.plans
      state.plans = plans
      state.checkedAt = Date.now()
      state.lastFeed = {
        at: state.checkedAt,
        deliveries: feed.deliveries,
        plans: plans.length,
      }
      state.lastError = undefined
      // 抓取过程会写 drift 标记，这里回读一次，免得用旧快照覆盖掉。
      state.lastDrift = readZcodeClaimState(connection).lastDrift
      // 空投放一天 24 次，只在「有套餐」或「投放刚变空」时进 journal，
      // 其余走 debug：留在日志里的是时间线，不是刷屏。
      if (plans.length > 0 || previousPlans > 0) {
        logger.info(
          `ZCode claim check for "${connection.name}": ${feed.deliveries} delivery(ies), ${plans.length} plan(s)`,
        )
      } else {
        logger.debug(
          `ZCode claim check for "${connection.name}": no delivery right now`,
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      state.checkedAt = Date.now()
      state.lastError = message
      state.lastErrorAt = Date.now()
      // 上游给了恢复时间（429 的 Retry-After 等）就听它的；没给才按常规间隔退避。
      state.nextAttemptAt =
        (error instanceof ZcodeClaimError ? error.nextAtMs : undefined)
        ?? Date.now() + zcodeClaimIntervalMs(now)
      state.holds = holds
      writeZcodeClaimState(connection, state)
      changed = true
      logger.warn(`ZCode preview failed for "${connection.name}": ${message}`)
      continue
    }

    let claimed = false
    for (const plan of plans) {
      if (holds[plan.planId]) continue
      try {
        const result = await claimZcodePlan(connection, { planId: plan.planId })
        claimed = true
        state.lastClaim = {
          planId: result.planId,
          planName: result.planName,
          at: Date.now(),
        }
        state.lastError = undefined
        logger.info(
          `Claimed ZCode plan "${result.planName}" for "${connection.name}"`,
        )
      } catch (error) {
        if (error instanceof ZcodeClaimError) {
          if (error.nextAtMs) {
            holds[plan.planId] = error.nextAtMs
          } else if (error.code === 1003) {
            // 已领过：不再记成错误，下一次 preview 也会消失。
          } else {
            state.lastError = error.message
            state.lastErrorAt = Date.now()
            logger.warn(
              `ZCode claim "${plan.planId}" for "${connection.name}" failed: ${error.message}`,
            )
          }
        } else {
          state.lastError =
            error instanceof Error ? error.message : String(error)
          state.lastErrorAt = Date.now()
        }
      }
    }

    state.holds = holds
    const earliestHold = Object.values(holds).sort((a, b) => a - b)[0]
    state.nextAttemptAt = Math.min(
      Date.now() + zcodeClaimIntervalMs(now),
      earliestHold ?? Number.POSITIVE_INFINITY,
    )
    writeZcodeClaimState(connection, state)
    changed = true

    if (claimed) {
      try {
        await refreshManagedQuota(connection, { force: true })
      } catch (error) {
        logger.warn(
          `Could not refresh quota for "${connection.name}" after a claim: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
  }

  if (changed) await persistProviderConnections()
}

/** 测试用：清掉进行中的轮。 */
export async function __resetZcodeClaimRoundForTest(): Promise<void> {
  await roundTask
  roundTask = undefined
}
